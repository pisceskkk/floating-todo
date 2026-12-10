use serde::Serialize;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClientStatus {
    pub id: String,
    pub name: String,
    pub config_path: String,
    pub configured: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCliStatus {
    pub platform: String,
    pub binary_found: bool,
    pub binary_path: Option<String>,
    pub installed_path: Option<String>,
    pub command: String,
    pub in_path: bool,
    pub path_hint: Option<String>,
    pub db_path: String,
    pub mcp_config_json: String,
    pub claude_code_command: String,
    pub clients: Vec<McpClientStatus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMcpInstallResult {
    pub client: String,
    pub config_path: String,
    pub command: String,
}

#[cfg(desktop)]
fn cli_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "floating-todo-cli.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "floating-todo-cli"
    }
}

#[cfg(desktop)]
fn user_cli_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "floating-todo.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "floating-todo"
    }
}

#[cfg(desktop)]
fn resolve_bundled_cli_binary() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?;
    let bin_name = cli_binary_name();

    // 1. Next to running desktop executable (standard Tauri sidecar location)
    let adjacent = exe_dir.join(bin_name);
    if adjacent.is_file() {
        return Some(adjacent);
    }

    // 2. Development workspace fallbacks (crates/cli/target/{release,debug})
    let mut cur = Some(exe_dir);
    for _ in 0..5 {
        let Some(dir) = cur else { break };
        let release_bin = dir.join("crates/cli/target/release").join(bin_name);
        if release_bin.is_file() {
            return Some(release_bin);
        }
        let debug_bin = dir.join("crates/cli/target/debug").join(bin_name);
        if debug_bin.is_file() {
            return Some(debug_bin);
        }
        cur = dir.parent();
    }
    None
}

#[cfg(desktop)]
fn installed_cli_locations() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(target_os = "macos")]
    {
        out.push(PathBuf::from("/usr/local/bin").join(user_cli_name()));
        if let Some(home) = dirs::home_dir() {
            out.push(home.join(".local/bin").join(user_cli_name()));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = dirs::data_local_dir() {
            out.push(local.join("floating-todo").join("bin").join(user_cli_name()));
        }
    }
    #[cfg(all(desktop, not(any(target_os = "macos", target_os = "windows"))))]
    {
        if let Some(home) = dirs::home_dir() {
            out.push(home.join(".local/bin").join(user_cli_name()));
        }
    }
    out
}

#[cfg(desktop)]
fn dir_in_env_path(dir: &Path) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    let target = dir.to_string_lossy().to_lowercase();
    std::env::split_paths(&path_var).any(|p| {
        let s = p.to_string_lossy().trim_end_matches(['/', '\\']).to_lowercase();
        s == target.trim_end_matches(['/', '\\'])
    })
}

