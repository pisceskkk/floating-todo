//! Transactional SQLite reader and mutator for native Home Screen widgets.

use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

use crate::storage::{checkpoint_wal_if_mobile, open_read_connection, open_writable_connection};

use super::date::{format_iso_days, parse_iso_days};
use super::projection::{
    entity_heads, project_widget_snapshot, recurring_occurs_on, revision_state, Revision,
    WidgetSnapshot,
};

pub const DEFAULT_TIME_ZONE: &str = "Asia/Shanghai";

/// Reads `doc.sync.timeZone` from SQLite without acquiring write locks, defaulting to `"Asia/Shanghai"`.
pub fn widget_load_timezone(db_path: &Path) -> String {
    if !db_path.exists() {
        return DEFAULT_TIME_ZONE.to_string();
    }
    let Ok(db) = open_read_connection(db_path) else {
        return DEFAULT_TIME_ZONE.to_string();
    };
    let raw: Option<String> = db
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
        .ok()
        .flatten();
    let Some(raw) = raw else {
        return DEFAULT_TIME_ZONE.to_string();
    };
    let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
        return DEFAULT_TIME_ZONE.to_string();
    };
    doc.get("sync")
        .and_then(|s| s.get("timeZone"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|tz| {
            !tz.is_empty()
                && tz.len() <= 64
                && tz
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"/_+-".contains(&b))
        })
        .unwrap_or(DEFAULT_TIME_ZONE)
        .to_string()
}

pub fn widget_load_snapshot(db_path: &Path, today: &str) -> Result<WidgetSnapshot, String> {
    let today_norm = format_iso_days(parse_iso_days(today)?)?;
    if !db_path.exists() {
        return Ok(WidgetSnapshot::empty(today_norm));
    }
    let db = open_read_connection(db_path)?;
    let raw: Option<String> = match db
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
    {
        Ok(val) => val,
        Err(rusqlite::Error::SqliteFailure(_, Some(msg))) if msg.contains("no such table") => None,
        Err(e) => return Err(e.to_string()),
    };
    let Some(raw) = raw else {
        return Ok(WidgetSnapshot::empty(today_norm));
    };
    let doc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    project_widget_snapshot(&doc, &today_norm)
}

