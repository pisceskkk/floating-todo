use floating_todo_core::ops::{
    create_category, create_task, delete_task, get_memo, get_task, list_categories, list_tasks,
    reorder_tasks, set_memo, set_task_completed, update_task, CreateTaskInput, ListTasksFilter,
    UpdateTaskInput,
};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::Path;

const SERVER_NAME: &str = "floating-todo";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn run_stdio_server(db_path: &Path) -> Result<(), String> {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => return Err(format!("读取 stdin 失败：{e}")),
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {e}") }
                });
                write_json_line(&mut out, &err)?;
                continue;
            }
        };

        if let Some(resp) = handle_jsonrpc_message(db_path, &req) {
            write_json_line(&mut out, &resp)?;
        }
    }
    Ok(())
}

fn write_json_line<W: Write>(out: &mut W, value: &Value) -> Result<(), String> {
    let encoded = serde_json::to_string(value).map_err(|e| e.to_string())?;
    writeln!(out, "{encoded}").map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())
}

pub fn handle_jsonrpc_message(db_path: &Path, req: &Value) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications (no id) must not receive a JSON-RPC response.
    if id.is_none() || method.starts_with("notifications/") {
        return None;
    }
    let id = id.unwrap();

    let result = match method {
        "initialize" => {
            let client_version = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            Ok(json!({
                "protocolVersion": client_version,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false }
                },
                "serverInfo": {
                    "name": SERVER_NAME,
                    "version": SERVER_VERSION
                },
                "instructions": "Manage local floating-todo tasks (one-off and daily habits), projects, tags, and memo. Dates accept 'today', 'tomorrow', 'dayAfterTomorrow', '+Nd', or 'YYYY-MM-DD'."
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            Ok(execute_tool(db_path, name, &args))
        }
        "resources/list" => Ok(json!({
            "resources": [
                {
                    "uri": "floating-todo://tasks/today",
                    "name": "Today's Tasks",
                    "description": "Today's one-off and daily tasks in floating-todo",
                    "mimeType": "application/json"
                },
                {
                    "uri": "floating-todo://memo",
                    "name": "Floating Todo Memo",
                    "description": "Current memo text in floating-todo",
                    "mimeType": "text/plain"
                }
            ]
        })),
        "resources/read" => {
            let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
            match uri {
                "floating-todo://tasks/today" => list_tasks(
                    db_path,
                    &ListTasksFilter {
                        day: Some("today".into()),
                        ..Default::default()
                    },
                )
                .map(|res| {
                    json!({
                        "contents": [{
                            "uri": uri,
                            "mimeType": "application/json",
                            "text": serde_json::to_string_pretty(&res).unwrap_or_default()
                        }]
                    })
                }),
                "floating-todo://memo" => get_memo(db_path).map(|res| {
                    json!({
                        "contents": [{
                            "uri": uri,
                            "mimeType": "text/plain",
                            "text": res.text
                        }]
                    })
                }),
                _ => Err(format!("未知资源 URI：{uri}")),
            }
        }
        _ => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }));
        }
    };

    Some(match result {
        Ok(val) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": val
        }),
        Err(msg) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32602, "message": msg }
        }),
    })
}

fn tool_ok(value: impl serde::Serialize) -> Value {
    let text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into());
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false
    })
}

fn tool_err(message: impl Into<String>) -> Value {
    json!({
        "content": [{ "type": "text", "text": message.into() }],
        "isError": true
    })
}