#[cfg(desktop)]
fn client_config_path(client: &str) -> Result<PathBuf, String> {
    match client {
        "claude-desktop" => {
            #[cfg(target_os = "macos")]
            {
                let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
                Ok(home.join("Library/Application Support/Claude/claude_desktop_config.json"))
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
        other => Err(format!("不支持的客户端：{other}")),
    }
}

#[cfg(desktop)]
fn is_client_configured(path: &Path) -> bool {
    let Ok(content) = std::fs::read_to_string(path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&content) else {
        return false;
    };
    val.get("mcpServers")
        .and_then(|v| v.as_object())
        .map(|m| m.contains_key("floating-todo"))
        .unwrap_or(false)
}

#[cfg(desktop)]
fn build_status(app: &AppHandle) -> Result<AgentCliStatus, String> {
    let db_path = crate::sync_storage::storage_db_path(app)?
        .display()
        .to_string();
    let bundled = resolve_bundled_cli_binary();
    let installed = installed_cli_locations()
        .into_iter()
        .find(|p| p.exists() || p.symlink_metadata().is_ok());

    let in_path = installed
        .as_deref()
        .and_then(|p| p.parent())
        .map(dir_in_env_path)
        .unwrap_or(false);

    let command = if in_path {
        "floating-todo".to_string()
    } else if let Some(ref p) = installed {
        p.display().to_string()
    } else if let Some(ref p) = bundled {
        p.display().to_string()
    } else {
        "floating-todo".to_string()
    };

    let path_hint = if installed.is_some() && !in_path {
        #[cfg(target_os = "macos")]
        {
            Some("如需在终端直接输入 floating-todo，可将 export PATH=\"$HOME/.local/bin:$PATH\" 加入 ~/.zshrc".into())
        }
        #[cfg(target_os = "windows")]
        {
            Some("已写入用户 PATH，重新打开终端或重启 Agent 客户端后生效".into())
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            None
        }
    } else {
        None
    };

    let mcp_config_json = serde_json::to_string_pretty(&json!({
        "mcpServers": {
            "floating-todo": {
                "command": command,
                "args": ["mcp"]
            }
        }
    }))
    .unwrap_or_default();

    let quoted_cmd = if command.contains(' ') {
        format!("\"{command}\"")
    } else {
        command.clone()
    };
    let claude_code_command = format!("claude mcp add floating-todo -- {quoted_cmd} mcp");

    let mut clients = Vec::new();
    for (id, name) in [("claude-desktop", "Claude Desktop"), ("cursor", "Cursor")] {
        if let Ok(path) = client_config_path(id) {
            clients.push(McpClientStatus {
                id: id.to_string(),
                name: name.to_string(),
                configured: is_client_configured(&path),
                config_path: path.display().to_string(),
            });
        }
    }

    Ok(AgentCliStatus {
        platform: std::env::consts::OS.to_string(),
        binary_found: bundled.is_some() || installed.is_some(),
        binary_path: bundled.map(|p| p.display().to_string()),
        installed_path: installed.map(|p| p.display().to_string()),
        command,
        in_path,
        path_hint,
        db_path,
        mcp_config_json,
        claude_code_command,
        clients,
    })
}

#[tauri::command]
pub fn agent_cli_status(app: AppHandle) -> Result<AgentCliStatus, String> {
    #[cfg(desktop)]
    {
        build_status(&app)
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Err("CLI / MCP 接入仅支持桌面端（macOS / Windows）".into())
    }
}

#[tauri::command]
pub fn agent_install_cli(app: AppHandle) -> Result<AgentCliStatus, String> {
    #[cfg(not(desktop))]
    {
        let _ = app;
        return Err("CLI / MCP 接入仅支持桌面端（macOS / Windows）".into());
    }

    #[cfg(desktop)]
    {
        let source = resolve_bundled_cli_binary()
            .ok_or_else(|| "未找到内置命令行程序 floating-todo-cli，请重新安装应用或先构建 CLI".to_string())?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            // Prefer /usr/local/bin if writable, otherwise ~/.local/bin (no sudo required).
            let usr_local = PathBuf::from("/usr/local/bin").join(user_cli_name());
            let mut linked = false;
            if Path::new("/usr/local/bin").is_dir() {
                if usr_local.symlink_metadata().is_ok() {
                    let _ = std::fs::remove_file(&usr_local);
                }
                if symlink(&source, &usr_local).is_ok() {
                    linked = true;
                }
            }
            if !linked {
                let home = dirs::home_dir().ok_or_else(|| "无法定位用户主目录".to_string())?;
                let bin_dir = home.join(".local/bin");
                std::fs::create_dir_all(&bin_dir)
                    .map_err(|e| format!("无法创建 ~/.local/bin：{e}"))?;
                let target = bin_dir.join(user_cli_name());
                if target.symlink_metadata().is_ok() {
                    std::fs::remove_file(&target)
                        .map_err(|e| format!("无法替换旧软链接：{e}"))?;
                }
                symlink(&source, &target).map_err(|e| format!("创建软链接失败：{e}"))?;
            }
        }

        #[cfg(target_os = "windows")]
        {
            let local =
                dirs::data_local_dir().ok_or_else(|| "无法定位 LOCALAPPDATA 目录".to_string())?;
            let bin_dir = local.join("floating-todo").join("bin");
            std::fs::create_dir_all(&bin_dir)
                .map_err(|e| format!("无法创建命令行目录：{e}"))?;
            let target = bin_dir.join(user_cli_name());
            std::fs::copy(&source, &target).map_err(|e| format!("复制命令行程序失败：{e}"))?;

            // Append bin_dir to User PATH (idempotent) via PowerShell Environment API.
            let dir_str = bin_dir.display().to_string().replace('\'', "''");
            let ps_script = format!(
                "$dir = '{dir_str}'; \
                 $cur = [Environment]::GetEnvironmentVariable('Path', 'User'); \
                 $parts = @(); if ($cur) {{ $parts = $cur -split ';' | Where-Object {{ $_ -ne '' }} }}; \
                 if (-not ($parts | Where-Object {{ $_.TrimEnd('\\').ToLowerInvariant() -eq $dir.TrimEnd('\\').ToLowerInvariant() }})) {{ \
                   $next = ($parts + $dir) -join ';'; \
                   [Environment]::SetEnvironmentVariable('Path', $next, 'User') \
                 }}"
            );
            let output = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &ps_script])
                .output()
                .map_err(|e| format!("更新用户 PATH 失败：{e}"))?;
            if !output.status.success() {
                let err = String::from_utf8_lossy(&output.stderr);
                return Err(format!("更新用户 PATH 失败：{err}"));
            }
        }

        build_status(&app)
    }
}

#[tauri::command]
pub fn agent_install_mcp(app: AppHandle, client: String) -> Result<AgentMcpInstallResult, String> {
    #[cfg(not(desktop))]
    {
        let _ = (app, client);
        return Err("CLI / MCP 接入仅支持桌面端（macOS / Windows）".into());
    }

    #[cfg(desktop)]
    {
        let status = build_status(&app)?;
        if !status.binary_found {
            return Err("未找到内置命令行程序 floating-todo-cli，请先安装或构建".into());
        }
        let path = client_config_path(&client)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录：{e}"))?;
        }
        let mut root: Value = if path.exists() {
            let content =
                std::fs::read_to_string(&path).map_err(|e| format!("无法读取配置文件：{e}"))?;
            if content.trim().is_empty() {
                Value::Object(Map::new())
            } else {
                serde_json::from_str(&content)
                    .map_err(|e| format!("现有配置文件 JSON 无效：{e}"))?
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
        servers_obj.insert(
            "floating-todo".to_string(),
            json!({
                "command": status.command,
                "args": ["mcp"]
            }),
        );
        let formatted = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
        std::fs::write(&path, format!("{formatted}\n"))
            .map_err(|e| format!("无法写入配置文件：{e}"))?;

        Ok(AgentMcpInstallResult {
            client,
            config_path: path.display().to_string(),
            command: status.command,
        })
    }
}
