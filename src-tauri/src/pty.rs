use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use tauri::{AppHandle, Emitter};

use crate::model::{DataPayload, ExitPayload};
use crate::state::b64;

pub struct LocalPty {
    pub master: Box<dyn MasterPty + Send>,
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
    pub child: Box<dyn Child + Send + Sync>,
}

pub fn default_shell() -> String {
    #[cfg(windows)]
    {
        if let Ok(comspec) = std::env::var("COMSPEC") {
            return comspec;
        }
        "powershell.exe".into()
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())
    }
}

/// 解析实际要启动的 shell：用户指定优先，否则按平台自动探测。
pub fn resolve_shell(shell: Option<String>) -> String {
    shell
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(default_shell)
}

/// 打开本地 PTY。Windows 上是 ConPTY，macOS/Linux 上是 forkpty。
pub fn open_local(shell: Option<String>, cols: u16, rows: u16) -> Result<LocalPty> {
    let system = native_pty_system();
    let pair = system.openpty(PtySize {
        rows: rows.max(2),
        cols: cols.max(2),
        pixel_width: 0,
        pixel_height: 0,
    })?;

    let shell = resolve_shell(shell);

    let mut cmd = CommandBuilder::new(&shell);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    #[cfg(not(windows))]
    {
        if let Ok(home) = std::env::var("HOME") {
            cmd.cwd(home);
        }
        cmd.env("LANG", std::env::var("LANG").unwrap_or_else(|_| "zh_CN.UTF-8".into()));
    }

    let portable_pty::PtyPair { master, slave } = pair;
    let child = slave.spawn_command(cmd)?;
    drop(slave);

    let reader = master.try_clone_reader()?;
    let writer = master.take_writer()?;

    Ok(LocalPty {
        master,
        reader,
        writer,
        child,
    })
}

/// 持续把 PTY 输出推给前端。若提供启动前言（MOTD），先推送前言再读取 shell 输出。
pub fn spawn_reader(
    app: AppHandle,
    term_id: String,
    mut reader: Box<dyn Read + Send>,
    preamble: Option<crate::motd::MotdDisplay>,
) {
    std::thread::spawn(move || {
        if let Some(display) = preamble {
            let total = display.frames.len();
            for (index, frame) in display.frames.into_iter().enumerate() {
                if frame.is_empty() {
                    continue;
                }
                let _ = app.emit(
                    "term://data",
                    DataPayload {
                        term_id: term_id.clone(),
                        data: b64(frame.as_bytes()),
                    },
                );
                if index + 1 < total && display.frame_delay_ms > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(display.frame_delay_ms));
                }
            }
        }
        let mut buf = [0u8; 16384];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let _ = app.emit(
                        "term://data",
                        DataPayload {
                            term_id: term_id.clone(),
                            data: b64(&buf[..n]),
                        },
                    );
                }
                Err(_) => break,
            }
        }
    });
}

/// 回收子进程，退出时通知前端。
pub fn spawn_waiter(app: AppHandle, term_id: String, child: Arc<Mutex<Box<dyn Child + Send + Sync>>>) {
    std::thread::spawn(move || {
        loop {
            let status = {
                let mut guard = match child.lock() {
                    Ok(g) => g,
                    Err(_) => break,
                };
                guard.try_wait()
            };
            match status {
                Ok(Some(status)) => {
                    let _ = app.emit(
                        "term://exit",
                        ExitPayload {
                            term_id,
                            code: Some(status.exit_code() as i32),
                            message: None,
                        },
                    );
                    break;
                }
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(250)),
                Err(_) => break,
            }
        }
    });
}
