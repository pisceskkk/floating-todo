use crate::{
    advance_clock, append_and_commit_revisions, category_aliases, compare_revision,
    compute_daily_streak, current_entities, entity_heads, format_iso_days, generate_uuid_v4,
    new_empty_document, open_db, parse_iso_days, resolve_date_spec, revision_state, today_iso,
    validate_hex_color, validate_time_hhmm, Revision, DAY_KEYS, PALETTE,
};
use rusqlite::{OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CategoryItem {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CategoriesResponse {
    pub local_generation: u64,
    pub projects: Vec<CategoryItem>,
    pub tags: Vec<CategoryItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskItem {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub kind: String,
    pub completed: bool,
    pub time: Option<String>,
    pub day: Option<String>,
    pub scheduled_date: Option<String>,
    pub overdue: bool,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_color: Option<String>,
    pub tag_ids: Vec<String>,
    pub tag_names: Vec<String>,
    pub streak: u32,
    pub created_at: f64,
    pub order: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskListResponse {
    pub today: String,
    pub local_generation: u64,
    pub total: usize,
    pub incomplete: usize,
    pub completed: usize,
    pub tasks: Vec<TaskItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoResponse {
    pub local_generation: u64,
    pub text: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTasksFilter {
    pub today: Option<String>,
    /// `today`, `tomorrow`, `dayAfterTomorrow`, `upcoming`, `all`
    pub day: Option<String>,
    /// `one_off`, `daily`, `all`
    pub kind: Option<String>,
    /// `open`, `completed`, `all`
    pub status: Option<String>,
    pub project: Option<String>,
    pub tag: Option<String>,
    pub query: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskInput {
    pub title: String,
    pub detail: Option<String>,
    /// `one_off` (default) or `daily`
    pub kind: Option<String>,
    /// `today`, `tomorrow`, `dayAfterTomorrow`, `+Nd`, or `YYYY-MM-DD`
    pub date: Option<String>,
    pub time: Option<String>,
    pub project: Option<String>,
    pub tags: Option<Vec<String>>,
    pub today: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskInput {
    pub title: Option<String>,
    pub detail: Option<String>,
    pub date: Option<String>,
    /// `Some(Some("15:30"))` sets time, `Some(None)` clears time, `None` leaves unchanged.
    pub time: Option<Option<String>>,
    /// `Some(Some("Work"))` sets project, `Some(None)` clears project, `None` leaves unchanged.
    pub project: Option<Option<String>>,
    /// `Some(vec)` replaces tags, `None` leaves unchanged.
    pub tags: Option<Vec<String>>,
    pub completed: Option<bool>,
    pub today: Option<String>,
}

fn clean_name(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn name_key(value: &str) -> String {
    value.trim().to_lowercase()
}

fn load_doc_readonly(db_path: &Path) -> Result<Value, String> {
    if !db_path.exists() {
        return Ok(new_empty_document());
    }
    let db = open_db(db_path)?;
    let raw: Option<String> = db
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    match raw {
        Some(text) => {
            let doc: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
            if doc["schemaVersion"] != 3 {
                return Err("不支持的数据版本".into());
            }
            Ok(doc)
        }
        None => Ok(new_empty_document()),
    }
}

fn load_or_init_doc_in_tx(tx: &rusqlite::Transaction<'_>) -> Result<Value, String> {
    let raw: Option<String> = tx
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    match raw {
        Some(text) => {
            let doc: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
            if doc["schemaVersion"] != 3 {
                return Err("不支持的数据版本".into());
            }
            Ok(doc)
        }
        None => Ok(new_empty_document()),
    }
}

struct ProjectedState {
    local_generation: u64,
    projects: Vec<CategoryItem>,
    tags: Vec<CategoryItem>,
    project_map: HashMap<String, CategoryItem>,
    tag_map: HashMap<String, CategoryItem>,
    id_aliases: HashMap<String, String>,
    tasks: Vec<TaskItem>,
    memo: String,
}

fn project_state(doc: &Value, today: &str) -> Result<ProjectedState, String> {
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

    let mut projects: Vec<CategoryItem> = Vec::new();
    let mut tags: Vec<CategoryItem> = Vec::new();
    let mut project_map: HashMap<String, CategoryItem> = HashMap::new();
    let mut tag_map: HashMap<String, CategoryItem> = HashMap::new();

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
            let name = name_key(r.payload.get("name").and_then(|v| v.as_str()).unwrap_or(""));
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
                    let item = CategoryItem {
                        id: id.clone(),
                        name: winner
                            .payload
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        color: winner
                            .payload
                            .get("color")
                            .and_then(|v| v.as_str())
                            .unwrap_or(PALETTE[0])
                            .to_string(),
                    };
                    if kind == "projects" {
                        project_map.insert(id, item.clone());
                        projects.push(item);
                    } else {
                        tag_map.insert(id, item.clone());
                        tags.push(item);
                    }
                }
            }
        }
    }
    projects.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    tags.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));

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

    let mut tasks: Vec<TaskItem> = Vec::new();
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
        let detail = p
            .get("detail")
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
        let order = orders.get(&id).copied().unwrap_or(-created_at);

        let raw_project = p.get("projectId").and_then(|v| v.as_str());
        let resolved_project = raw_project.map(|pid| {
            id_aliases
                .get(&format!("projects:{pid}"))
                .cloned()
                .unwrap_or_else(|| pid.to_string())
        });
        let (project_id, project_name, project_color) = match resolved_project {
            Some(pid) => match project_map.get(&pid) {
                Some(cat) => (Some(pid), Some(cat.name.clone()), Some(cat.color.clone())),
                None => (None, None, None),
            },
            None => (None, None, None),
        };

        let mut seen_tags: HashSet<String> = HashSet::new();
        let mut tag_ids: Vec<String> = Vec::new();
        let mut tag_names: Vec<String> = Vec::new();
        if let Some(arr) = p.get("tagIds").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(tid) = item.as_str() {
                    let resolved = id_aliases
                        .get(&format!("tags:{tid}"))
                        .cloned()
                        .unwrap_or_else(|| tid.to_string());
                    if let Some(cat) = tag_map.get(&resolved) {
                        if seen_tags.insert(resolved.clone()) {
                            tag_ids.push(resolved);
                            tag_names.push(cat.name.clone());
                        }
                    }
                }
            }
        }

        if kind == "daily" {
            let (completed, streak) = compute_daily_streak(&id, p, &today_norm, &completions)?;
            tasks.push(TaskItem {
                id,
                title,
                detail,
                kind,
                completed,
                time,
                day: None,
                scheduled_date: None,
                overdue: false,
                project_id,
                project_name,
                project_color,
                tag_ids,
                tag_names,
                streak,
                created_at,
                order,
            });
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
            let overdue = offset < 0 && !completed;
            let day = if offset < 0 && completed {
                None
            } else if offset <= 0 {
                Some(DAY_KEYS[0].to_string())
            } else if offset <= 2 {
                Some(DAY_KEYS[offset as usize].to_string())
            } else {
                None
            };
            tasks.push(TaskItem {
                id,
                title,
                detail,
                kind,
                completed,
                time,
                day,
                scheduled_date: Some(scheduled_date),
                overdue,
                project_id,
                project_name,
                project_color,
                tag_ids,
                tag_names,
                streak: 0,
                created_at,
                order,
            });
        }
    }

    tasks.sort_by(|a, b| {
        a.completed
            .cmp(&b.completed)
            .then_with(|| {
                a.order
                    .partial_cmp(&b.order)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| {
                b.created_at
                    .partial_cmp(&a.created_at)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.id.cmp(&b.id))
    });

    let memo = current
        .get("memo:main")
        .filter(|r| !r.deleted)
        .and_then(|r| r.payload.get("text").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();

    Ok(ProjectedState {
        local_generation,
        projects,
        tags,
        project_map,
        tag_map,
        id_aliases,
        tasks,
        memo,
    })
}

fn ensure_category_in_doc(
    doc: &mut Value,
    state: &mut ProjectedState,
    kind: &str,
    input: &str,
    color_override: Option<&str>,
    new_revs: &mut Vec<Value>,
) -> Result<CategoryItem, String> {
    let trimmed = clean_name(input);
    if trimmed.is_empty() {
        return Err("分类名称不能为空".into());
    }

    // Check by ID first (including alias)
    let resolved_by_id = state
        .id_aliases
        .get(&format!("{kind}:{trimmed}"))
        .cloned()
        .unwrap_or_else(|| trimmed.clone());
    if kind == "projects" {
        if let Some(existing) = state.project_map.get(&resolved_by_id) {
            return Ok(existing.clone());
        }
    } else if let Some(existing) = state.tag_map.get(&resolved_by_id) {
        return Ok(existing.clone());
    }

    // Check by normalized name
    let key = name_key(&trimmed);
    let existing = if kind == "projects" {
        state.projects.iter().find(|c| name_key(&c.name) == key)
    } else {
        state.tags.iter().find(|c| name_key(&c.name) == key)
    };
    if let Some(cat) = existing {
        return Ok(cat.clone());
    }

    // Create new category revision
    let device_id = doc
        .get("deviceId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少设备 ID".to_string())?
        .to_string();
    let count = if kind == "projects" {
        state.projects.len()
    } else {
        state.tags.len()
    };
    let color = match color_override {
        Some(c) => validate_hex_color(c)?,
        None => PALETTE[count % PALETTE.len()].to_string(),
    };
    let id = generate_uuid_v4();
    let (time, counter) = advance_clock(doc);
    let rev = json!({
        "revisionId": generate_uuid_v4(),
        "entityType": kind,
        "entityId": id,
        "parentRevisionIds": [],
        "deviceId": device_id,
        "modifiedAt": time,
        "logicalCounter": counter,
        "deleted": false,
        "payload": {
            "id": id,
            "name": trimmed,
            "color": color,
        }
    });
    new_revs.push(rev);

    let item = CategoryItem {
        id: id.clone(),
        name: trimmed,
        color,
    };
    if kind == "projects" {
        state.project_map.insert(id, item.clone());
        state.projects.push(item.clone());
    } else {
        state.tag_map.insert(id, item.clone());
        state.tags.push(item.clone());
    }
    Ok(item)
}

fn parents_for_entity(heads_map: &HashMap<String, Vec<Revision>>, key: &str) -> Vec<String> {
    match heads_map.get(key) {
        Some(heads) => match heads.last() {
            Some(winner) => {
                let target_state = revision_state(winner);
                heads
                    .iter()
                    .filter(|r| revision_state(r) == target_state)
                    .map(|r| r.revision_id.clone())
                    .collect()
            }
            None => Vec::new(),
        },
        None => Vec::new(),
    }
}

pub fn list_tasks(db_path: &Path, filter: &ListTasksFilter) -> Result<TaskListResponse, String> {
    let today = match filter.today.as_deref() {
        Some(t) => format_iso_days(parse_iso_days(t)?),
        None => today_iso(),
    };
    let doc = load_doc_readonly(db_path)?;
    let state = project_state(&doc, &today)?;

    let day_filter = filter.day.as_deref().unwrap_or("upcoming");
    let kind_filter = filter.kind.as_deref().unwrap_or("all");
    let status_filter = filter.status.as_deref().unwrap_or("all");
    let project_filter = filter.project.as_deref().map(name_key);
    let tag_filter = filter.tag.as_deref().map(name_key);
    let query_filter = filter.query.as_deref().map(|q| q.trim().to_lowercase());

    let mut tasks = Vec::new();
    for task in state.tasks {
        match kind_filter {
            "one_off" if task.kind != "one_off" => continue,
            "daily" if task.kind != "daily" => continue,
            "all" | "" => {}
            other => return Err(format!("不支持的任务类型过滤：{other}")),
        }

        match status_filter {
            "open" | "incomplete" if task.completed => continue,
            "completed" | "done" if !task.completed => continue,
            "all" | "" => {}
            other => return Err(format!("不支持的状态过滤：{other}")),
        }

        if task.kind == "one_off" {
            match day_filter {
                "today" | "tomorrow" | "dayAfterTomorrow" => {
                    if task.day.as_deref() != Some(day_filter) {
                        continue;
                    }
                }
                "upcoming" => {
                    if task.day.is_none() {
                        continue;
                    }
                }
                "all" | "" => {}
                other => {
                    let target = resolve_date_spec(other, &today)?;
                    if task.scheduled_date.as_deref() != Some(target.as_str()) {
                        continue;
                    }
                }
            }
        } else if matches!(day_filter, "tomorrow" | "dayAfterTomorrow") && kind_filter == "all" {
            // Daily tasks belong to today/daily view, not tomorrow/dayAfterTomorrow unless explicitly requested.
            continue;
        }

        if let Some(ref pf) = project_filter {
            let matches_id = task
                .project_id
                .as_deref()
                .map(|id| name_key(id) == *pf)
                .unwrap_or(false);
            let matches_name = task
                .project_name
                .as_deref()
                .map(|n| name_key(n) == *pf)
                .unwrap_or(false);
            if !matches_id && !matches_name {
                continue;
            }
        }

        if let Some(ref tf) = tag_filter {
            let matches_id = task.tag_ids.iter().any(|id| name_key(id) == *tf);
            let matches_name = task.tag_names.iter().any(|n| name_key(n) == *tf);
            if !matches_id && !matches_name {
                continue;
            }
        }

        if let Some(ref q) = query_filter {
            if !q.is_empty()
                && !task.title.to_lowercase().contains(q)
                && !task.detail.to_lowercase().contains(q)
            {
                continue;
            }
        }

        tasks.push(task);
    }

    let completed = tasks.iter().filter(|t| t.completed).count();
    let total = tasks.len();
    let incomplete = total - completed;

    Ok(TaskListResponse {
        today,
        local_generation: state.local_generation,
        total,
        incomplete,
        completed,
        tasks,
    })
}

pub fn get_task(db_path: &Path, task_id: &str, today: Option<&str>) -> Result<TaskItem, String> {
    let today_norm = match today {
        Some(t) => format_iso_days(parse_iso_days(t)?),
        None => today_iso(),
    };
    let doc = load_doc_readonly(db_path)?;
    let state = project_state(&doc, &today_norm)?;
    state
        .tasks
        .into_iter()
        .find(|t| t.id == task_id)
        .ok_or_else(|| format!("未找到任务：{task_id}"))
}

pub fn create_task(db_path: &Path, input: &CreateTaskInput) -> Result<TaskItem, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("任务标题不能为空".into());
    }
    let kind = input.kind.as_deref().unwrap_or("one_off").trim();
    if kind != "one_off" && kind != "daily" {
        return Err(format!("任务类型必须是 one_off 或 daily：{kind}"));
    }
    let today_norm = match input.today.as_deref() {
        Some(t) => format_iso_days(parse_iso_days(t)?),
        None => today_iso(),
    };
    let scheduled_date = if kind == "daily" {
        None
    } else {
        let spec = input.date.as_deref().unwrap_or("today");
        Some(resolve_date_spec(spec, &today_norm)?)
    };
    let time = match input.time.as_deref() {
        Some(t) if !t.trim().is_empty() => Some(validate_time_hhmm(t)?),
        _ => None,
    };

    let mut db = open_db(db_path)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut doc = load_or_init_doc_in_tx(&tx)?;
    let mut state = project_state(&doc, &today_norm)?;
    let mut new_revs: Vec<Value> = Vec::new();

    let project_id = match input.project.as_deref() {
        Some(p) if !p.trim().is_empty() => {
            Some(ensure_category_in_doc(&mut doc, &mut state, "projects", p, None, &mut new_revs)?.id)
        }
        _ => None,
    };

    let mut tag_ids: Vec<String> = Vec::new();
    let mut seen_tags: HashSet<String> = HashSet::new();
    if let Some(ref tags) = input.tags {
        for tag in tags {
            if tag.trim().is_empty() {
                continue;
            }
            let cat = ensure_category_in_doc(&mut doc, &mut state, "tags", tag, None, &mut new_revs)?;
            if seen_tags.insert(cat.id.clone()) {
                tag_ids.push(cat.id);
            }
        }
    }
    tag_ids.sort();

    let device_id = doc
        .get("deviceId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少设备 ID".to_string())?
        .to_string();
    let task_id = generate_uuid_v4();
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let detail = input.detail.as_deref().unwrap_or("").to_string();

    let (t1, c1) = advance_clock(&mut doc);
    let task_rev = json!({
        "revisionId": generate_uuid_v4(),
        "entityType": "task",
        "entityId": task_id,
        "parentRevisionIds": [],
        "deviceId": device_id,
        "modifiedAt": t1,
        "logicalCounter": c1,
        "deleted": false,
        "payload": {
            "id": task_id,
            "kind": kind,
            "title": title,
            "detail": detail,
            "time": time,
            "completed": false,
            "createdAt": created_at,
            "scheduledDate": scheduled_date,
            "projectId": project_id,
            "tagIds": tag_ids,
        }
    });
    new_revs.push(task_rev);

    // Match sync-model.js: new tasks sort first by using min(0, ...positions) - 1.
    let revisions: Vec<Revision> = doc
        .get("revisions")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(Revision::from_value).collect())
        .unwrap_or_default();
    let current = current_entities(&revisions);
    let min_pos = current
        .values()
        .filter(|r| r.entity_type == "order" && !r.deleted)
        .filter_map(|r| r.payload.get("position").and_then(|v| v.as_f64()))
        .fold(0.0_f64, f64::min);
    let (t2, c2) = advance_clock(&mut doc);
    let order_rev = json!({
        "revisionId": generate_uuid_v4(),
        "entityType": "order",
        "entityId": task_id,
        "parentRevisionIds": [],
        "deviceId": device_id,
        "modifiedAt": t2,
        "logicalCounter": c2,
        "deleted": false,
        "payload": {
            "position": min_pos - 1.0
        }
    });
    new_revs.push(order_rev);

    append_and_commit_revisions(&tx, &mut doc, &new_revs)?;
    tx.commit().map_err(|e| e.to_string())?;

    let updated = project_state(&doc, &today_norm)?;
    updated
        .tasks
        .into_iter()
        .find(|t| t.id == task_id)
        .ok_or_else(|| "创建任务后未能读取结果".to_string())
}

