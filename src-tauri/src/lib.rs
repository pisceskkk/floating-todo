//! Floating Todo Tauri v2 backend entrypoint and cross-platform command bindings.

#[cfg(target_os = "windows")]
mod agent;
#[cfg(target_os = "android")]
mod android_bridge;
mod credential_store;
mod deep_links;
#[cfg(desktop)]
mod desktop;
#[cfg(target_os = "ios")]
mod ios_bridge;
mod lan;
#[cfg(target_os = "macos")]
mod macos_surface;
mod storage;
mod updates;
#[cfg(any(target_os = "android", test))]
mod widget;
#[cfg(target_os = "windows")]
mod windows_desktop;

use tauri::AppHandle;
#[cfg(any(mobile, target_os = "windows"))]
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};

const MAX_IMPORT_BYTES: u64 = 32 * 1024 * 1024;

/// 导出数据到用户选择的文件（移动端写入应用缓存目录并拉起原生分享面板），返回导出的文件路径。
#[tauri::command]
async fn export_data(app: AppHandle, json: String) -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .add_filter("JSON", &["json"])
            .set_file_name("floating-todo-backup.json")
            .save_file(move |file| {
                let _ = tx.send(file);
            });
        match rx.await.map_err(|e| e.to_string())? {
            Some(p) => {
                let path = p.into_path().map_err(|e| e.to_string())?;
                let display = path.to_string_lossy().into_owned();
                tokio::task::spawn_blocking(move || std::fs::write(&path, json))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                Ok(Some(display))
            }
            None => Ok(None),
        }
    }
    #[cfg(mobile)]
    {
        let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
        let path = tokio::task::spawn_blocking(move || -> Result<std::path::PathBuf, String> {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let path = dir.join("floating-todo-backup.json");
            std::fs::write(&path, json).map_err(|e| e.to_string())?;
            Ok(path)
        })
        .await
        .map_err(|e| e.to_string())??;

        let display = path.to_string_lossy().into_owned();
        #[cfg(target_os = "ios")]
        {
            let _ = ios_bridge::share_file(&path);
        }
        #[cfg(target_os = "android")]
        {
            let share_path = display.clone();
            let _ = tokio::task::spawn_blocking(move || {
                android_bridge::share_backup_file(&share_path)
            })
            .await;
        }
        Ok(Some(display))
    }
}

fn read_file_bounded(path: &std::path::Path) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_IMPORT_BYTES {
        return Err("备份文件过大（超过 32 MB 上限）".into());
    }
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

/// 从用户选择的文件导入数据，返回文件内容（带 32 MB 大小上限，Android 支持 SAF `content://` URI）。
#[tauri::command]
async fn import_data(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter("JSON", &["json"])
        .pick_file(move |file| {
            let _ = tx.send(file);
        });
    let Some(picked) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };

    #[cfg(target_os = "android")]
    if let FilePath::Url(url) = &picked {
        if url.scheme() == "content" {
            let uri = url.to_string();
            let content =
                tokio::task::spawn_blocking(move || android_bridge::read_content_uri(&uri))
                    .await
                    .map_err(|e| e.to_string())??;
            if let Some(ref text) = content {
                if text.len() as u64 > MAX_IMPORT_BYTES {
                    return Err("备份文件过大（超过 32 MB 上限）".into());
                }
            }
            return Ok(content);
        }
    }

    let path = match picked {
        FilePath::Path(p) => p,
        FilePath::Url(url) => url
            .to_file_path()
            .map_err(|_| "无法访问所选文件路径".to_string())?,
    };
    let content = tokio::task::spawn_blocking(move || read_file_bounded(&path))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Some(content))
}

/// 将窗口放入 Windows 桌面层，使其在 Win+D 显示桌面后仍然可见。
#[tauri::command]
async fn set_desktop_mode(app: AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| "main window not found".to_string())?;
        windows_desktop::set_desktop_mode_window(&window, enabled).await
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, enabled);
        Ok(())
    }
}

