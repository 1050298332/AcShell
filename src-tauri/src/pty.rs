use std::io::{Read, Write};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Instant;

use anyhow::Result;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use tauri::{AppHandle, Emitter};

use crate::model::ExitPayload;
use crate::ssh::{emit_term_data, OUTPUT_BATCH_MAX, OUTPUT_BATCH_WINDOW};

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
    // 有界队列避免大量输出时内存无限增长，同时让 PTY 读取端在积压时自然降速
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(64);
    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    std::thread::spawn(move || {
        if let Some(display) = preamble {
            let total = display.frames.len();
            for (index, frame) in display.frames.into_iter().enumerate() {
                if frame.is_empty() {
                    continue;
                }
                emit_term_data(&app, &term_id, frame.as_bytes());
                if index + 1 < total && display.frame_delay_ms > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(display.frame_delay_ms));
                }
            }
        }
        let mut pending: Vec<u8> = Vec::new();
        let mut last_emit = Instant::now() - OUTPUT_BATCH_WINDOW;
        loop {
            let chunk = match rx.recv() {
                Ok(c) => c,
                Err(_) => break,
            };
            if last_emit.elapsed() >= OUTPUT_BATCH_WINDOW {
                emit_term_data(&app, &term_id, &chunk);
                last_emit = Instant::now();
                continue;
            }
            pending.extend_from_slice(&chunk);
            let deadline = last_emit + OUTPUT_BATCH_WINDOW;
            loop {
                if pending.len() >= OUTPUT_BATCH_MAX {
                    break;
                }
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                match rx.recv_timeout(deadline - now) {
                    Ok(c) => pending.extend_from_slice(&c),
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        emit_term_data(&app, &term_id, &pending);
                        return;
                    }
                }
            }
            emit_term_data(&app, &term_id, &pending);
            pending.clear();
            last_emit = Instant::now();
        }
        if !pending.is_empty() {
            emit_term_data(&app, &term_id, &pending);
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