pub fn update_task(db_path: &Path, task_id: &str, input: &UpdateTaskInput) -> Result<TaskItem, String> {
    let today_norm = match input.today.as_deref() {
        Some(t) => format_iso_days(parse_iso_days(t)?),
        None => today_iso(),
    };
    let mut db = open_db(db_path)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut doc = load_or_init_doc_in_tx(&tx)?;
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

    let mut state = project_state(&doc, &today_norm)?;
    let mut new_revs: Vec<Value> = Vec::new();
    let mut payload = task_winner.payload.clone();
    let kind = payload
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("one_off")
        .to_string();

    if let Some(ref title) = input.title {
        let trimmed = title.trim();
        if trimmed.is_empty() {
            return Err("任务标题不能为空".into());
        }
        payload["title"] = json!(trimmed);
    }
    if let Some(ref detail) = input.detail {
        payload["detail"] = json!(detail);
    }
    if let Some(ref date_spec) = input.date {
        if kind == "daily" {
            return Err("每日任务不支持设置 scheduledDate".into());
        }
        payload["scheduledDate"] = json!(resolve_date_spec(date_spec, &today_norm)?);
    }
    if let Some(ref time_opt) = input.time {
        match time_opt {
            Some(t) if !t.trim().is_empty() => payload["time"] = json!(validate_time_hhmm(t)?),
            _ => payload["time"] = Value::Null,
        }
    }
    if let Some(ref proj_opt) = input.project {
        match proj_opt {
            Some(p) if !p.trim().is_empty() => {
                let cat = ensure_category_in_doc(&mut doc, &mut state, "projects", p, None, &mut new_revs)?;
                payload["projectId"] = json!(cat.id);
            }
            _ => payload["projectId"] = Value::Null,
        }
    }
    if let Some(ref tags) = input.tags {
        let mut tag_ids: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for tag in tags {
            if tag.trim().is_empty() {
                continue;
            }
            let cat = ensure_category_in_doc(&mut doc, &mut state, "tags", tag, None, &mut new_revs)?;
            if seen.insert(cat.id.clone()) {
                tag_ids.push(cat.id);
            }
        }
        tag_ids.sort();
        payload["tagIds"] = json!(tag_ids);
    }

    let device_id = doc
        .get("deviceId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少设备 ID".to_string())?
        .to_string();

    if let Some(completed) = input.completed {
        if kind == "one_off" {
            payload["completed"] = json!(completed);
        } else {
            let comp_id = format!("{task_id}/{today_norm}");
            let comp_key = format!("completion:{comp_id}");
            let parent_ids = parents_for_entity(&heads_map, &comp_key);
            let (t, c) = advance_clock(&mut doc);
            new_revs.push(json!({
                "revisionId": generate_uuid_v4(),
                "entityType": "completion",
                "entityId": comp_id,
                "parentRevisionIds": parent_ids,
                "deviceId": device_id,
                "modifiedAt": t,
                "logicalCounter": c,
                "deleted": false,
                "payload": {
                    "taskId": task_id,
                    "date": today_norm,
                    "completed": completed
                }
            }));
        }
    }

    if crate::canonical_json(&payload) != crate::canonical_json(&task_winner.payload) {
        let parent_ids = parents_for_entity(&heads_map, &task_key);
        let (t, c) = advance_clock(&mut doc);
        new_revs.push(json!({
            "revisionId": generate_uuid_v4(),
            "entityType": "task",
            "entityId": task_id,
            "parentRevisionIds": parent_ids,
            "deviceId": device_id,
            "modifiedAt": t,
            "logicalCounter": c,
            "deleted": false,
            "payload": payload
        }));
    }

    if !new_revs.is_empty() {
        append_and_commit_revisions(&tx, &mut doc, &new_revs)?;
        tx.commit().map_err(|e| e.to_string())?;
    }

    let updated = project_state(&doc, &today_norm)?;
    updated
        .tasks
        .into_iter()
        .find(|t| t.id == task_id)
        .ok_or_else(|| format!("未找到任务：{task_id}"))
}

