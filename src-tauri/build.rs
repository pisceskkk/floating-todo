use std::path::PathBuf;

fn main() {
    // Allow standalone `cargo test` / `cargo check` on macOS/Windows without pre-staging sidecar.
    // Real Tauri builds run `scripts/build-cli-sidecar.mjs` via `beforeBuildCommand` which overwrites this file.
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "macos" || target_os == "windows" {
        if let Ok(target) = std::env::var("TARGET") {
            let ext = if target_os == "windows" { ".exe" } else { "" };
            let bin_dir = PathBuf::from("binaries");
            let sidecar = bin_dir.join(format!("floating-todo-cli-{target}{ext}"));
            if !sidecar.exists() {
                let _ = std::fs::create_dir_all(&bin_dir);
                let _ = std::fs::write(&sidecar, b"");
            }
        }
    }
    tauri_build::build()
}
