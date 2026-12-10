pub use floating_todo_core::{
    project_widget_snapshot, widget_load_snapshot, widget_toggle_task, WidgetSnapshot,
};
use serde::Serialize;
use serde_json::json;
use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::path::Path;

#[tauri::command]
pub fn widget_snapshot(
    app: tauri::AppHandle,
    today: String,
) -> Result<WidgetSnapshot, String> {
    let path = crate::sync_storage::storage_db_path(&app)?;
    widget_load_snapshot(&path, &today)
}

#[tauri::command]
pub fn widget_toggle(
    app: tauri::AppHandle,
    task_id: String,
    today: String,
) -> Result<WidgetSnapshot, String> {
    let path = crate::sync_storage::storage_db_path(&app)?;
    let snapshot = widget_toggle_task(&path, &task_id, &today)?;
    crate::sync_storage::notify_widgets(&app);
    Ok(snapshot)
}

fn c_json_response<T: Serialize>(result: Result<T, String>) -> *mut c_char {
    let body = match result {
        Ok(data) => json!({ "ok": true, "snapshot": data }).to_string(),
        Err(error) => json!({ "ok": false, "error": error }).to_string(),
    };
    CString::new(body)
        .unwrap_or_else(|_| CString::new("{\"ok\":false,\"error\":\"utf8\"}").unwrap())
        .into_raw()
}

/// C-ABI entry point for iOS WidgetKit / Android JNI to load a widget snapshot without WebView.
#[no_mangle]
pub unsafe extern "C" fn floating_todo_widget_snapshot(
    db_path: *const c_char,
    today: *const c_char,
) -> *mut c_char {
    if db_path.is_null() || today.is_null() {
        return c_json_response::<WidgetSnapshot>(Err("invalid null argument".into()));
    }
    let Ok(path_str) = CStr::from_ptr(db_path).to_str() else {
        return c_json_response::<WidgetSnapshot>(Err("invalid db_path utf-8".into()));
    };
    let Ok(today_str) = CStr::from_ptr(today).to_str() else {
        return c_json_response::<WidgetSnapshot>(Err("invalid today utf-8".into()));
    };
    c_json_response(widget_load_snapshot(Path::new(path_str), today_str))
}

/// C-ABI entry point for iOS WidgetKit AppIntent / Android PendingIntent to toggle a task atomically.
#[no_mangle]
pub unsafe extern "C" fn floating_todo_widget_toggle(
    db_path: *const c_char,
    task_id: *const c_char,
    today: *const c_char,
) -> *mut c_char {
    if db_path.is_null() || task_id.is_null() || today.is_null() {
        return c_json_response::<WidgetSnapshot>(Err("invalid null argument".into()));
    }
    let Ok(path_str) = CStr::from_ptr(db_path).to_str() else {
        return c_json_response::<WidgetSnapshot>(Err("invalid db_path utf-8".into()));
    };
    let Ok(task_str) = CStr::from_ptr(task_id).to_str() else {
        return c_json_response::<WidgetSnapshot>(Err("invalid task_id utf-8".into()));
    };
    let Ok(today_str) = CStr::from_ptr(today).to_str() else {
        return c_json_response::<WidgetSnapshot>(Err("invalid today utf-8".into()));
    };
    c_json_response(widget_toggle_task(Path::new(path_str), task_str, today_str))
}

/// Releases a string returned by `floating_todo_widget_snapshot` or `floating_todo_widget_toggle`.
#[no_mangle]
pub unsafe extern "C" fn floating_todo_widget_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        let _ = CString::from_raw(ptr);
    }
}

#[cfg(target_os = "android")]
mod android_jni {
    use super::*;
    use jni::objects::{JClass, JString};
    use jni::sys::jstring;
    use jni::JNIEnv;