fn execute_tool(db_path: &Path, name: &str, args: &Value) -> Value {
    match name {
        "list_tasks" => {
            let filter: ListTasksFilter = match serde_json::from_value(args.clone()) {
                Ok(f) => f,
                Err(e) => return tool_err(format!("参数格式错误：{e}")),
            };
            match list_tasks(db_path, &filter) {
                Ok(res) => tool_ok(res),
                Err(e) => tool_err(e),
            }
        }
        "get_task" => {
            let Some(id) = args.get("id").and_then(|v| v.as_str()) else {
                return tool_err("缺少必填参数 id");
            };
            let today = args.get("today").and_then(|v| v.as_str());
            match get_task(db_path, id, today) {
                Ok(task) => tool_ok(task),
                Err(e) => tool_err(e),
            }
        }
        "create_task" => {
            let input: CreateTaskInput = match serde_json::from_value(args.clone()) {
                Ok(i) => i,
                Err(e) => return tool_err(format!("参数格式错误：{e}")),
            };
            match create_task(db_path, &input) {
                Ok(task) => tool_ok(task),
                Err(e) => tool_err(e),
            }
        }
        "update_task" => {
            let Some(id) = args.get("id").and_then(|v| v.as_str()) else {
                return tool_err("缺少必填参数 id");
            };
            let mut input = UpdateTaskInput::default();
            if let Some(v) = args.get("title").and_then(|v| v.as_str()) {
                input.title = Some(v.to_string());
            }
            if let Some(v) = args.get("detail").and_then(|v| v.as_str()) {
                input.detail = Some(v.to_string());
            }
            if let Some(v) = args.get("date").and_then(|v| v.as_str()) {
                input.date = Some(v.to_string());
            }
            if let Some(v) = args.get("time") {
                input.time = Some(v.as_str().map(String::from));
            }
            if let Some(v) = args.get("project") {
                input.project = Some(v.as_str().map(String::from));
            }
            if let Some(arr) = args.get("tags").and_then(|v| v.as_array()) {
                input.tags = Some(
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect(),
                );
            }
            if let Some(v) = args.get("completed").and_then(|v| v.as_bool()) {
                input.completed = Some(v);
            }
            if let Some(v) = args.get("today").and_then(|v| v.as_str()) {
                input.today = Some(v.to_string());
            }
            match update_task(db_path, id, &input) {
                Ok(task) => tool_ok(task),
                Err(e) => tool_err(e),
            }
        }
        "complete_task" => {
            let Some(id) = args.get("id").and_then(|v| v.as_str()) else {
                return tool_err("缺少必填参数 id");
            };
            let completed = args.get("completed").and_then(|v| v.as_bool());
            let date = args.get("date").and_then(|v| v.as_str());
            match set_task_completed(db_path, id, completed, date) {
                Ok(task) => tool_ok(task),
                Err(e) => tool_err(e),
            }
        }
        "delete_task" => {
            let Some(id) = args.get("id").and_then(|v| v.as_str()) else {
                return tool_err("缺少必填参数 id");
            };
            match delete_task(db_path, id) {
                Ok(gen) => tool_ok(json!({ "deleted": true, "id": id, "localGeneration": gen })),
                Err(e) => tool_err(e),
            }
        }
        "reorder_tasks" => {
            let Some(arr) = args.get("ids").and_then(|v| v.as_array()) else {
                return tool_err("缺少必填参数 ids（字符串数组）");
            };
            let ids: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect();
            match reorder_tasks(db_path, &ids) {
                Ok(gen) => tool_ok(json!({ "reordered": ids.len(), "localGeneration": gen })),
                Err(e) => tool_err(e),
            }
        }
        "list_categories" => match list_categories(db_path) {
            Ok(cats) => tool_ok(cats),
            Err(e) => tool_err(e),
        },
        "create_category" => {
            let Some(kind) = args.get("kind").and_then(|v| v.as_str()) else {
                return tool_err("缺少必填参数 kind（projects 或 tags）");
            };
            let Some(name) = args.get("name").and_then(|v| v.as_str()) else {
                return tool_err("缺少必填参数 name");
            };
            let color = args.get("color").and_then(|v| v.as_str());
            match create_category(db_path, kind, name, color) {
                Ok(cat) => tool_ok(cat),
                Err(e) => tool_err(e),
            }
        }
        "get_memo" => match get_memo(db_path) {
            Ok(memo) => tool_ok(memo),
            Err(e) => tool_err(e),
        },
        "set_memo" => {
            let Some(text) = args.get("text").and_then(|v| v.as_str()) else {
                return tool_err("缺少必填参数 text");
            };
            match set_memo(db_path, text) {
                Ok(memo) => tool_ok(memo),
                Err(e) => tool_err(e),
            }
        }
        other => tool_err(format!("未知工具：{other}")),
    }
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "list_tasks",
            "description": "List tasks from floating-todo with optional filtering by day, kind, completion status, project, tag, or search query.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "day": { "type": "string", "description": "Filter by day bucket: 'today', 'tomorrow', 'dayAfterTomorrow', 'upcoming' (default), 'all', or 'YYYY-MM-DD'." },
                    "kind": { "type": "string", "enum": ["one_off", "daily", "all"], "description": "Task kind filter (default 'all')." },
                    "status": { "type": "string", "enum": ["open", "completed", "all"], "description": "Completion status filter (default 'all')." },
                    "project": { "type": "string", "description": "Filter by project name or ID." },
                    "tag": { "type": "string", "description": "Filter by tag name or ID." },
                    "query": { "type": "string", "description": "Substring search across title and detail." }
                }
            }
        },
        {
            "name": "get_task",
            "description": "Get details of a single task by ID.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string", "description": "Task ID." }
                }
            }
        },
        {
            "name": "create_task",
            "description": "Create a new one-off task or daily habit in floating-todo. Projects and tags can be passed by name and will be matched or auto-created.",
            "inputSchema": {
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string", "description": "Task title." },
                    "detail": { "type": "string", "description": "Optional notes/description." },
                    "kind": { "type": "string", "enum": ["one_off", "daily"], "description": "Task kind (default 'one_off')." },
                    "date": { "type": "string", "description": "Scheduled date for one_off tasks: 'today' (default), 'tomorrow', 'dayAfterTomorrow', '+Nd', or 'YYYY-MM-DD'." },
                    "time": { "type": "string", "description": "Optional reminder time in 24-hour 'HH:MM' format." },
                    "project": { "type": "string", "description": "Optional project name or ID." },
                    "tags": { "type": "array", "items": { "type": "string" }, "description": "Optional list of tag names or IDs." }
                }
            }
        },
        {
            "name": "update_task",
            "description": "Update an existing task's title, detail, date, reminder time, project, tags, or completion state. Pass null for time or project to clear them.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string", "description": "Task ID." },
                    "title": { "type": "string" },
                    "detail": { "type": "string" },
                    "date": { "type": "string", "description": "'today', 'tomorrow', 'dayAfterTomorrow', '+Nd', or 'YYYY-MM-DD'." },
                    "time": { "type": ["string", "null"], "description": "'HH:MM' or null to clear." },
                    "project": { "type": ["string", "null"], "description": "Project name/ID or null to clear." },
                    "tags": { "type": "array", "items": { "type": "string" }, "description": "Replace task tags." },
                    "completed": { "type": "boolean" }
                }
            }
        },
        {
            "name": "complete_task",
            "description": "Mark a task completed, incomplete, or toggle it (when 'completed' is omitted). Works for both one-off tasks and daily habits.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string", "description": "Task ID." },
                    "completed": { "type": "boolean", "description": "Set true/false explicitly, or omit to toggle." },
                    "date": { "type": "string", "description": "Optional date for daily check-ins (defaults to today)." }
                }
            }
        },
        {
            "name": "delete_task",
            "description": "Delete a task (soft-delete revision synced across devices).",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string", "description": "Task ID." }
                }
            }
        },
        {
            "name": "reorder_tasks",
            "description": "Set the display order of tasks by passing their IDs in desired top-to-bottom order.",
            "inputSchema": {
                "type": "object",
                "required": ["ids"],
                "properties": {
                    "ids": { "type": "array", "items": { "type": "string" }, "description": "Ordered task IDs." }
                }
            }
        },
        {
            "name": "list_categories",
            "description": "List all projects and tags.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "create_category",
            "description": "Create or return an existing project or tag.",
            "inputSchema": {
                "type": "object",
                "required": ["kind", "name"],
                "properties": {
                    "kind": { "type": "string", "enum": ["projects", "tags"] },
                    "name": { "type": "string" },
                    "color": { "type": "string", "description": "Optional hex color '#rrggbb'." }
                }
            }
        },
        {
            "name": "get_memo",
            "description": "Read the floating-todo memo text.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "set_memo",
            "description": "Replace the floating-todo memo text.",
            "inputSchema": {
                "type": "object",
                "required": ["text"],
                "properties": {
                    "text": { "type": "string" }
                }
            }
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use floating_todo_core::generate_uuid_v4;

    #[test]
    fn mcp_initialize_list_and_task_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "floating-todo-mcp-test-{}-{}",
            std::process::id(),
            generate_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("todo-v3.sqlite3");

        let init = handle_jsonrpc_message(
            &db,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2024-11-05" } }),
        )
        .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "floating-todo");

        // Notification returns None
        assert!(handle_jsonrpc_message(
            &db,
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        )
        .is_none());

        let tools = handle_jsonrpc_message(
            &db,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        )
        .unwrap();
        assert!(tools["result"]["tools"].as_array().unwrap().len() >= 10);

        let created = handle_jsonrpc_message(
            &db,
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "create_task",
                    "arguments": { "title": "MCP 测试任务", "date": "today", "project": "Agent" }
                }
            }),
        )
        .unwrap();
        assert_eq!(created["result"]["isError"], false);
        let body: Value =
            serde_json::from_str(created["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        let task_id = body["id"].as_str().unwrap().to_string();

        let listed = handle_jsonrpc_message(
            &db,
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "list_tasks",
                    "arguments": { "day": "today" }
                }
            }),
        )
        .unwrap();
        let list_body: Value =
            serde_json::from_str(listed["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(list_body["total"], 1);
        assert_eq!(list_body["tasks"][0]["id"], task_id);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