pub fn set_task_completed(
    db_path: &Path,
    task_id: &str,
    completed: Option<bool>,
    date: Option<&str>,
) -> Result<TaskItem, String> {
    let today_norm = match date {
        Some(d) => resolve_date_spec(d, &today_iso())?,
        None => today_iso(),
    };
    let mut db = open_db(db_path)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut doc = load_or_init_doc_in_tx(&tx)?;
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
    let task_winner = heads_map
        .get(&task_key)
        .and_then(|h| h.last())
        .ok_or_else(|| format!("未找到任务：{task_id}"))?;
    if task_winner.deleted {
        return Err("任务已删除".into());
    }

    let kind = task_winner
        .payload
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("one_off");

    let new_rev = if kind == "daily" {
        let comp_id = format!("{task_id}/{today_norm}");
        let comp_key = format!("completion:{comp_id}");
        let prev_completed = heads_map
            .get(&comp_key)
            .and_then(|h| h.last())
            .filter(|r| !r.deleted)
            .and_then(|r| r.payload.get("completed").and_then(|v| v.as_bool()))
            .unwrap_or(false);
        let next_completed = completed.unwrap_or(!prev_completed);
        if next_completed == prev_completed && heads_map.contains_key(&comp_key) {
            None
        } else {
            let parent_ids = parents_for_entity(&heads_map, &comp_key);
            let (t, c) = advance_clock(&mut doc);
            Some(json!({
                "revisionId": generate_uuid_v4(),
                "entityType": "completion",
                "entityId": comp_id,
                "parentRevisionIds": parent_ids,
                "deviceId": device_id,
                "modifiedAt": t,
                "logicalCounter": c,
                "deleted": false,
                "payload": {
                    "taskId": task_id,
                    "date": today_norm,
                    "completed": next_completed
                }
            }))
        }
    } else {
        let prev_completed = task_winner
            .payload
            .get("completed")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let next_completed = completed.unwrap_or(!prev_completed);
        if next_completed == prev_completed {
            None
        } else {
            let mut payload = task_winner.payload.clone();
            payload["completed"] = json!(next_completed);
            let parent_ids = parents_for_entity(&heads_map, &task_key);
            let (t, c) = advance_clock(&mut doc);
            Some(json!({
                "revisionId": generate_uuid_v4(),
                "entityType": "task",
                "entityId": task_id,
                "parentRevisionIds": parent_ids,
                "deviceId": device_id,
                "modifiedAt": t,
                "logicalCounter": c,
                "deleted": false,
                "payload": payload
            }))
        }
    };

    if let Some(rev) = new_rev {
        append_and_commit_revisions(&tx, &mut doc, &[rev])?;
        tx.commit().map_err(|e| e.to_string())?;
    }

    let updated = project_state(&doc, &today_norm)?;
    updated
        .tasks
        .into_iter()
        .find(|t| t.id == task_id)
        .ok_or_else(|| format!("未找到任务：{task_id}"))
}

