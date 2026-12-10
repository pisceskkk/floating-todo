use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub fn mcp_server_entry(command: &str) -> Value {
    json!({
        "command": command,
        "args": ["mcp"]
    })
}

pub fn mcp_config_json(command: &str) -> String {
    serde_json::to_string_pretty(&json!({
        "mcpServers": {
            "floating-todo": mcp_server_entry(command)
        }
    }))
    .unwrap_or_default()
}

pub fn claude_code_add_command(command: &str) -> String {
    let quoted = if command.contains(' ') {
        format!("\"{command}\"")
    } else {
        command.to_string()
    };
    format!("claude mcp add floating-todo -- {quoted} mcp")
}

pub fn client_config_path(client: &str) -> Result<PathBuf, String> {
    match client {
        "claude-desktop" | "claude" => {
            #[cfg(target_os = "macos")]
            {
                let base = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
                Ok(base
                    .join("Library")
                    .join("Application Support")
                    .join("Claude")
                    .join("claude_desktop_config.json"))
            }
            #[cfg(target_os = "windows")]
            {
                let base = dirs::config_dir().ok_or_else(|| "无法定位 APPDATA 目录".to_string())?;
                Ok(base.join("Claude").join("claude_desktop_config.json"))
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                let base = dirs::config_dir().ok_or_else(|| "无法定位配置目录".to_string())?;
                Ok(base.join("Claude").join("claude_desktop_config.json"))
            }
        }
        "cursor" => {
            let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
            Ok(home.join(".cursor").join("mcp.json"))
        }
        other => Err(format!(
            "不支持的客户端：{other}（支持 claude-desktop, cursor）"
        )),
    }
}

pub fn install_mcp_for_client(client: &str, command: &str) -> Result<PathBuf, String> {
    let path = client_config_path(client)?;
    install_mcp_at_path(&path, command)?;
    Ok(path)
}

pub fn install_mcp_at_path(path: &Path, command: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录：{e}"))?;
    }
    let mut root: Value = if path.exists() {
        let content =
            std::fs::read_to_string(path).map_err(|e| format!("无法读取配置文件：{e}"))?;
        if content.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            serde_json::from_str(&content).map_err(|e| format!("现有配置文件 JSON 无效：{e}"))?
        }
    } else {
        Value::Object(Map::new())
    };

    let obj = root
        .as_object_mut()
        .ok_or_else(|| "现有配置文件根节点不是 JSON 对象".to_string())?;
    let servers = obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let servers_obj = servers
        .as_object_mut()
        .ok_or_else(|| "mcpServers 字段不是 JSON 对象".to_string())?;
    servers_obj.insert("floating-todo".to_string(), mcp_server_entry(command));

    let formatted = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    std::fs::write(path, format!("{formatted}\n"))
        .map_err(|e| format!("无法写入配置文件：{e}"))?;
    Ok(())
}
