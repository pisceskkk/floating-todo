pub mod ops;

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const APP_IDENTIFIER: &str = "com.gaopengfei.floating-todo";
pub const DB_FILENAME: &str = "todo-v3.sqlite3";
pub const DAY_KEYS: [&str; 3] = ["today", "tomorrow", "dayAfterTomorrow"];
pub const PALETTE: [&str; 8] = [
    "#397fe5", "#ae65d6", "#d7628e", "#da8740", "#4a9b74", "#399cac", "#8675d4", "#b29a38",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WidgetTask {
    pub id: String,
    pub title: String,
    pub time: Option<String>,
    pub completed: bool,
    pub kind: String,
    pub day: Option<String>,
    pub scheduled_date: Option<String>,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_color: Option<String>,
    pub tag_ids: Vec<String>,
    pub streak: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WidgetSnapshot {
    pub today: String,
    pub local_generation: u64,
    pub incomplete_count: usize,
    pub completed_count: usize,
    pub total_count: usize,
    pub today_tasks: Vec<WidgetTask>,
    pub recent_tasks: Vec<WidgetTask>,
    pub daily_tasks: Vec<WidgetTask>,
}

#[derive(Debug, Clone)]
pub(crate) struct Revision {
    pub revision_id: String,
    pub entity_type: String,
    pub entity_id: String,
    pub parent_revision_ids: Vec<String>,
    pub device_id: String,
    pub modified_at: i64,
    pub logical_counter: i64,
    pub deleted: bool,
    pub payload: Value,
}

impl Revision {
    pub(crate) fn from_value(v: &Value) -> Option<Self> {
        Some(Self {
            revision_id: v.get("revisionId")?.as_str()?.to_string(),
            entity_type: v.get("entityType")?.as_str()?.to_string(),
            entity_id: v.get("entityId")?.as_str()?.to_string(),
            parent_revision_ids: v
                .get("parentRevisionIds")?
                .as_array()?
                .iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect(),
            device_id: v.get("deviceId")?.as_str()?.to_string(),
            modified_at: v.get("modifiedAt")?.as_i64()?,
            logical_counter: v.get("logicalCounter")?.as_i64()?,
            deleted: v.get("deleted")?.as_bool()?,
            payload: v.get("payload")?.clone(),
        })
    }

    pub(crate) fn entity_key(&self) -> String {
        format!("{}:{}", self.entity_type, self.entity_id)
    }
}

/// Resolve the default SQLite path used by the desktop app, respecting `FLOATING_TODO_DB`.
pub fn default_db_path() -> Result<PathBuf, String> {
    if let Ok(env_path) = std::env::var("FLOATING_TODO_DB") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    let base = dirs::data_dir().ok_or_else(|| "无法定位系统应用数据目录".to_string())?;
    Ok(base.join(APP_IDENTIFIER).join(DB_FILENAME))
}

/// Returns local system date as `YYYY-MM-DD`.
pub fn today_iso() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub(crate) fn compare_revision(a: &Revision, b: &Revision) -> std::cmp::Ordering {
    a.modified_at
        .cmp(&b.modified_at)
        .then_with(|| a.logical_counter.cmp(&b.logical_counter))
        .then_with(|| a.device_id.cmp(&b.device_id))
        .then_with(|| a.revision_id.cmp(&b.revision_id))
}

pub(crate) fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let key_json = serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string());
                    format!("{key_json}:{}", canonical_json(&map[k]))
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        _ => serde_json::to_string(value).unwrap_or_else(|_| "null".to_string()),
    }
}

pub(crate) fn revision_state(r: &Revision) -> String {
    let payload = if r.entity_type == "projects" || r.entity_type == "tags" {
        let mut cloned = r.payload.clone();
        if let Some(obj) = cloned.as_object_mut() {
            obj.insert("id".to_string(), Value::Null);
        }
        cloned
    } else {
        r.payload.clone()
    };
    canonical_json(&json!([r.deleted, payload]))
}

/// Howard Hinnant's civil-date to days-since-1970-01-01 conversion.
pub(crate) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Inverse of `days_from_civil`.
pub(crate) fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}