pub fn delete_task(db_path: &Path, task_id: &str) -> Result<u64, String> {
    let mut db = open_db(db_path)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut doc = load_or_init_doc_in_tx(&tx)?;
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
    let task_winner = heads_map
        .get(&task_key)
        .and_then(|h| h.last())
        .ok_or_else(|| format!("未找到任务：{task_id}"))?;
    if task_winner.deleted {
        return Err("任务已删除".into());
    }

    let parent_ids = parents_for_entity(&heads_map, &task_key);
    let (t, c) = advance_clock(&mut doc);
    let rev = json!({
        "revisionId": generate_uuid_v4(),
        "entityType": "task",
        "entityId": task_id,
        "parentRevisionIds": parent_ids,
        "deviceId": device_id,
        "modifiedAt": t,
        "logicalCounter": c,
        "deleted": true,
        "payload": task_winner.payload.clone()
    });
    let gen = append_and_commit_revisions(&tx, &mut doc, &[rev])?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(gen)
}

pub fn reorder_tasks(db_path: &Path, ordered_ids: &[String]) -> Result<u64, String> {
    if ordered_ids.is_empty() {
        return Err("排序任务 ID 列表不能为空".into());
    }
    let mut db = open_db(db_path)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut doc = load_or_init_doc_in_tx(&tx)?;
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

    let mut new_revs = Vec::new();
    for (idx, task_id) in ordered_ids.iter().enumerate() {
        let task_key = format!("task:{task_id}");
        let exists = heads_map
            .get(&task_key)
            .and_then(|h| h.last())
            .map(|r| !r.deleted)
            .unwrap_or(false);
        if !exists {
            return Err(format!("未找到任务：{task_id}"));
        }
        let order_key = format!("order:{task_id}");
        let parent_ids = parents_for_entity(&heads_map, &order_key);
        let (t, c) = advance_clock(&mut doc);
        new_revs.push(json!({
            "revisionId": generate_uuid_v4(),
            "entityType": "order",
            "entityId": task_id,
            "parentRevisionIds": parent_ids,
            "deviceId": device_id,
            "modifiedAt": t,
            "logicalCounter": c,
            "deleted": false,
            "payload": {
                "position": idx as f64
            }
        }));
    }

    let gen = append_and_commit_revisions(&tx, &mut doc, &new_revs)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(gen)
}