    fn jni_json_response<T: Serialize>(env: JNIEnv, result: Result<T, String>) -> jstring {
        let body = match result {
            Ok(data) => json!({ "ok": true, "snapshot": data }).to_string(),
            Err(error) => json!({ "ok": false, "error": error }).to_string(),
        };
        env.new_string(body)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut())
    }

    #[no_mangle]
    pub extern "system" fn Java_com_gaopengfei_floating_1todo_WidgetBridge_nativeLoadSnapshot(
        mut env: JNIEnv,
        _class: JClass,
        db_path: JString,
        today: JString,
    ) -> jstring {
        let path_str = match env.get_string(&db_path) {
            Ok(s) => s.to_string_lossy().into_owned(),
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e.to_string())),
        };
        let today_str = match env.get_string(&today) {
            Ok(s) => s.to_string_lossy().into_owned(),
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e.to_string())),
        };
        let res = widget_load_snapshot(Path::new(&path_str), &today_str);
        jni_json_response(env, res)
    }

    #[no_mangle]
    pub extern "system" fn Java_com_gaopengfei_floating_1todo_WidgetBridge_nativeToggleTask(
        mut env: JNIEnv,
        _class: JClass,
        db_path: JString,
        task_id: JString,
        today: JString,
    ) -> jstring {
        let path_str = match env.get_string(&db_path) {
            Ok(s) => s.to_string_lossy().into_owned(),
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e.to_string())),
        };
        let task_str = match env.get_string(&task_id) {
            Ok(s) => s.to_string_lossy().into_owned(),
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e.to_string())),
        };
        let today_str = match env.get_string(&today) {
            Ok(s) => s.to_string_lossy().into_owned(),
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e.to_string())),
        };
        let res = widget_toggle_task(Path::new(&path_str), &task_str, &today_str);
        jni_json_response(env, res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use floating_todo_core::{generate_uuid_v4, open_db};
    use serde_json::Value;

    fn temp_db_path(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "floating-todo-widget-test-{}-{}",
            std::process::id(),
            generate_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    fn seed_db(path: &Path, doc: &Value) {
        let db = open_db(path).unwrap();
        db.execute(
            "INSERT INTO document(id,json) VALUES(1,?1)",
            [doc.to_string()],
        )
        .unwrap();
    }

    #[test]
    fn projects_rollover_order_categories_and_daily_streaks() {
        let doc = json!({
            "schemaVersion": 3,
            "protocolVersion": 1,
            "localGeneration": 4,
            "deviceId": "dev-a",
            "clock": [1000, 5],
            "outbox": [],
            "revisions": [
                {
                    "revisionId": "p1", "entityType": "projects", "entityId": "proj-1",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 100, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "proj-1", "name": "工作", "color": "#2563eb" }
                },
                {
                    "revisionId": "t-overdue-open", "entityType": "task", "entityId": "task-1",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 101, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "task-1", "kind": "one_off", "title": "过期未完成", "detail": "", "time": "09:30", "completed": false, "createdAt": 10, "scheduledDate": "2026-11-21", "projectId": "proj-1", "tagIds": [] }
                },
                {
                    "revisionId": "t-overdue-done", "entityType": "task", "entityId": "task-2",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 102, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "task-2", "kind": "one_off", "title": "过期已完成", "detail": "", "time": null, "completed": true, "createdAt": 11, "scheduledDate": "2026-11-21", "projectId": null, "tagIds": [] }
                },
                {
                    "revisionId": "t-today", "entityType": "task", "entityId": "task-3",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 103, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "task-3", "kind": "one_off", "title": "今日优先", "detail": "", "time": "15:30", "completed": false, "createdAt": 12, "scheduledDate": "2026-11-23", "projectId": "proj-1", "tagIds": [] }
                },
                {
                    "revisionId": "t-tomorrow", "entityType": "task", "entityId": "task-4",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 104, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "task-4", "kind": "one_off", "title": "明日会议", "detail": "", "time": "10:00", "completed": false, "createdAt": 13, "scheduledDate": "2026-11-24", "projectId": null, "tagIds": [] }
                },
                {
                    "revisionId": "ord-3", "entityType": "order", "entityId": "task-3",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 105, "logicalCounter": 0, "deleted": false,
                    "payload": { "position": -5.0 }
                },
                {
                    "revisionId": "ord-1", "entityType": "order", "entityId": "task-1",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 106, "logicalCounter": 0, "deleted": false,
                    "payload": { "position": 1.0 }
                },
                {
                    "revisionId": "d1", "entityType": "task", "entityId": "habit-1",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 107, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "habit-1", "kind": "daily", "title": "晨跑", "detail": "", "time": "07:00", "completed": false, "createdAt": 14, "scheduledDate": null, "projectId": null, "tagIds": [], "legacyStreak": { "date": "2026-11-21", "count": 5 } }
                },
                {
                    "revisionId": "c1", "entityType": "completion", "entityId": "habit-1/2026-11-22",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 108, "logicalCounter": 0, "deleted": false,
                    "payload": { "taskId": "habit-1", "date": "2026-11-22", "completed": true }
                }
            ]
        });

        let snap = project_widget_snapshot(&doc, "2026-11-23").unwrap();
        assert_eq!(snap.local_generation, 4);
        assert_eq!(snap.incomplete_count, 2);
        assert_eq!(snap.completed_count, 0);
        let today_ids: Vec<&str> = snap.today_tasks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(today_ids, vec!["task-3", "task-1"]);
        assert_eq!(snap.today_tasks[0].project_name.as_deref(), Some("工作"));
        assert_eq!(snap.today_tasks[0].project_color.as_deref(), Some("#2563eb"));

        let recent_ids: Vec<&str> = snap.recent_tasks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(recent_ids, vec!["task-3", "task-1", "task-4"]);

        assert_eq!(snap.daily_tasks.len(), 1);
        assert!(!snap.daily_tasks[0].completed);
        assert_eq!(snap.daily_tasks[0].streak, 6);
    }

    #[test]
    fn toggle_one_off_and_daily_tasks_writes_revisions_outbox_and_increments_generation() {
        let path = temp_db_path("todo-v3.sqlite3");
        let doc = json!({
            "schemaVersion": 3,
            "protocolVersion": 1,
            "localGeneration": 2,
            "deviceId": "dev-mobile",
            "clock": [500, 1],
            "outbox": [],
            "revisions": [
                {
                    "revisionId": "r-task", "entityType": "task", "entityId": "t1",
                    "parentRevisionIds": [], "deviceId": "dev-mobile", "modifiedAt": 500, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "t1", "kind": "one_off", "title": "提交周报", "detail": "", "time": "15:30", "completed": false, "createdAt": 100, "scheduledDate": "2026-11-23", "projectId": null, "tagIds": [] }
                },
                {
                    "revisionId": "r-daily", "entityType": "task", "entityId": "h1",
                    "parentRevisionIds": [], "deviceId": "dev-mobile", "modifiedAt": 500, "logicalCounter": 1, "deleted": false,
                    "payload": { "id": "h1", "kind": "daily", "title": "喝水", "detail": "", "time": null, "completed": false, "createdAt": 101, "scheduledDate": null, "projectId": null, "tagIds": [] }
                }
            ]
        });
        seed_db(&path, &doc);

        let snap1 = widget_toggle_task(&path, "t1", "2026-11-23").unwrap();
        assert_eq!(snap1.local_generation, 3);
        assert_eq!(snap1.incomplete_count, 0);
        assert_eq!(snap1.completed_count, 1);
        assert!(snap1.today_tasks[0].completed);

        let snap2 = widget_toggle_task(&path, "h1", "2026-11-23").unwrap();
        assert_eq!(snap2.local_generation, 4);
        assert!(snap2.daily_tasks[0].completed);
        assert_eq!(snap2.daily_tasks[0].streak, 1);

        let snap3 = widget_toggle_task(&path, "h1", "2026-11-23").unwrap();
        assert_eq!(snap3.local_generation, 5);
        assert!(!snap3.daily_tasks[0].completed);
        assert_eq!(snap3.daily_tasks[0].streak, 0);

        let db = open_db(&path).unwrap();
        let outbox_count: i64 = db
            .query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0))
            .unwrap();
        assert_eq!(outbox_count, 3);

        unsafe {
            let c_path = CString::new(path.to_str().unwrap()).unwrap();
            let c_today = CString::new("2026-11-23").unwrap();
            let ptr = floating_todo_widget_snapshot(c_path.as_ptr(), c_today.as_ptr());
            let json_str = CStr::from_ptr(ptr).to_str().unwrap().to_string();
            floating_todo_widget_free_string(ptr);
            let parsed: Value = serde_json::from_str(&json_str).unwrap();
            assert_eq!(parsed["ok"], true);
            assert_eq!(parsed["snapshot"]["localGeneration"], 5);
        }

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
