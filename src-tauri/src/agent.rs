//! Local, per-user JSON queue for the desktop companion. The frontend polls
//! serially and commits the task with the request ID before acknowledging it.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

// Share the Android widget's civil-date validation without compiling its
// projector or store into Windows builds. Only shift_date is needed here.
#[allow(dead_code)]
#[path = "widget/date.rs"]
mod date;

const REQUEST_LIMIT: u64 = 16 * 1024;
const RESPONSE_LIMIT: usize = 2 * 1024 * 1024;

fn valid_id(id: &str) -> bool {
    id.len() == 36 && Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}

fn valid_date(value: &str) -> bool {
    value.len() == 10 && date::shift_date(value, 0).is_ok_and(|iso| iso == value)
}

fn valid_time(value: &str) -> bool {
    matches!(
        value.as_bytes(),
        [b'0'..=b'2', b'0'..=b'9', b':', b'0'..=b'5', b'0'..=b'9']
    ) && &value[..2] < "24"
}

fn plain(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 == 0 // no reparse points, including junctions
}

// Only the CLI creates the queue. Installing the desktop app alone creates no
// new directories, and a redirected queue cannot make the app traverse links.
fn queue_root(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let root = base.join("agent");
    for dir in [base, root.clone(), root.join("requests"), root.join("responses")] {
        let meta = match fs::symlink_metadata(dir) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        if !plain(&meta) || !meta.is_dir() {
            return Err("队列目录不能是链接".into());
        }
    }
    Ok(Some(root))
}

// WebView2 may throttle timers while the window is hidden. Use a native timer
// for minute boundaries and wake the webview only when there is a request.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    let worker = std::thread::Builder::new()
        .name("agenda-events".into())
        .spawn(move || {
            let mut minute = 0;
            while app.get_webview_window("main").is_some() {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs() / 60;
                if now != minute {
                    minute = now;
                    let _ = app.emit("agenda-minute", ());
                }
                if let Ok(Some(root)) = queue_root(&app) {
                    if let Ok(files) = fs::read_dir(root.join("requests")) {
                        if files.flatten().any(|file| request_id(&file).is_some()) {
                            let _ = app.emit("agenda-inbox", ());
                        }
                    }
                }
                std::thread::sleep(Duration::from_secs(1));
            }
        });
    if let Err(error) = worker {
        eprintln!("Unable to start Windows agenda timer: {error}");
    }
}

fn request_id(entry: &fs::DirEntry) -> Option<String> {
    let name = entry.file_name();
    let id = name.to_str()?.strip_suffix(".json")?;
    if !valid_id(id) {
        return None;
    }
    let meta = entry.metadata().ok()?;
    (plain(&meta) && meta.is_file()).then(|| id.to_owned())
}

fn read_request(path: &Path) -> io::Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    if !plain(&meta) || !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "请求必须是普通文件",
        ));
    }
    let mut data = Vec::new();
    File::open(path)?
        .take(REQUEST_LIMIT + 1)
        .read_to_end(&mut data)?;
    Ok(data)
}

fn decode_request(data: &[u8], id: &str) -> Result<Value, &'static str> {
    if data.len() as u64 > REQUEST_LIMIT {
        return Err("请求超过 16 KiB");
    }
    let value: Value = serde_json::from_slice(data).map_err(|_| "请求不是有效 JSON")?;
    if value["id"].as_str() != Some(id) {
        return Err("请求 ID 与文件名不符");
    }
    let allowed: &[&str] = match value["op"].as_str() {
        Some("add") => {
            let text = value["text"].as_str().ok_or("缺少待办内容")?;
            if text.trim().is_empty() || text.encode_utf16().count() > 4000 || text.contains('\0') {
                return Err("待办内容应为 1 至 4000 个字符");
            }
            &["id", "op", "text", "date", "time", "repeat", "leadMinutes"]
        }
        Some("list") => &["id", "op", "date"],
        Some("status") => &["id", "op"],
        _ => return Err("未知操作"),
    };
    for (field, item) in value.as_object().ok_or("请求格式错误")? {
        if !allowed.contains(&field.as_str()) {
            return Err("包含不支持的请求字段");
        }
        match field.as_str() {
            "leadMinutes" if !matches!(item.as_u64(), Some(0..=1440)) => {
                return Err("提前分钟数无效")
            }
            "date" if !item.as_str().is_some_and(valid_date) => return Err("日期格式错误"),
            "time" if !item.as_str().is_some_and(valid_time) => return Err("时间格式错误"),
            "repeat" if !matches!(
                item.as_str(),
                Some("none" | "daily" | "weekdays" | "weekly" | "monthly")
            ) => return Err("重复方式无效"),
            _ => {}
        }
    }
    Ok(value)
}

// Publish a complete file without replacing an earlier successful response.
fn publish(path: &Path, data: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let written = file.write_all(data).and_then(|_| file.sync_all());
    drop(file);
    let result = written.and_then(|_| fs::hard_link(&tmp, path));
    let _ = fs::remove_file(tmp);
    match result {
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        other => other,
    }
}

fn reply(root: &Path, id: &str, raw: &[u8], mut result: Value) -> Result<(), String> {
    let name = format!("{id}.json");
    let digest = format!("{:x}", Sha256::digest(raw));
    result["_requestSha256"] = json!(digest);
    let mut data = serde_json::to_vec(&result).map_err(|e| e.to_string())?;
    if data.len() > RESPONSE_LIMIT {
        data = serde_json::to_vec(&json!({
            "id": id, "ok": false, "error": "结果超过 2 MiB，请按日期查询",
            "_requestSha256": digest
        }))
        .map_err(|e| e.to_string())?;
    }
    publish(&root.join("responses").join(&name), &data)
        .map_err(|e| e.to_string())?;
    remove_request(&root.join("requests").join(name))
}

