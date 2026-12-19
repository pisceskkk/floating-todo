//! Version-3 revision DAG resolution and widget snapshot projection.

use icu_normalizer::ComposingNormalizer;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

use super::date::{civil_from_days, days_between, format_iso_days, parse_iso_days, shift_date};

const DAY_KEYS: [&str; 3] = ["today", "tomorrow", "dayAfterTomorrow"];

#[derive(Debug, Clone, Serialize, PartialEq)]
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

#[derive(Debug, Clone, Serialize, PartialEq)]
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

impl WidgetSnapshot {
    pub fn empty(today: String) -> Self {
        Self {
            today,
            local_generation: 0,
            incomplete_count: 0,
            completed_count: 0,
            total_count: 0,
            today_tasks: Vec::new(),
            recent_tasks: Vec::new(),
            daily_tasks: Vec::new(),
        }
    }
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

pub(crate) fn compare_revision(a: &Revision, b: &Revision) -> std::cmp::Ordering {
    a.modified_at
        .cmp(&b.modified_at)
        .then_with(|| a.logical_counter.cmp(&b.logical_counter))
        .then_with(|| a.device_id.cmp(&b.device_id))
        .then_with(|| a.revision_id.cmp(&b.revision_id))
}

fn canonical_json(value: &Value) -> String {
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

fn normalize_category_name(raw: &str) -> String {
    let normalizer = ComposingNormalizer::new_nfkc();
    normalizer.normalize(raw.trim()).to_lowercase()
}

fn union_root(parent: &HashMap<String, String>, key: &str) -> String {
    let mut cur = key.to_string();
    while let Some(next) = parent.get(&cur) {
        cur = next.clone();
    }
    cur
}

/// Computes canonical alias entity keys (`projects:<id>`, `tags:<id>`) using NFKC + lowercase
/// matching, identical to `src/sync-model.js:categoryAliases`.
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
            .unwrap_or("");
        let name_key = format!("{}:{}", r.entity_type, normalize_category_name(raw_name));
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
    entity_heads_with_aliases(revisions, &aliases)
}

fn entity_heads_with_aliases(
    revisions: &[Revision],
    aliases: &HashMap<String, String>,
) -> HashMap<String, Vec<Revision>> {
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

fn repeat_rule(payload: &Value) -> &str {
    payload.get("repeat").and_then(Value::as_str).unwrap_or("daily")
}

/// Recurring tasks share the v3 "daily" kind. Match schedule.js on civil dates.
pub(super) fn recurring_occurs_on(payload: &Value, today: i64) -> bool {
    let repeat = repeat_rule(payload);
    let Some(date) = payload.get("scheduledDate").filter(|v| !v.is_null()) else {
        return repeat == "daily"; // Legacy habits have no start date.
    };
    let Some(start) = date.as_str().and_then(|s| parse_iso_days(s).ok()) else {
        return false;
    };
    if today < start {
        return false;
    }
    match repeat {
        "daily" => true,
        "weekdays" => (today + 3).rem_euclid(7) < 5, // 1970-01-01 was Thursday.
        "weekly" => (today - start) % 7 == 0,
        "monthly" => {
            let anchor = civil_from_days(start).2;
            let day = civil_from_days(today).2;
            day == anchor || (day < anchor && civil_from_days(today + 1).2 == 1)
        }
        _ => false,
    }
}

pub fn project_widget_snapshot(doc: &Value, today: &str) -> Result<WidgetSnapshot, String> {
    let today_days = parse_iso_days(today)?;
    let today_norm = format_iso_days(today_days)?;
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

    let identity_aliases = category_aliases(&revisions);
    let current: HashMap<String, Revision> = entity_heads_with_aliases(&revisions, &identity_aliases)
        .into_iter()
        .filter_map(|(k, mut heads)| heads.pop().map(|winner| (k, winner)))
        .collect();

    let id_aliases: HashMap<String, String> = identity_aliases
        .into_iter()
        .map(|(k, v)| {
            let id = v.split_once(':').map(|(_, id)| id).unwrap_or(&v).to_string();
            (k, id)
        })
        .collect();

    let mut live_projects: HashMap<String, (String, String)> = HashMap::new();
    let mut live_tags: HashSet<String> = HashSet::new();

    for (key, winner) in &current {
        if winner.deleted {
            continue;
        }
        if winner.entity_type == "projects" {
            let canonical_id = key
                .split_once(':')
                .map(|(_, id)| id)
                .unwrap_or(&winner.entity_id)
                .to_string();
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
            live_projects.insert(canonical_id, (name, color));
        } else if winner.entity_type == "tags" {
            let canonical_id = key
                .split_once(':')
                .map(|(_, id)| id)
                .unwrap_or(&winner.entity_id)
                .to_string();
            live_tags.insert(canonical_id);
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
            if !recurring_occurs_on(p, today_days) {
                continue;
            }
            let completed = *completions
                .get(&format!("{id}/{today_norm}"))
                .unwrap_or(&false);
            let mut day = if completed {
                today_norm.clone()
            } else {
                shift_date(&today_norm, -1)?
            };
            let mut streak: u32 = 0;
            while *completions.get(&format!("{id}/{day}")).unwrap_or(&false) {
                streak = streak.saturating_add(1);
                day = shift_date(&day, -1)?;
            }
            if let Some(legacy) = p.get("legacyStreak").and_then(|v| v.as_object()) {
                if !completions.contains_key(&format!("{id}/{day}")) {
                    if let (Some(l_date), Some(l_count)) = (
                        legacy.get("date").and_then(|v| v.as_str()),
                        legacy.get("count").and_then(|v| v.as_i64()),
                    ) {
                        if l_count > 0 {
                            if let Ok(start) = shift_date(l_date, 1i64.saturating_sub(l_count)) {
                                if day.as_str() >= start.as_str() && day.as_str() <= l_date {
                                    let prefix = format!("{id}/");
                                    let mut cancelled: Option<String> = None;
                                    for (k, done) in &completions {
                                        if !done && k.starts_with(&prefix) {
                                            let d_part = &k[prefix.len()..];
                                            if d_part >= start.as_str()
                                                && d_part <= day.as_str()
                                                && cancelled
                                                    .as_deref()
                                                    .is_none_or(|prev| d_part > prev)
                                            {
                                                cancelled = Some(d_part.to_string());
                                            }
                                        }
                                    }
                                    let from_date = cancelled.as_deref().unwrap_or(start.as_str());
                                    if let Ok(diff) = days_between(from_date, &day) {
                                        let extra = diff + if cancelled.is_some() { 0 } else { 1 };
                                        if extra > 0 {
                                            streak = streak
                                                .saturating_add(u32::try_from(extra).unwrap_or(u32::MAX));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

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
                    streak: if repeat_rule(p) == "daily" { streak } else { 0 },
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
            let Some(offset) = sched_days.checked_sub(today_days) else {
                continue;
            };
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