pub fn list_categories(db_path: &Path) -> Result<CategoriesResponse, String> {
    let doc = load_doc_readonly(db_path)?;
    let state = project_state(&doc, &today_iso())?;
    Ok(CategoriesResponse {
        local_generation: state.local_generation,
        projects: state.projects,
        tags: state.tags,
    })
}

pub fn create_category(
    db_path: &Path,
    kind: &str,
    name: &str,
    color: Option<&str>,
) -> Result<CategoryItem, String> {
    let normalized_kind = match kind {
        "project" | "projects" => "projects",
        "tag" | "tags" => "tags",
        other => return Err(format!("分类类型必须是 projects 或 tags：{other}")),
    };
    let mut db = open_db(db_path)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut doc = load_or_init_doc_in_tx(&tx)?;
    let mut state = project_state(&doc, &today_iso())?;
    let mut new_revs = Vec::new();
    let item = ensure_category_in_doc(
        &mut doc,
        &mut state,
        normalized_kind,
        name,
        color,
        &mut new_revs,
    )?;
    if !new_revs.is_empty() {
        append_and_commit_revisions(&tx, &mut doc, &new_revs)?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(item)
}

pub fn get_memo(db_path: &Path) -> Result<MemoResponse, String> {
    let doc = load_doc_readonly(db_path)?;
    let state = project_state(&doc, &today_iso())?;
    Ok(MemoResponse {
        local_generation: state.local_generation,
        text: state.memo,
    })
}

pub fn set_memo(db_path: &Path, text: &str) -> Result<MemoResponse, String> {
    let mut db = open_db(db_path)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut doc = load_or_init_doc_in_tx(&tx)?;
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
    let parent_ids = parents_for_entity(&heads_map, "memo:main");
    let (t, c) = advance_clock(&mut doc);
    let rev = json!({
        "revisionId": generate_uuid_v4(),
        "entityType": "memo",
        "entityId": "main",
        "parentRevisionIds": parent_ids,
        "deviceId": device_id,
        "modifiedAt": t,
        "logicalCounter": c,
        "deleted": false,
        "payload": {
            "text": text
        }
    });
    let gen = append_and_commit_revisions(&tx, &mut doc, &[rev])?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(MemoResponse {
        local_generation: gen,
        text: text.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db_path() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "floating-todo-core-test-{}-{}",
            std::process::id(),
            generate_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("todo-v3.sqlite3")
    }

    #[test]
    fn full_crud_lifecycle_and_categories_and_memo() {
        let db_path = temp_db_path();
        let today = "2026-11-29";

        // 1. Create one_off task with auto-created project & tags on fresh DB
        let t1 = create_task(
            &db_path,
            &CreateTaskInput {
                title: "整理 Q4 复盘".into(),
                detail: Some("汇总关键指标".into()),
                kind: Some("one_off".into()),
                date: Some("today".into()),
                time: Some("14:30".into()),
                project: Some("工作".into()),
                tags: Some(vec!["高优".into(), "复盘".into()]),
                today: Some(today.into()),
            },
        )
        .unwrap();
        assert_eq!(t1.title, "整理 Q4 复盘");
        assert_eq!(t1.scheduled_date.as_deref(), Some("2026-11-29"));
        assert_eq!(t1.time.as_deref(), Some("14:30"));
        assert_eq!(t1.project_name.as_deref(), Some("工作"));
        assert_eq!(t1.tag_names.len(), 2);
        assert!(!t1.completed);

        // 2. Create daily task reusing existing project by name
        let d1 = create_task(
            &db_path,
            &CreateTaskInput {
                title: "每日站会".into(),
                kind: Some("daily".into()),
                time: Some("10:00".into()),
                project: Some("工作".into()),
                today: Some(today.into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(d1.kind, "daily");
        assert_eq!(d1.project_id, t1.project_id);

        // 3. Create tomorrow task
        let t2 = create_task(
            &db_path,
            &CreateTaskInput {
                title: "提交发版 PR".into(),
                date: Some("tomorrow".into()),
                today: Some(today.into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(t2.scheduled_date.as_deref(), Some("2026-11-30"));
        assert_eq!(t2.day.as_deref(), Some("tomorrow"));

        // 4. List filtering
        let today_list = list_tasks(
            &db_path,
            &ListTasksFilter {
                today: Some(today.into()),
                day: Some("today".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(today_list.total, 2); // t1 + d1

        let proj_list = list_tasks(
            &db_path,
            &ListTasksFilter {
                today: Some(today.into()),
                day: Some("all".into()),
                project: Some("工作".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(proj_list.total, 2);

        // 5. Update task (clear time, move date, change title)
        let updated = update_task(
            &db_path,
            &t1.id,
            &UpdateTaskInput {
                title: Some("整理 Q4 最终复盘".into()),
                date: Some("+2d".into()),
                time: Some(None),
                today: Some(today.into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(updated.title, "整理 Q4 最终复盘");
        assert_eq!(updated.scheduled_date.as_deref(), Some("2026-12-01"));
        assert_eq!(updated.time, None);

        // 6. Complete daily & one_off tasks
        let d1_done = set_task_completed(&db_path, &d1.id, Some(true), Some(today)).unwrap();
        assert!(d1_done.completed);
        assert_eq!(d1_done.streak, 1);

        let t2_done = set_task_completed(&db_path, &t2.id, Some(true), Some(today)).unwrap();
        assert!(t2_done.completed);

        // 7. Reorder tasks
        let gen = reorder_tasks(&db_path, &[t2.id.clone(), t1.id.clone()]).unwrap();
        assert!(gen > 0);

        // 8. Categories & Memo
        let cats = list_categories(&db_path).unwrap();
        assert_eq!(cats.projects.len(), 1);
        assert_eq!(cats.tags.len(), 2);

        let memo = set_memo(&db_path, "明天记得同步周报").unwrap();
        assert_eq!(memo.text, "明天记得同步周报");
        assert_eq!(get_memo(&db_path).unwrap().text, "明天记得同步周报");

        // 9. Delete task
        delete_task(&db_path, &t2.id).unwrap();
        assert!(get_task(&db_path, &t2.id, Some(today)).is_err());

        let _ = std::fs::remove_dir_all(db_path.parent().unwrap());
    }
}
