mod commands;
pub mod forward;
pub mod jar;
pub mod localfs;
pub mod model;
pub mod motd;
pub mod pty;
pub mod rdp;
pub mod secrets;
pub mod sftp;
pub mod ssh;
pub mod stats;
pub mod sshconfig;
mod state;
mod store;
pub mod vnc;
pub mod x11;

use tauri::Manager;

use state::AppState;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // 窗口默认隐藏，等首屏（内联启动动画）加载完成后再显示，避免 WebView 初始化阶段的白屏。
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                let window = webview.window();
                let _ = window.show();
                let _ = window.set_focus();
            }
        })
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            migrate_legacy_data(&dir);
            std::fs::create_dir_all(&dir)?;
            tighten_credentials_permissions(&dir);
            app.manage(AppState::load(dir));
            // 兜底：页面加载异常时也确保主窗口最终可见。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(8));
                if let Some(window) = handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(false) {
                        let _ = window.show();
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::sessions_all,
            commands::session_save,
            commands::session_delete,
            commands::sessions_reorder,
            commands::sessions_export,
            commands::sessions_import,
            commands::sessions_import_list,
            commands::config_export,
            commands::config_import,
            commands::secret_get,
            commands::secret_save,
            commands::secret_delete,
            commands::client_stats,
            commands::server_stats,
            commands::server_time,
            commands::shell_commands,
            commands::known_hosts_all,
            commands::known_hosts_forget,
            commands::ssh_config_import,
            commands::terminal_open,
            commands::terminal_write,
            commands::terminal_resize,
            commands::terminal_close,
            commands::forward_list,
            commands::forward_start,
            commands::forward_stop,
            commands::vnc_start,
            commands::vnc_stop,
            commands::rdp_start,
            commands::rdp_stop,
            commands::sftp_list,
            commands::sftp_home,
            commands::sftp_download,
            commands::sftp_upload,
            commands::sftp_cancel,
            commands::sftp_mkdir,
            commands::sftp_rename,
            commands::sftp_remove,
            commands::sftp_create_file,
            commands::sftp_read_text,
            commands::sftp_write_text,
            commands::sftp_sha256,
            commands::sftp_stat,
            commands::sftp_accounts,
            commands::sftp_set_perms,
            commands::sftp_set_owner,
            commands::sftp_copy,
            commands::sftp_move,
            commands::sftp_compress,
            commands::sftp_extract,
            commands::local_home,
            commands::local_list,
            commands::local_mkdir,
            commands::local_rename,
            commands::local_remove,
            commands::local_import,
            commands::local_export,
            commands::local_create_file,
            commands::local_open,
            commands::open_url,
            commands::local_reveal,
            commands::local_read_text,
            commands::local_write_text,
            commands::local_sha256,
            commands::local_stat,
            commands::local_accounts,
            commands::local_set_perms,
            commands::local_set_owner,
            commands::local_copy,
            commands::local_move,
            commands::local_compress,
            commands::local_extract,
            jar::jar_open,
            jar::jar_read_entry,
            jar::jar_save_entry,
            jar::jar_export_text,
            jar::jar_decompile_class,
            x11::x11_status,
            x11::x11_start,
            x11::x11_stop,
            x11::x11_install_xquartz,
            x11::x11_test,
        ])
        .build(tauri::generate_context!())
        .expect("AcShell 启动失败")
        .run(|app_handle, event| {
            if matches!(
                event,
                tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
            ) {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.x11.lock().unwrap().stop_silent();
                }
            }
        });
}


/// 旧名称时期的数据目录标识，仅用于首次启动时迁移会话与凭据。
const LEGACY_APP_ID: &str = "cn.moshu.terminal";

/// 改名后数据目录变为 `cn.aclles.acshell`。旧目录存在且新目录尚无会话时，
/// 把会话、已知主机与凭据复制过来，避免升级后丢失已有连接。
fn migrate_legacy_data(dir: &std::path::Path) {
    if dir.join("sessions.json").exists() {
        return;
    }
    let Some(old) = dir.parent().map(|parent| parent.join(LEGACY_APP_ID)) else {
        return;
    };
    if !old.is_dir() {
        return;
    }
    if let Err(e) = std::fs::create_dir_all(dir) {
        eprintln!("[acshell] 创建数据目录失败：{e}");
        return;
    }
    for name in ["sessions.json", "known_hosts.json", "credentials.enc", "credentials.key"] {
        let src = old.join(name);
        let dst = dir.join(name);
        if !src.is_file() {
            continue;
        }
        if dst.exists() {
            if matches!(name, "credentials.enc" | "credentials.key") {
                restrict_credentials_permissions(&dst);
            }
            continue;
        }
        if let Err(e) = std::fs::copy(&src, &dst) {
            eprintln!("[acshell] 迁移旧数据 {name} 失败：{e}");
        } else if matches!(name, "credentials.enc" | "credentials.key") {
            // 凭据文件复制后显式收紧权限，避免继承宽松权限
            restrict_credentials_permissions(&dst);
        }
    }
}

/// 每次启动都收紧数据目录中已有凭据文件的权限，覆盖已经完成过迁移的旧安装。
fn tighten_credentials_permissions(dir: &std::path::Path) {
    for name in ["credentials.enc", "credentials.key"] {
        let path = dir.join(name);
        if path.is_file() {
            restrict_credentials_permissions(&path);
        }
    }
}

fn restrict_credentials_permissions(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) =
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        {
            eprintln!("[acshell] 收紧凭据文件权限失败：{e}");
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_legacy_data_once() {
        let root = std::env::temp_dir().join(format!("acshell-migrate-{}", uuid::Uuid::new_v4()));
        let old = root.join(LEGACY_APP_ID);
        let new = root.join("cn.aclles.acshell");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("sessions.json"), "[]").unwrap();
        std::fs::write(old.join("credentials.enc"), "secret").unwrap();

        migrate_legacy_data(&new);
        assert_eq!(std::fs::read_to_string(new.join("sessions.json")).unwrap(), "[]");
        assert_eq!(std::fs::read_to_string(new.join("credentials.enc")).unwrap(), "secret");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(new.join("credentials.enc"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // 新目录已有数据后不再覆盖
        std::fs::write(old.join("sessions.json"), "[1]").unwrap();
        migrate_legacy_data(&new);
        assert_eq!(std::fs::read_to_string(new.join("sessions.json")).unwrap(), "[]");
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn tightens_existing_credentials_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("acshell-perms-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        // 模拟旧版本已经迁移过的数据目录：sessions 已存在，凭据权限仍较宽松
        std::fs::write(dir.join("sessions.json"), "[]").unwrap();
        for name in ["credentials.enc", "credentials.key"] {
            let path = dir.join(name);
            std::fs::write(&path, "secret").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        }

        migrate_legacy_data(&dir);
        tighten_credentials_permissions(&dir);

        for name in ["credentials.enc", "credentials.key"] {
            let mode = std::fs::metadata(dir.join(name))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