pub fn parse_iso_days(date: &str) -> Result<i64, String> {
    let mut parts = date.split('-');
    let y: i64 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("日期格式不正确：{date}"))?;
    let m: i64 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("日期格式不正确：{date}"))?;
    let d: i64 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("日期格式不正确：{date}"))?;
    if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return Err(format!("日期格式不正确：{date}"));
    }
    let days = days_from_civil(y, m, d);
    let (ry, rm, rd) = civil_from_days(days);
    if (ry, rm, rd) != (y, m, d) {
        return Err(format!("日期格式不正确：{date}"));
    }
    Ok(days)
}

pub fn format_iso_days(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn shift_date(date: &str, delta_days: i64) -> Result<String, String> {
    Ok(format_iso_days(parse_iso_days(date)? + delta_days))
}

pub fn days_between(from: &str, to: &str) -> Result<i64, String> {
    Ok(parse_iso_days(to)? - parse_iso_days(from)?)
}

/// Resolve a date spec such as `today`, `tomorrow`, `dayAfterTomorrow`, `+3d`, `-1d`, or `YYYY-MM-DD`.
pub fn resolve_date_spec(spec: &str, today: &str) -> Result<String, String> {
    let trimmed = spec.trim();
    match trimmed {
        "today" | "今天" => Ok(format_iso_days(parse_iso_days(today)?)),
        "tomorrow" | "明天" => shift_date(today, 1),
        "dayAfterTomorrow" | "day_after_tomorrow" | "day-after-tomorrow" | "后天" => {
            shift_date(today, 2)
        }
        "yesterday" | "昨天" => shift_date(today, -1),
        _ => {
            if let Some(rest) = trimmed.strip_suffix('d') {
                if let Ok(delta) = rest.parse::<i64>() {
                    return shift_date(today, delta);
                }
            }
            Ok(format_iso_days(parse_iso_days(trimmed)?))
        }
    }
}

pub fn validate_time_hhmm(time: &str) -> Result<String, String> {
    let trimmed = time.trim();
    let mut parts = trimmed.split(':');
    let h_str = parts.next().ok_or_else(|| format!("时间格式不正确：{time}"))?;
    let m_str = parts.next().ok_or_else(|| format!("时间格式不正确：{time}"))?;
    if parts.next().is_some() || h_str.len() != 2 || m_str.len() != 2 {
        return Err(format!("时间格式必须为 HH:MM（24 小时制）：{time}"));
    }
    let h: u32 = h_str
        .parse()
        .map_err(|_| format!("时间格式必须为 HH:MM（24 小时制）：{time}"))?;
    let m: u32 = m_str
        .parse()
        .map_err(|_| format!("时间格式必须为 HH:MM（24 小时制）：{time}"))?;
    if h > 23 || m > 59 {
        return Err(format!("时间超出范围（00:00-23:59）：{time}"));
    }
    Ok(format!("{h:02}:{m:02}"))
}

pub fn validate_hex_color(color: &str) -> Result<String, String> {
    let trimmed = color.trim();
    if trimmed.len() == 7
        && trimmed.starts_with('#')
        && trimmed[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        Ok(trimmed.to_lowercase())
    } else {
        Err(format!("颜色格式必须为 #rrggbb：{color}"))
    }
}

fn union_root(parent: &HashMap<String, String>, key: &str) -> String {
    let mut cur = key.to_string();
    while let Some(next) = parent.get(&cur) {
        cur = next.clone();
    }
    cur
}

pub(crate) fn category_aliases(revisions: &[Revision]) -> HashMap<String, String> {
    let mut parent: HashMap<String, String> = HashMap::new();
    let mut names: HashMap<String, String> = HashMap::new();
    for r in revisions {
        if r.entity_type != "projects" && r.entity_type != "tags" {
            continue;
        }
        let key = r.entity_key();
        let raw_name = r
            .payload
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let name_key = format!("{}:{}", r.entity_type, raw_name);
        if let Some(existing) = names.get(&name_key) {
            let a = union_root(&parent, &key);
            let b = union_root(&parent, existing);
            if a != b {
                if a < b {
                    parent.insert(b, a);
                } else {
                    parent.insert(a, b);
                }
            }
        } else {
            names.insert(name_key, key);
        }
    }
    let mut aliases = HashMap::new();
    for r in revisions {
        if r.entity_type == "projects" || r.entity_type == "tags" {
            let key = r.entity_key();
            let root = union_root(&parent, &key);
            aliases.insert(key, root);
        }
    }
    aliases
}

pub(crate) fn entity_heads(revisions: &[Revision]) -> HashMap<String, Vec<Revision>> {
    let aliases = category_aliases(revisions);
    let key_of = |r: &Revision| -> String {
        let key = r.entity_key();
        aliases.get(&key).cloned().unwrap_or(key)
    };
    let by_id: HashMap<&str, &Revision> = revisions
        .iter()
        .map(|r| (r.revision_id.as_str(), r))
        .collect();
    let mut dependencies: HashMap<&str, usize> = HashMap::with_capacity(revisions.len());
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut ready: VecDeque<&str> = VecDeque::new();

    for r in revisions {
        let mut missing = 0usize;
        let r_key = key_of(r);
        for parent_id in &r.parent_revision_ids {
            missing += 1;
            if let Some(parent_rev) = by_id.get(parent_id.as_str()) {
                if key_of(parent_rev) == r_key {
                    children
                        .entry(parent_id.as_str())
                        .or_default()
                        .push(r.revision_id.as_str());
                }
            }
        }
        dependencies.insert(r.revision_id.as_str(), missing);
        if missing == 0 {
            ready.push_back(r.revision_id.as_str());
        }
    }

    let mut valid: HashSet<&str> = HashSet::new();
    while let Some(id) = ready.pop_front() {
        valid.insert(id);
        if let Some(kids) = children.get(id) {
            for &child in kids {
                if let Some(dep) = dependencies.get_mut(child) {
                    *dep -= 1;
                    if *dep == 0 {
                        ready.push_back(child);
                    }
                }
            }
        }
    }

    let mut parents: HashSet<&str> = HashSet::new();
    for r in revisions {
        if valid.contains(r.revision_id.as_str()) {
            for p in &r.parent_revision_ids {
                parents.insert(p.as_str());
            }
        }
    }

    let mut groups: HashMap<String, Vec<Revision>> = HashMap::new();
    for r in revisions {
        if valid.contains(r.revision_id.as_str()) && !parents.contains(r.revision_id.as_str()) {
            groups.entry(key_of(r)).or_default().push(r.clone());
        }
    }
    for list in groups.values_mut() {
        list.sort_by(compare_revision);
    }
    groups
}

pub(crate) fn current_entities(revisions: &[Revision]) -> HashMap<String, Revision> {
    entity_heads(revisions)
        .into_iter()
        .filter_map(|(k, mut heads)| heads.pop().map(|winner| (k, winner)))
        .collect()
}

pub fn generate_uuid_v4() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    static SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let r1 = RandomState::new().build_hasher().finish();
    let r2 = RandomState::new().build_hasher().finish();

    let mut hasher = Sha256::new();
    hasher.update(now.to_le_bytes());
    hasher.update(seq.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(r1.to_le_bytes());
    hasher.update(r2.to_le_bytes());
    let digest = hasher.finalize();

    let mut b = [0u8; 16];
    b.copy_from_slice(&digest[..16]);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;

    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

pub(crate) fn new_empty_document() -> Value {
    json!({
        "schemaVersion": 3,
        "protocolVersion": 1,
        "localGeneration": 0,
        "deviceId": generate_uuid_v4(),
        "revisions": [],
        "outbox": [],
        "knownObjects": {},
        "clock": [0, 0],
        "local": {},
        "receipts": {},
        "sync": {
            "enabled": false,
            "spaceId": "default",
            "timeZone": "Asia/Shanghai",
            "url": "",
            "username": "",
            "lastSuccess": null
        }
    })
}

pub fn open_db(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let db = Connection::open(db_path).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
         CREATE TABLE IF NOT EXISTS document (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, entity_key TEXT NOT NULL, json TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS outbox (revision_id TEXT PRIMARY KEY);",
    )
    .map_err(|e| e.to_string())?;
    Ok(db)
}

/// Read the current `localGeneration` from SQLite without mutating anything.
pub fn read_local_generation(db_path: &Path) -> Result<u64, String> {
    if !db_path.exists() {
        return Ok(0);
    }
    let db = Connection::open(db_path).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    let raw: Option<String> = db
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(raw) = raw else {
        return Ok(0);
    };
    let doc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    Ok(doc
        .get("localGeneration")
        .and_then(|v| v.as_u64())
        .unwrap_or(0))
}

pub(crate) fn compute_daily_streak(
    task_id: &str,
    payload: &Value,
    today_norm: &str,
    completions: &HashMap<String, bool>,
) -> Result<(bool, u32), String> {
    let completed = *completions
        .get(&format!("{task_id}/{today_norm}"))
        .unwrap_or(&false);
    let mut day = if completed {
        today_norm.to_string()
    } else {
        shift_date(today_norm, -1)?
    };
    let mut streak: u32 = 0;
    while *completions.get(&format!("{task_id}/{day}")).unwrap_or(&false) {
        streak += 1;
        day = shift_date(&day, -1)?;
    }
    if let Some(legacy) = payload.get("legacyStreak").and_then(|v| v.as_object()) {
        if !completions.contains_key(&format!("{task_id}/{day}")) {
            if let (Some(l_date), Some(l_count)) = (
                legacy.get("date").and_then(|v| v.as_str()),
                legacy.get("count").and_then(|v| v.as_i64()),
            ) {
                if let Ok(start) = shift_date(l_date, 1 - l_count) {
                    if day.as_str() >= start.as_str() && day.as_str() <= l_date {
                        let prefix = format!("{task_id}/");
                        let mut cancelled: Option<String> = None;
                        for (k, done) in completions {
                            if !done && k.starts_with(&prefix) {
                                let d_part = &k[prefix.len()..];
                                if d_part >= start.as_str()
                                    && d_part <= day.as_str()
                                    && cancelled.as_deref().map_or(true, |prev| d_part > prev)
                                {
                                    cancelled = Some(d_part.to_string());
                                }
                            }
                        }
                        let from_date = cancelled.as_deref().unwrap_or(start.as_str());
                        if let Ok(diff) = days_between(from_date, &day) {
                            let extra = diff + if cancelled.is_some() { 0 } else { 1 };
                            if extra > 0 {
                                streak += extra as u32;
                            }
                        }
                    }
                }
            }
        }
    }
    Ok((completed, streak))
}

pub fn project_widget_snapshot(doc: &Value, today: &str) -> Result<WidgetSnapshot, String> {
    let today_days = parse_iso_days(today)?;
    let today_norm = format_iso_days(today_days);
    let local_generation = doc
        .get("localGeneration")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let raw_revisions = doc
        .get("revisions")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "缺少版本记录".to_string())?;
    let revisions: Vec<Revision> = raw_revisions
        .iter()
        .filter_map(Revision::from_value)
        .collect();
    let current = current_entities(&revisions);
    let identity_aliases = category_aliases(&revisions);
    let mut id_aliases: HashMap<String, String> = identity_aliases
        .into_iter()
        .map(|(k, v)| {
            let id = v.split_once(':').map(|(_, id)| id).unwrap_or(&v).to_string();
            (k, id)
        })
        .collect();

    let mut live_projects: HashMap<String, (String, String)> = HashMap::new();
    let mut live_tags: HashSet<String> = HashSet::new();

    for kind in ["projects", "tags"] {
        let mut parent: HashMap<String, String> = HashMap::new();
        let mut names: HashMap<String, String> = HashMap::new();
        let resolve = |id: &str,
                       id_aliases: &HashMap<String, String>,
                       parent: &HashMap<String, String>|
         -> String {
            let mut cur = id_aliases
                .get(&format!("{kind}:{id}"))
                .cloned()
                .unwrap_or_else(|| id.to_string());
            while let Some(next) = parent.get(&cur) {
                cur = next.clone();
            }
            cur
        };

        for r in revisions.iter().filter(|r| r.entity_type == kind) {
            let name = r
                .payload
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_lowercase();
            if let Some(existing_id) = names.get(&name) {
                let a = resolve(&r.entity_id, &id_aliases, &parent);
                let b = resolve(existing_id, &id_aliases, &parent);
                if a != b {
                    if a < b {
                        parent.insert(b, a);
                    } else {
                        parent.insert(a, b);
                    }
                }
            } else {
                names.insert(name, r.entity_id.clone());
            }
        }

        let mut groups: HashMap<String, Vec<&Revision>> = HashMap::new();
        for r in current.values().filter(|r| r.entity_type == kind) {
            let id = resolve(&r.entity_id, &id_aliases, &parent);
            id_aliases.insert(format!("{kind}:{}", r.entity_id), id.clone());
            groups.entry(id).or_default().push(r);
        }
        for (id, mut list) in groups {
            list.sort_by(|a, b| compare_revision(a, b));
            if let Some(winner) = list.last() {
                if !winner.deleted {
                    if kind == "projects" {
                        let name = winner
                            .payload
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let color = winner
                            .payload
                            .get("color")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        live_projects.insert(id, (name, color));
                    } else {
                        live_tags.insert(id);
                    }
                }
            }
        }
    }

    let completions: HashMap<String, bool> = current
        .values()
        .filter(|r| r.entity_type == "completion" && !r.deleted)
        .filter_map(|r| {
            let done = r.payload.get("completed")?.as_bool()?;
            Some((r.entity_id.clone(), done))
        })
        .collect();

    let orders: HashMap<String, f64> = current
        .values()
        .filter(|r| r.entity_type == "order" && !r.deleted)
        .filter_map(|r| {
            let pos = r.payload.get("position")?.as_f64()?;
            Some((r.entity_id.clone(), pos))
        })
        .collect();

    let mut by_day: [Vec<(WidgetTask, f64)>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    let mut daily_tasks: Vec<(WidgetTask, f64)> = Vec::new();

    for r in current.values() {
        if r.entity_type != "task" || r.deleted {
            continue;
        }
        let p = &r.payload;
        let Some(id) = p.get("id").and_then(|v| v.as_str()).map(String::from) else {
            continue;
        };
        let title = p
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let kind = p
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("one_off")
            .to_string();
        let time = p.get("time").and_then(|v| v.as_str()).map(String::from);
        let created_at = p.get("createdAt").and_then(|v| v.as_f64()).unwrap_or(0.0);

        let raw_project = p.get("projectId").and_then(|v| v.as_str());
        let resolved_project = raw_project.map(|pid| {
            id_aliases
                .get(&format!("projects:{pid}"))
                .cloned()
                .unwrap_or_else(|| pid.to_string())
        });
        let (project_id, project_name, project_color) = match resolved_project {
            Some(pid) => match live_projects.get(&pid) {
                Some((name, color)) => (Some(pid), Some(name.clone()), Some(color.clone())),
                None => (None, None, None),
            },
            None => (None, None, None),
        };

        let mut seen_tags: HashSet<String> = HashSet::new();
        let mut tag_ids: Vec<String> = Vec::new();
        if let Some(arr) = p.get("tagIds").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(tid) = item.as_str() {
                    let resolved = id_aliases
                        .get(&format!("tags:{tid}"))
                        .cloned()
                        .unwrap_or_else(|| tid.to_string());
                    if live_tags.contains(&resolved) && seen_tags.insert(resolved.clone()) {
                        tag_ids.push(resolved);
                    }
                }
            }
        }

        if kind == "daily" {
            let (completed, streak) = compute_daily_streak(&id, p, &today_norm, &completions)?;
            daily_tasks.push((
                WidgetTask {
                    id,
                    title,
                    time,
                    completed,
                    kind,
                    day: None,
                    scheduled_date: None,
                    project_id,
                    project_name,
                    project_color,
                    tag_ids,
                    streak,
                },
                created_at,
            ));
        } else {
            let completed = p.get("completed").and_then(|v| v.as_bool()).unwrap_or(false);
            let Some(scheduled_date) = p
                .get("scheduledDate")
                .and_then(|v| v.as_str())
                .map(String::from)
            else {
                continue;
            };
            let Ok(sched_days) = parse_iso_days(&scheduled_date) else {
                continue;
            };
            let offset = sched_days - today_days;
            if offset < 0 && completed {
                continue;
            }
            if offset <= 2 {
                let bucket = offset.max(0) as usize;
                by_day[bucket].push((
                    WidgetTask {
                        id,
                        title,
                        time,
                        completed,
                        kind,
                        day: Some(DAY_KEYS[bucket].to_string()),
                        scheduled_date: Some(scheduled_date),
                        project_id,
                        project_name,
                        project_color,
                        tag_ids,
                        streak: 0,
                    },
                    created_at,
                ));
            }
        }
    }

    let sort_tasks = |list: &mut Vec<(WidgetTask, f64)>| {
        list.sort_by(|(a, a_created), (b, b_created)| {
            let a_pos = orders.get(&a.id).copied().unwrap_or(-*a_created);
            let b_pos = orders.get(&b.id).copied().unwrap_or(-*b_created);
            a.completed
                .cmp(&b.completed)
                .then_with(|| {
                    a_pos
                        .partial_cmp(&b_pos)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| {
                    b_created
                        .partial_cmp(a_created)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| a.id.cmp(&b.id))
        });
    };

    for bucket in &mut by_day {
        sort_tasks(bucket);
    }
    sort_tasks(&mut daily_tasks);

    let mut recent_tasks = Vec::new();
    'recent: for bucket in &by_day {
        for (task, _) in bucket {
            if !task.completed {
                recent_tasks.push(task.clone());
                if recent_tasks.len() >= 3 {
                    break 'recent;
                }
            }
        }
    }

    let today_tasks: Vec<WidgetTask> = by_day[0].iter().map(|(t, _)| t.clone()).collect();
    let daily_tasks: Vec<WidgetTask> = daily_tasks.into_iter().map(|(t, _)| t).collect();
    let incomplete_count = today_tasks.iter().filter(|t| !t.completed).count();
    let completed_count = today_tasks.iter().filter(|t| t.completed).count();
    let total_count = today_tasks.len();

    Ok(WidgetSnapshot {
        today: today_norm,
        local_generation,
        incomplete_count,
        completed_count,
        total_count,
        today_tasks,
        recent_tasks,
        daily_tasks,
    })
}

pub fn widget_load_snapshot(db_path: &Path, today: &str) -> Result<WidgetSnapshot, String> {
    if !db_path.exists() {
        return Ok(WidgetSnapshot {
            today: format_iso_days(parse_iso_days(today)?),
            local_generation: 0,
            incomplete_count: 0,
            completed_count: 0,
            total_count: 0,
            today_tasks: Vec::new(),
            recent_tasks: Vec::new(),
            daily_tasks: Vec::new(),
        });
    }
    let db = open_db(db_path)?;
    let raw: Option<String> = db
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(raw) = raw else {
        return Ok(WidgetSnapshot {
            today: format_iso_days(parse_iso_days(today)?),
            local_generation: 0,
            incomplete_count: 0,
            completed_count: 0,
            total_count: 0,
            today_tasks: Vec::new(),
            recent_tasks: Vec::new(),
            daily_tasks: Vec::new(),
        });
    };
    let doc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    project_widget_snapshot(&doc, today)
}

pub fn widget_toggle_task(
    db_path: &Path,
    task_id: &str,
    today: &str,
) -> Result<WidgetSnapshot, String> {
    let today_norm = format_iso_days(parse_iso_days(today)?);
    let mut db = open_db(db_path)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let raw: String = tx
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "本地数据库尚未初始化".to_string())?;
    let mut doc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if doc["schemaVersion"] != 3 {
        return Err("不支持的数据版本".into());
    }

    let device_id = doc
        .get("deviceId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少设备 ID".to_string())?
        .to_string();
    let revisions: Vec<Revision> = doc
        .get("revisions")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "缺少版本记录".to_string())?
        .iter()
        .filter_map(Revision::from_value)
        .collect();

    let heads_map = entity_heads(&revisions);
    let task_key = format!("task:{task_id}");
    let task_heads = heads_map
        .get(&task_key)
        .ok_or_else(|| format!("未找到任务：{task_id}"))?;
    let task_winner = task_heads
        .last()
        .ok_or_else(|| format!("未找到任务：{task_id}"))?;
    if task_winner.deleted {
        return Err("任务已删除".into());
    }

    let kind = task_winner
        .payload
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("one_off");

    let (time, counter) = advance_clock(&mut doc);
    let revision_id = generate_uuid_v4();
    let new_rev = if kind == "daily" {
        let comp_id = format!("{task_id}/{today_norm}");
        let comp_key = format!("completion:{comp_id}");
        let comp_heads = heads_map.get(&comp_key).cloned().unwrap_or_default();
        let prev_winner = comp_heads.last();
        let prev_completed = prev_winner
            .filter(|r| !r.deleted)
            .and_then(|r| r.payload.get("completed").and_then(|v| v.as_bool()))
            .unwrap_or(false);
        let parent_ids: Vec<String> = match prev_winner {
            Some(winner) => {
                let target_state = revision_state(winner);
                comp_heads
                    .iter()
                    .filter(|r| revision_state(r) == target_state)
                    .map(|r| r.revision_id.clone())
                    .collect()
            }
            None => Vec::new(),
        };
        json!({
            "revisionId": revision_id,
            "entityType": "completion",
            "entityId": comp_id,
            "parentRevisionIds": parent_ids,
            "deviceId": device_id,
            "modifiedAt": time,
            "logicalCounter": counter,
            "deleted": false,
            "payload": {
                "taskId": task_id,
                "date": today_norm,
                "completed": !prev_completed
            }
        })
    } else {
        let prev_completed = task_winner
            .payload
            .get("completed")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let mut payload = task_winner.payload.clone();
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("completed".to_string(), Value::Bool(!prev_completed));
        }
        let target_state = revision_state(task_winner);
        let parent_ids: Vec<String> = task_heads
            .iter()
            .filter(|r| revision_state(r) == target_state)
            .map(|r| r.revision_id.clone())
            .collect();
        json!({
            "revisionId": revision_id,
            "entityType": "task",
            "entityId": task_id,
            "parentRevisionIds": parent_ids,
            "deviceId": device_id,
            "modifiedAt": time,
            "logicalCounter": counter,
            "deleted": false,
            "payload": payload
        })
    };

    append_and_commit_revisions(&tx, &mut doc, &[new_rev])?;
    tx.commit().map_err(|e| e.to_string())?;
    project_widget_snapshot(&doc, &today_norm)
}