fn remove_request(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn poll(root: &Path) -> Result<Option<Value>, String> {
    let mut queue = Vec::new();
    for entry in fs::read_dir(root.join("requests")).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if let Some(id) = request_id(&entry) {
            let modified = entry.metadata().and_then(|meta| meta.modified());
            queue.push((modified.unwrap_or(UNIX_EPOCH), id));
        }
    }
    queue.sort_unstable();
    for (_, id) in queue {
        let name = format!("{id}.json");
        let path = root.join("requests").join(&name);
        // The process may have exited between publishing and deleting the request.
        if root
            .join("responses")
            .join(&name)
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            remove_request(&path)?;
            continue;
        }
        let data = match read_request(&path) {
            Ok(data) => data,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        match decode_request(&data, &id) {
            Ok(request) => return Ok(Some(request)),
            Err(error) => reply(
                root,
                &id,
                &data,
                json!({"ok": false, "id": id, "error": error}),
            )?,
        }
    }
    Ok(None)
}

#[tauri::command]
pub async fn agent_poll(app: AppHandle) -> Result<Option<Value>, String> {
    tokio::task::spawn_blocking(move || match queue_root(&app)? {
        Some(root) => poll(&root),
        None => Ok(None),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn agent_reply(app: AppHandle, id: String, result: Value) -> Result<(), String> {
    if !valid_id(&id) || result["id"].as_str() != Some(id.as_str()) || !result["ok"].is_boolean() {
        return Err("响应缺少有效的 ID 或 ok 标志".into());
    }
    tokio::task::spawn_blocking(move || {
        let root = queue_root(&app)?.ok_or("请求目录不存在")?;
        let name = format!("{id}.json");
        let path = root.join("requests").join(&name);
        if root
            .join("responses")
            .join(name)
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            return remove_request(&path);
        }
        let raw = read_request(&path).map_err(|e| e.to_string())?;
        decode_request(&raw, &id)?;
        reply(&root, &id, &raw, result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_known_verb_and_matching_canonical_uuid_are_allowed() {
        let id = "f178860c-a7cb-41a9-a123-9b5e9d7434fc";
        assert!(valid_id(id));
        assert!(!valid_id("../requests"));
        assert!(!valid_id("f178860c-a7cb-41a9-a123-9b5e9d7434f/"));
        let request = json!({"id": id, "op": "add", "text": "下周二下午三点开会", "leadMinutes": 10});
        assert_eq!(
            decode_request(request.to_string().as_bytes(), id).unwrap(),
            request
        );
        assert!(decode_request(request.to_string().as_bytes(), "other").is_err());
        for payload in [
            json!({"id": id, "op": "add", "text": "", "leadMinutes": 0}),
            json!({"id": id, "op": "add", "text": "a\0b"}),
            json!({"id": id, "op": "add", "text": "test", "time": "24:00"}),
            json!({"id": id, "op": "add", "text": "test", "time": "12:60"}),
            json!({"id": id, "op": "add", "text": "test", "repeat": "yearly"}),
            json!({"id": id, "op": "list", "date": "2027-02-29"}),
            json!({"id": id, "op": "list", "date": "2028-2-29"}),
            json!({"id": id, "op": "add", "text": "test", "leadMinutes": 1441}),
            json!({"id": id, "op": "status", "path": ".."}),
            json!({"id": id, "op": "other"}),
        ] {
            assert!(decode_request(payload.to_string().as_bytes(), id).is_err());
        }
        assert!(decode_request(&vec![0; REQUEST_LIMIT as usize + 1], id).is_err());
    }

    #[test]
    fn a_published_response_survives_replay_and_bad_input_does_not_block_the_queue() {
        let id = Uuid::new_v4().to_string();
        let root = std::env::temp_dir().join(format!("floating-todo-agent-{id}"));
        let requests = root.join("requests");
        let responses = root.join("responses");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&requests).unwrap();
        fs::create_dir(&responses).unwrap();
        let name = format!("{id}.json");
        let bad = format!("{}.json", Uuid::new_v4());
        fs::write(requests.join(&bad), b"not JSON").unwrap();
        assert!(poll(&root).unwrap().is_none());
        let failure: Value = serde_json::from_slice(&fs::read(responses.join(&bad)).unwrap()).unwrap();
        assert_eq!(failure["ok"], false);
        let request = json!({
            "id": id, "op": "add", "text": "开会", "date": "2028-02-29",
            "time": "23:59", "repeat": "weekdays", "leadMinutes": 10
        });
        let raw = request.to_string();
        fs::write(requests.join(&name), &raw).unwrap();
        assert_eq!(poll(&root).unwrap(), Some(request));
        reply(&root, &id, raw.as_bytes(), json!({"id":id, "ok":true})).unwrap();
        let receipt = fs::read(responses.join(&name)).unwrap();
        let result: Value = serde_json::from_slice(&receipt).unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["_requestSha256"], format!("{:x}", Sha256::digest(&raw)));
        // Simulate a crash after publishing the reply but before deleting the request.
        fs::write(requests.join(&name), &raw).unwrap();
        assert!(poll(&root).unwrap().is_none());
        assert!(!requests.join(&name).exists());
        assert_eq!(fs::read(responses.join(&name)).unwrap(), receipt);
        fs::remove_file(responses.join(&bad)).unwrap();
        fs::remove_file(responses.join(&name)).unwrap();
        fs::remove_dir(requests).unwrap();
        fs::remove_dir(responses).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