#[tauri::command]
async fn set_window_screen_position(
    window: tauri::WebviewWindow,
    x: i32,
    y: i32,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        windows_desktop::set_screen_position_window(&window, x, y).await
    }
    #[cfg(all(desktop, not(target_os = "windows")))]
    {
        window
            .set_position(tauri::PhysicalPosition::new(x, y))
            .map_err(|error| error.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = (window, x, y);
        Ok(())
    }
}

/// 跨平台同步原生窗口材质与明暗主题：
/// - macOS：在 macOS 26/27+ 启用原生液态玻璃（NSGlassEffectView）与精准内边距裁剪；旧版 macOS 自动降级为平面阴影
/// - Windows / Linux：同步原生窗口主题（light / dark / system）并使用平面阴影（不启用系统毛玻璃）
/// - iOS / Android：同步原生窗口底色与系统状态栏/导航栏图标明暗
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn set_window_surface(
    window: tauri::WebviewWindow,
    liquid_glass: Option<bool>,
    surface: Option<String>,
    theme: String,
    radius: Option<f64>,
    inset: Option<f64>,
    opacity: Option<f64>,
    custom_bg: Option<String>,
) -> Result<String, String> {
    let enable_liquid_glass =
        liquid_glass.unwrap_or_else(|| surface.as_deref() == Some("liquid"));

    #[cfg(target_os = "macos")]
    {
        let _ = custom_bg;
        macos_surface::apply_surface(
            &window,
            enable_liquid_glass,
            &theme,
            radius.unwrap_or(24.0),
            inset.unwrap_or(12.0),
            opacity.unwrap_or(0.70),
        )
        .await
    }

    #[cfg(all(desktop, not(target_os = "macos")))]
    {
        let _ = (enable_liquid_glass, radius, inset, opacity, custom_bg);
        let _ = window.set_theme(desktop::parse_theme(&theme));
        Ok("flat".to_string())
    }

    #[cfg(target_os = "ios")]
    {
        let _ = (window, enable_liquid_glass, radius, inset, opacity);
        ios_bridge::set_theme(&theme, custom_bg.as_deref());
        Ok("flat".to_string())
    }

    #[cfg(target_os = "android")]
    {
        let _ = (window, enable_liquid_glass, radius, inset, opacity);
        let bg = custom_bg.clone();
        let _ = tokio::task::spawn_blocking(move || {
            android_bridge::apply_theme(&theme, bg.as_deref());
        })
        .await;
        Ok("flat".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .manage(lan::LanState::default())
        .manage(updates::UpdateState::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init());

    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_global_shortcut::Builder::new().build())
            .plugin(tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                Some(vec![]),
            ));
    }

    builder
        .invoke_handler(tauri::generate_handler![
            lan::lan_device_name,
            lan::lan_start,
            lan::lan_stop,
            lan::lan_status,
            lan::lan_codes,
            lan::lan_rotate,
            lan::lan_revoke,
            lan::lan_discover,
            lan::lan_pair,
            lan::lan_pull,
            lan::lan_poll,
            #[cfg(target_os = "windows")]
            agent::agent_poll,
            #[cfg(target_os = "windows")]
            agent::agent_reply,
            storage::storage_load,
            storage::storage_save,
            storage::webdav::sync_set_password,
            storage::webdav::dav_request,
            updates::check_for_updates,
            updates::install_update,
            updates::installed_version,
            deep_links::take_pending_deep_links,
            export_data,
            import_data,
            set_desktop_mode,
            set_window_screen_position,
            set_window_surface
        ])
        .setup(|app| {
            deep_links::bind_app_handle(app.handle());

            #[cfg(desktop)]
            desktop::setup(app)?;

            #[cfg(target_os = "windows")]
            agent::start(app.handle());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            {
                #[cfg(not(target_os = "macos"))]
                let _ = app_handle;
                if let tauri::RunEvent::Opened { urls } = event {
                    let raw_urls: Vec<String> = urls.into_iter().map(|u| u.to_string()).collect();
                    if !raw_urls.is_empty() {
                        #[cfg(target_os = "macos")]
                        desktop::show_main_window(app_handle);
                        deep_links::enqueue_deep_links(raw_urls);
                    }
                }
            }
            #[cfg(not(any(target_os = "macos", target_os = "ios")))]
            let _ = (app_handle, event);
        });
}