pub(crate) fn advance_clock(doc: &mut Value) -> (i64, i64) {
    let clock_time = doc
        .get("clock")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let clock_counter = doc
        .get("clock")
        .and_then(|v| v.as_array())
        .and_then(|a| a.get(1))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let time = now_ms.max(clock_time);
    let counter = if time == clock_time {
        clock_counter + 1
    } else {
        0
    };
    doc["clock"] = json!([time, counter]);
    (time, counter)
}

pub(crate) fn append_and_commit_revisions(
    tx: &rusqlite::Transaction<'_>,
    doc: &mut Value,
    new_revs: &[Value],
) -> Result<u64, String> {
    for rev in new_revs {
        let rev_id = rev["revisionId"]
            .as_str()
            .ok_or_else(|| "版本 ID 缺失".to_string())?
            .to_string();
        let entity_key = format!(
            "{}:{}",
            rev["entityType"].as_str().unwrap_or(""),
            rev["entityId"].as_str().unwrap_or("")
        );
        doc.get_mut("revisions")
            .and_then(|v| v.as_array_mut())
            .ok_or_else(|| "缺少版本记录".to_string())?
            .push(rev.clone());
        doc.get_mut("outbox")
            .and_then(|v| v.as_array_mut())
            .ok_or_else(|| "缺少上传队列".to_string())?
            .push(Value::String(rev_id.clone()));
        tx.execute(
            "INSERT OR IGNORE INTO revisions(id,entity_key,json) VALUES(?1,?2,?3)",
            params![rev_id, entity_key, rev.to_string()],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT OR IGNORE INTO outbox(revision_id) VALUES(?1)",
            [&rev_id],
        )
        .map_err(|e| e.to_string())?;
    }

    let next_generation = doc
        .get("localGeneration")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        + 1;
    doc["localGeneration"] = json!(next_generation);

    let updated_json = doc.to_string();
    tx.execute(
        "INSERT INTO document(id,json) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
        [&updated_json],
    )
    .map_err(|e| e.to_string())?;
    Ok(next_generation)
}
