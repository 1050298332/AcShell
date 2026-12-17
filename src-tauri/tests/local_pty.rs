//! 本地 PTY 冒烟测试：验证 forkpty / ConPTY 能起 shell、能收发数据。

use std::io::{Read, Write};
use std::time::{Duration, Instant};

use acshell_lib::pty::open_local;

#[test]
fn local_pty_echoes_command() {
    let pty = open_local(Some(default_shell_for_test()), 100, 30).expect("打开 PTY 失败");

    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut reader = pty.reader;
        let mut buf = [0u8; 4096];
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

    let mut writer = pty.writer;
    // 用 printf 避免不同 shell 的 echo 差异
    writer
        .write_all(b"printf 'ACSHELL_PTY_OK\\n'\n")
        .expect("写入 PTY 失败");
    writer.flush().ok();

    let deadline = Instant::now() + Duration::from_secs(8);
    let mut acc = Vec::new();
    while Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_millis(500)) {
            Ok(chunk) => {
                acc.extend_from_slice(&chunk);
                if String::from_utf8_lossy(&acc).contains("ACSHELL_PTY_OK") {
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        }
    }

    let text = String::from_utf8_lossy(&acc);
    assert!(text.contains("ACSHELL_PTY_OK"), "没有回显预期内容，实际输出：{text:?}");
}

#[cfg(unix)]
fn default_shell_for_test() -> String {
    "/bin/sh".into()
}

#[cfg(windows)]
fn default_shell_for_test() -> String {
    "cmd.exe".into()
}