pub fn widget_toggle_task(
    db_path: &Path,
    task_id: &str,
    kind_hint: Option<&str>,
    today: &str,
) -> Result<(WidgetSnapshot, Vec<Value>), String> {
    let today_days = parse_iso_days(today)?;
    let today_norm = format_iso_days(today_days)?;
    let mut db = open_writable_connection(db_path)?;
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
    if !task_winner.payload.is_object() {
        return Err("任务数据格式损坏".into());
    }

    let kind = task_winner
        .payload
        .get("kind")
        .and_then(|v| v.as_str())
        .or_else(|| kind_hint.filter(|k| matches!(*k, "daily" | "one_off")))
        .unwrap_or("one_off");

    // A widget action can outlive its snapshot after midnight or a sync.
    if kind == "daily" && !recurring_occurs_on(&task_winner.payload, today_days) {
        return Err("该任务今天无需打卡".into());
    }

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

    let revision_id = Uuid::new_v4().to_string();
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
        let obj = payload
            .as_object_mut()
            .ok_or_else(|| "任务数据格式损坏".to_string())?;
        obj.insert("completed".to_string(), Value::Bool(!prev_completed));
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

    let entity_key = format!(
        "{}:{}",
        new_rev["entityType"].as_str().unwrap_or(""),
        new_rev["entityId"].as_str().unwrap_or("")
    );

    doc.get_mut("revisions")
        .and_then(|v| v.as_array_mut())
        .ok_or_else(|| "缺少版本记录".to_string())?
        .push(new_rev.clone());
    doc.get_mut("outbox")
        .and_then(|v| v.as_array_mut())
        .ok_or_else(|| "缺少上传队列".to_string())?
        .push(Value::String(revision_id.clone()));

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
    tx.execute(
        "INSERT OR IGNORE INTO revisions(id,entity_key,json) VALUES(?1,?2,?3)",
        params![revision_id, entity_key, new_rev.to_string()],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT OR IGNORE INTO outbox(revision_id) VALUES(?1)",
        [&revision_id],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;
    checkpoint_wal_if_mobile(&db);

    let snapshot = project_widget_snapshot(&doc, &today_norm)?;
    let revisions_out = doc
        .get("revisions")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok((snapshot, revisions_out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::widget::date::shift_date;

    fn temp_db_path(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "floating-todo-widget-test-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    fn seed_db(path: &Path, doc: &Value) {
        let db = open_writable_connection(path).unwrap();
        db.execute(
            "INSERT INTO document(id,json) VALUES(1,?1)",
            [doc.to_string()],
        )
        .unwrap();
    }

    #[test]
    fn projects_rollover_order_nfkc_categories_and_daily_streaks() {
        let doc = json!({
            "schemaVersion": 3,
            "protocolVersion": 1,
            "localGeneration": 4,
            "deviceId": "dev-a",
            "clock": [1000, 5],
            "sync": { "timeZone": "America/New_York" },
            "outbox": [],
            "revisions": [
                {
                    "revisionId": "p1", "entityType": "projects", "entityId": "proj-1",
                    "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 100, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "proj-1", "name": "ＡＢＣ", "color": "#2563eb" }
                },
                {
                    "revisionId": "p2", "entityType": "projects", "entityId": "proj-2",
                    "parentRevisionIds": [], "deviceId": "dev-b", "modifiedAt": 105, "logicalCounter": 0, "deleted": false,
                    "payload": { "id": "proj-2", "name": "abc", "color": "#16a34a" }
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
                    "payload": { "id": "task-3", "kind": "one_off", "title": "今日优先", "detail": "", "time": "15:30", "completed": false, "createdAt": 12, "scheduledDate": "2026-11-23", "projectId": "proj-2", "tagIds": [] }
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
        // NFKC aliases "ＡＢＣ" (proj-1) and "abc" (proj-2) into the newer winner ("abc", #16a34a).
        assert_eq!(snap.today_tasks[0].project_name.as_deref(), Some("abc"));
        assert_eq!(snap.today_tasks[1].project_name.as_deref(), Some("abc"));
        assert_eq!(snap.today_tasks[0].project_color.as_deref(), Some("#16a34a"));

        let recent_ids: Vec<&str> = snap.recent_tasks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(recent_ids, vec!["task-3", "task-1", "task-4"]);

        assert_eq!(snap.daily_tasks.len(), 1);
        assert!(!snap.daily_tasks[0].completed);
        assert_eq!(snap.daily_tasks[0].streak, 6);

        let path = temp_db_path("tz.sqlite3");
        seed_db(&path, &doc);
        assert_eq!(widget_load_timezone(&path), "America/New_York");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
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

        let (snap1, _) = widget_toggle_task(&path, "t1", Some("one_off"), "2026-11-23").unwrap();
        assert_eq!(snap1.local_generation, 3);
        assert_eq!(snap1.incomplete_count, 0);
        assert_eq!(snap1.completed_count, 1);
        assert!(snap1.today_tasks[0].completed);

        let (snap2, _) = widget_toggle_task(&path, "h1", Some("daily"), "2026-11-23").unwrap();
        assert_eq!(snap2.local_generation, 4);
        assert!(snap2.daily_tasks[0].completed);
        assert_eq!(snap2.daily_tasks[0].streak, 1);

        let (snap3, revs) = widget_toggle_task(&path, "h1", Some("daily"), "2026-11-23").unwrap();
        assert_eq!(snap3.local_generation, 5);
        assert!(!snap3.daily_tasks[0].completed);
        assert_eq!(snap3.daily_tasks[0].streak, 0);
        assert_eq!(revs.len(), 5);

        let db = open_read_connection(&path).unwrap();
        let outbox_count: i64 = db
            .query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0))
            .unwrap();
        assert_eq!(outbox_count, 3);

        let loaded = widget_load_snapshot(&path, "2026-11-23").unwrap();
        assert_eq!(loaded.local_generation, 5);

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn projects_recurring_tasks_only_on_scheduled_dates() {
        let mut doc = json!({
            "schemaVersion": 3,
            "revisions": [{
                "revisionId": "r1", "entityType": "task", "entityId": "series",
                "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 100,
                "logicalCounter": 0, "deleted": false,
                "payload": { "id": "series", "kind": "daily", "title": "复盘" }
            }]
        });
        for (rule, start, date, due) in [
            ("daily", "2024-01-31", "2024-01-30", false),
            ("daily", "2024-01-31", "2024-01-31", true),
            ("weekdays", "2024-02-02", "2024-02-02", true),
            ("weekdays", "2024-02-02", "2024-02-03", false),
            ("weekdays", "2024-02-02", "2024-02-04", false),
            ("weekdays", "2024-02-02", "2024-02-05", true),
            ("weekly", "2024-02-02", "2024-01-26", false),
            ("weekly", "2024-02-02", "2024-02-08", false),
            ("weekly", "2024-02-02", "2024-02-09", true),
            ("monthly", "2024-01-31", "2024-02-28", false),
            ("monthly", "2024-01-31", "2024-02-29", true),
            ("monthly", "2024-01-31", "2024-03-29", false),
            ("monthly", "2024-01-31", "2024-03-31", true),
            ("monthly", "2024-01-31", "2025-02-28", true),
            ("monthly", "2024-01-20", "2024-02-29", false),
        ] {
            let task = &mut doc["revisions"][0]["payload"];
            task["repeat"] = json!(rule);
            task["scheduledDate"] = json!(start);
            let snap = project_widget_snapshot(&doc, date).unwrap();
            assert_eq!(!snap.daily_tasks.is_empty(), due, "{rule} {start} on {date}");
        }
    }

    #[test]
    fn stale_widget_cannot_toggle_a_weekly_task_on_an_off_day() {
        let path = temp_db_path("weekly.sqlite3");
        let doc = json!({
            "schemaVersion": 3, "localGeneration": 1, "deviceId": "dev-a",
            "clock": [100, 0], "outbox": [],
            "revisions": [{
                "revisionId": "r1", "entityType": "task", "entityId": "series",
                "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 100,
                "logicalCounter": 0, "deleted": false,
                "payload": { "id": "series", "kind": "daily", "title": "周报",
                             "repeat": "weekly", "scheduledDate": "2024-02-02" }
            }]
        });
        seed_db(&path, &doc);

        let toggle = |date| widget_toggle_task(&path, "series", Some("daily"), date);
        let (done, _) = toggle("2024-02-02").unwrap();
        assert!(done.daily_tasks[0].completed);
        assert_eq!(done.daily_tasks[0].streak, 0);
        assert!(toggle("2024-02-03").is_err());
        let next = widget_load_snapshot(&path, "2024-02-09").unwrap();
        assert_eq!(next.local_generation, done.local_generation);
        assert!(!next.daily_tasks[0].completed);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn rejects_overflowing_dates_and_non_object_payloads() {
        assert!(parse_iso_days("999999999999-01-01").is_err());
        assert!(shift_date("9999-12-31", i64::MAX).is_err());
        let doc = json!({
            "schemaVersion": 3,
            "localGeneration": 1,
            "revisions": [{
                "revisionId": "d1", "entityType": "task", "entityId": "h1",
                "parentRevisionIds": [], "deviceId": "dev-a", "modifiedAt": 100, "logicalCounter": 0, "deleted": false,
                "payload": { "id": "h1", "kind": "daily", "title": "bad streak", "legacyStreak": { "date": "2026-11-21", "count": i64::MIN } }
            }]
        });
        let snap = project_widget_snapshot(&doc, "2026-11-23").unwrap();
        assert_eq!(snap.daily_tasks[0].streak, 0);
    }
}
