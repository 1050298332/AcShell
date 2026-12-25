//! 终端创建时的 MOTD（每日消息）与系统状态摘要。
//! 横幅使用固定的 AcShell 全角艺术字；本机使用 sysinfo 采样，
//! SSH 会话通过一次只读 exec 收集远端基础状态。

use std::time::Duration;

use chrono::Local;
use sysinfo::{Disks, System};

use crate::model::Session;
use crate::ssh::ClientHandle;
use crate::stats::{collect_disks, DiskStats};

const TINY_BANNER: [&str; 2] = ["AcShell", ">_ ready"];

const BANNER_LINES: [&str; 4] = [
    "＿＿＿　　　　　　＿＿＿＿＿＿　　　　　　　＿＿＿＿",
    "　　／　＿　｜＿＿＿＿／　＿＿／　／　　＿＿＿　／　／　／",
    "　／　＿＿　／　＿＿／＼　＼／　＿　＼／　－＿）　／　／",
    "／＿／　｜＿＼＿＿／＿＿＿／＿／／＿／＼＿＿／＿／＿／",
];

/// 与全角艺术字同构的半角字符画：用于宽度不足以容纳全角横幅的终端，
/// 保证默认窄终端布局下仍能看到 AcShell 字符画。
const NARROW_BANNER_LINES: [&str; 4] = [
    "___      ______       ____",
    "  / _ |____/ __/ /  ___ / / /",
    " / __ / __/\\ \\/ _ \\/ -_) / /",
    "/_/ |_\\__/___/_//_/\\__/_/_/",
];
const NARROW_BANNER_WIDTH: usize = 29;

const ANIMATION_STEPS: usize = 9;
const ANIMATION_DELAY_MS: u64 = 80;

/// 不同终端宽度下的启动头部布局。
///
/// - `Full`：全角 AcShell 艺术字（>= 60 列）
/// - `Compact`：半角同构 AcShell 字符画（>= 30 列，覆盖默认窄终端）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MotdLayout {
    Full,
    Compact,
}

impl MotdLayout {
    fn for_cols(cols: u16) -> Option<Self> {
        if cols >= 60 {
            Some(Self::Full)
        } else if cols >= 30 {
            Some(Self::Compact)
        } else {
            None
        }
    }

    fn is_compact(self) -> bool {
        matches!(self, Self::Compact)
    }
}

/// 终端创建时先播放的启动输出：逐帧刷新动态 AcShell 字符画，最后一帧附上系统状态摘要。
#[derive(Clone, Debug)]
pub struct MotdDisplay {
    pub frames: Vec<String>,
    pub frame_delay_ms: u64,
}

impl MotdDisplay {
    pub fn from_summary(summary: &MotdSummary, cols: u16, color: bool) -> Self {
        if let Some(animated) = animated_motd(summary, cols, color) {
            animated
        } else {
            Self {
                frames: vec![terminal_text(&render_motd(summary, cols, color))],
                frame_delay_ms: 0,
            }
        }
    }
}

/// 固定横幅的纯文本行。
pub fn banner_lines() -> &'static [&'static str] {
    &BANNER_LINES
}

fn ansi_for(row: usize) -> &'static str {
    match row {
        0 | 1 => "1;96",
        2 => "1;36",
        _ => "36",
    }
}

fn colored_banner(color: bool) -> Vec<String> {
    BANNER_LINES
        .iter()
        .enumerate()
        .map(|(i, line)| {
            if color {
                format!("  \x1b[{}m{}\x1b[0m", ansi_for(i), line.trim_end())
            } else {
                format!("  {}", line.trim_end())
            }
        })
        .collect()
}

fn banner_width() -> usize {
    BANNER_LINES
        .iter()
        .map(|l| visible_width(l))
        .max()
        .unwrap_or(0)
}

fn logo_lines(compact: bool) -> &'static [&'static str] {
    if compact {
        &NARROW_BANNER_LINES
    } else {
        &BANNER_LINES
    }
}

fn logo_width(compact: bool) -> usize {
    if compact {
        NARROW_BANNER_WIDTH
    } else {
        banner_width()
    }
}

fn pad_spaces(s: &mut String, current_width: usize, target: usize) {
    if target > current_width {
        s.push_str(&" ".repeat(target - current_width));
    }
}

fn animated_logo_line(line: &str, row: usize, step: usize, target_width: usize) -> String {
    let cycle = 18usize;
    let wave = (step * 2) % cycle;
    let mut out = String::new();
    for (idx, ch) in line.chars().enumerate() {
        let pos = (idx + row * 4) % cycle;
        let color = if pos == wave || pos == (wave + 1) % cycle {
            "1;97"
        } else if pos == (wave + 2) % cycle || pos == (wave + cycle - 1) % cycle {
            "1;96"
        } else {
            ansi_for(row)
        };
        out.push_str("\x1b[");
        out.push_str(color);
        out.push('m');
        out.push(ch);
    }
    out.push_str("\x1b[0m");
    pad_spaces(&mut out, visible_width(line), target_width);
    out
}

fn static_logo_line(line: &str, row: usize, color: bool, target_width: usize) -> String {
    let line = line.trim_end();
    let mut out = if color {
        format!("\x1b[{}m{}\x1b[0m", ansi_for(row), line)
    } else {
        line.to_string()
    };
    pad_spaces(&mut out, visible_width(line), target_width);
    out
}

fn logo_line(compact: bool, row: usize, step: Option<usize>, color: bool) -> String {
    let line = logo_lines(compact)[row].trim_end();
    let width = logo_width(compact);
    match step {
        Some(s) if color => animated_logo_line(line, row, s, width),
        _ => static_logo_line(line, row, color, width),
    }
}

fn trim_end_spaces(line: &mut String) {
    while line.ends_with(' ') {
        line.pop();
    }
}

/// 构建 4 行 AcShell 字符画头部；`step` 为 `Some` 时播放扫光动画，`None` 时为静态收尾。
fn header_rows(compact: bool, step: Option<usize>) -> Vec<String> {
    let indent = if compact { " " } else { "  " };
    let mut rows = Vec::with_capacity(4);
    for row in 0..4 {
        let mut line = format!("{indent}{}", logo_line(compact, row, step, true));
        trim_end_spaces(&mut line);
        rows.push(line);
    }
    rows
}

fn frame_payload(rows: &[String], first: bool, tail: Option<&str>) -> String {
    let mut out = String::new();
    if rows.is_empty() {
        return out;
    }
    if first {
        out.push_str("\x1b[?25l\n");
        out.push_str(&rows.join("\n"));
    } else {
        out.push_str(&format!("\r\x1b[{}A", rows.len() - 1));
        for (i, row) in rows.iter().enumerate() {
            out.push_str("\x1b[2K");
            out.push_str(row);
            if i + 1 < rows.len() {
                out.push('\n');
            }
        }
    }
    if let Some(tail) = tail {
        out.push_str("\n\n");
        out.push_str(tail);
        out.push_str("\x1b[?25h");
    }
    out
}

fn animated_motd(summary: &MotdSummary, cols: u16, color: bool) -> Option<MotdDisplay> {
    if !color {
        return None;
    }
    let layout = MotdLayout::for_cols(cols)?;
    let compact = layout.is_compact();
    let width = banner_width();
    let tail_raw = summary_lines(summary, cols, width, color).join("\n");
    let mut frames = Vec::with_capacity(ANIMATION_STEPS + 1);
    for step in 0..ANIMATION_STEPS {
        let rows = header_rows(compact, Some(step));
        let raw = frame_payload(&rows, step == 0, None);
        frames.push(terminal_text(&raw));
    }
    let rows = header_rows(compact, None);
    let raw = frame_payload(&rows, false, Some(&tail_raw));
    frames.push(terminal_text(&raw));
    Some(MotdDisplay {
        frames,
        frame_delay_ms: ANIMATION_DELAY_MS,
    })
}

/// 终端创建时展示的基础信息。字段为空时该行自动省略。
#[derive(Clone, Debug, Default)]
pub struct MotdSummary {
    pub context: String,
    pub host: String,
    pub user: String,
    pub os: String,
    pub kernel: String,
    pub time: String,
    pub uptime: String,
    pub cpu: String,
    pub memory: String,
    pub disk: String,
}

fn format_mb(mb: u64) -> String {
    if mb >= 1024 {
        format!("{:.1} GB", mb as f64 / 1024.0)
    } else {
        format!("{mb} MB")
    }
}

fn format_uptime(total_secs: u64) -> String {
    let days = total_secs / 86_400;
    let hours = (total_secs % 86_400) / 3_600;
    let mins = (total_secs % 3_600) / 60;
    let secs = total_secs % 60;
    if days > 0 {
        format!("{days} 天 {hours:02}:{mins:02}:{secs:02}")
    } else {
        format!("{hours:02}:{mins:02}:{secs:02}")
    }
}

fn mem_percent(used_mb: u64, total_mb: u64) -> u64 {
    if total_mb == 0 {
        0
    } else {
        ((used_mb as f64 / total_mb as f64) * 100.0).round() as u64
    }
}

fn format_disk(disk: &DiskStats) -> String {
    let pct = mem_percent(disk.used_mb, disk.total_mb);
    format!(
        "{} · {} / {} ({}%)",
        disk.mount,
        format_mb(disk.used_mb),
        format_mb(disk.total_mb),
        pct
    )
}

fn greeting() -> &'static str {
    let hour = Local::now().format("%H").to_string().parse::<u32>().unwrap_or(0);
    match hour {
        5..=10 => "早上好",
        11..=12 => "中午好",
        13..=17 => "下午好",
        _ => "晚上好",
    }
}

/// 采集本机系统摘要，用于本机终端创建时的 MOTD。
pub fn local_summary(session: &Session, shell: &str) -> MotdSummary {
    let host = System::host_name().unwrap_or_else(|| "localhost".into());
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "user".into());
    let os_name = System::long_os_version().unwrap_or_else(|| {
        let name = System::name().unwrap_or_else(|| "未知系统".into());
        let ver = System::os_version().unwrap_or_default();
        if ver.is_empty() {
            name
        } else {
            format!("{name} {ver}")
        }
    });
    let os = format!("{os_name} ({})", std::env::consts::ARCH);
    let kernel = System::kernel_version().unwrap_or_else(|| "未知".into());
    let time = Local::now().format("%Y-%m-%d %H:%M:%S %:z").to_string();
    let uptime = format_uptime(System::uptime());

    let mut system = System::new();
    system.refresh_cpu_all();
    system.refresh_memory();
    let cpus = system.cpus();
    let cores = cpus.len();
    let model = cpus
        .first()
        .map(|c| c.brand().trim().to_string())
        .filter(|s| !s.is_empty());
    let load = System::load_average();
    let mut cpu_parts: Vec<String> = Vec::new();
    if let Some(model) = model {
        cpu_parts.push(model);
    }
    if cores > 0 {
        cpu_parts.push(format!("{cores} 核"));
    }
    if load.one > 0.0 || load.five > 0.0 || load.fifteen > 0.0 {
        cpu_parts.push(format!(
            "负载 {:.2} / {:.2} / {:.2}",
            load.one, load.five, load.fifteen
        ));
    }
    let cpu = cpu_parts.join(" · ");

    let total_mb = system.total_memory() / (1024 * 1024);
    let used_mb = system.used_memory() / (1024 * 1024);
    let memory = if total_mb > 0 {
        format!(
            "{} / {} ({}%)",
            format_mb(used_mb),
            format_mb(total_mb),
            mem_percent(used_mb, total_mb)
        )
    } else {
        String::new()
    };

    let disks = Disks::new_with_refreshed_list();
    let disk = collect_disks(&disks)
        .first()
        .map(format_disk)
        .unwrap_or_default();

    let shell_name = std::path::Path::new(shell)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| shell.to_string());
    let session_name = if session.name.trim().is_empty() {
        "本机终端".to_string()
    } else {
        session.name.trim().to_string()
    };

    MotdSummary {
        context: format!("{session_name} · {shell_name}"),
        host,
        user,
        os,
        kernel,
        time,
        uptime,
        cpu,
        memory,
        disk,
    }
}

/// 一次 SSH exec 取回远端 MOTD 所需的基础信息；只读命令，失败时前端仍展示基础横幅。
const REMOTE_MOTD_CMD: &str = r#"LC_ALL=C sh -c '
echo @@HOST; hostname 2>/dev/null || uname -n
echo @@OS; os=""; if [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null; os="${PRETTY_NAME:-${NAME:-}}"; fi; [ -n "$os" ] || os=$(uname -s); printf "%s" "$os"
echo @@KERNEL; uname -r 2>/dev/null
echo @@ARCH; uname -m 2>/dev/null
echo @@USER; id -un 2>/dev/null
echo @@TIME; date "+%Y-%m-%d %H:%M:%S %z" 2>/dev/null
echo @@UPTIME; cat /proc/uptime 2>/dev/null
echo @@LOAD; cat /proc/loadavg 2>/dev/null
echo @@CPU; grep -m1 "model name" /proc/cpuinfo 2>/dev/null | cut -d: -f2-; nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null
echo @@MEM; cat /proc/meminfo 2>/dev/null
echo @@DISK; df -Pk / 2>/dev/null | tail -n1
' 2>/dev/null"#;

fn split_sections(output: &str) -> std::collections::HashMap<String, Vec<String>> {
    let mut map: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    let mut current: Option<String> = None;
    for raw in output.lines() {
        let line = raw.trim();
        if let Some(key) = line.strip_prefix("@@") {
            let key = key.trim().to_string();
            map.entry(key.clone()).or_default();
            current = Some(key);
        } else if let Some(key) = &current {
            if !line.is_empty() {
                map.entry(key.clone()).or_default().push(line.to_string());
            }
        }
    }
    map
}

fn parse_meminfo(lines: &[String]) -> Option<(u64, u64)> {
    let mut total_kb = None;
    let mut avail_kb = None;
    let mut free_kb = None;
    let mut buffers_kb = 0u64;
    let mut cached_kb = 0u64;
    for line in lines {
        let mut parts = line.split_whitespace();
        let key = parts.next().unwrap_or("");
        let Some(kb) = parts.next().and_then(|v| v.parse::<u64>().ok()) else {
            continue;
        };
        match key {
            "MemTotal:" => total_kb = Some(kb),
            "MemAvailable:" => avail_kb = Some(kb),
            "MemFree:" => free_kb = Some(kb),
            "Buffers:" => buffers_kb = kb,
            "Cached:" => cached_kb = kb,
            _ => {}
        }
    }
    let total_kb = total_kb?;
    let available_kb = avail_kb.or_else(|| {
        free_kb.map(|free| free.saturating_add(buffers_kb).saturating_add(cached_kb))
    })?;
    let total_mb = total_kb / 1024;
    let avail_mb = available_kb.min(total_kb) / 1024;
    let used_mb = total_mb.saturating_sub(avail_mb);
    Some((used_mb, total_mb))
}

fn parse_remote_disk(line: Option<&String>) -> String {
    let Some(line) = line else {
        return String::new();
    };
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 6 {
        return String::new();
    }
    let total_kb: u64 = parts[1].parse().unwrap_or(0);
    let used_kb: u64 = parts[2].parse().unwrap_or(0);
    if total_kb == 0 {
        return String::new();
    }
    let mount = parts[5..].join(" ");
    format!(
        "{} · {} / {} ({}%)",
        mount,
        format_mb(used_kb / 1024),
        format_mb(total_kb / 1024),
        mem_percent(used_kb / 1024, total_kb / 1024)
    )
}

/// 解析远端 MOTD 采集命令输出。独立成函数便于单元测试。
pub fn parse_remote_summary(output: &str, session: &Session) -> MotdSummary {
    let sections = split_sections(output);
    let first = |key: &str| -> Option<String> {
        sections
            .get(key)
            .and_then(|v| v.first())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let host = first("HOST").unwrap_or_else(|| {
        if session.host.trim().is_empty() {
            "remote".into()
        } else {
            session.host.trim().to_string()
        }
    });
    let user = first("USER").unwrap_or_else(|| {
        if session.user.trim().is_empty() {
            "user".into()
        } else {
            session.user.trim().to_string()
        }
    });
    let os_name = first("OS").unwrap_or_else(|| "Unix / Linux".into());
    let arch = first("ARCH").unwrap_or_default();
    let os = if arch.is_empty() {
        os_name
    } else {
        format!("{os_name} ({arch})")
    };
    let kernel = first("KERNEL").unwrap_or_default();
    let time = first("TIME").unwrap_or_else(|| {
        Local::now()
            .format("%Y-%m-%d %H:%M:%S %:z")
            .to_string()
    });

    let uptime = sections
        .get("UPTIME")
        .and_then(|v| v.first())
        .and_then(|line| line.split_whitespace().next())
        .and_then(|secs| secs.parse::<f64>().ok())
        .map(|secs| format_uptime(secs.max(0.0) as u64))
        .unwrap_or_default();

    let cpu_lines = sections.get("CPU").cloned().unwrap_or_default();
    let mut cpu_model = String::new();
    let mut cores = 0u64;
    for line in &cpu_lines {
        if let Ok(n) = line.trim().parse::<u64>() {
            if cores == 0 {
                cores = n;
            }
        } else if cpu_model.is_empty() {
            cpu_model = line.trim().to_string();
        }
    }
    let load = sections
        .get("LOAD")
        .and_then(|v| v.first())
        .map(|line| {
            line.split_whitespace()
                .take(3)
                .collect::<Vec<_>>()
                .join(" / ")
        })
        .unwrap_or_default();
    let mut cpu_parts: Vec<String> = Vec::new();
    if !cpu_model.is_empty() {
        cpu_parts.push(cpu_model);
    }
    if cores > 0 {
        cpu_parts.push(format!("{cores} 核"));
    }
    if !load.is_empty() {
        cpu_parts.push(format!("负载 {load}"));
    }
    let cpu = cpu_parts.join(" · ");

    let mem_lines = sections.get("MEM").cloned().unwrap_or_default();
    let memory = parse_meminfo(&mem_lines)
        .map(|(used, total)| {
            format!(
                "{} / {} ({}%)",
                format_mb(used),
                format_mb(total),
                mem_percent(used, total)
            )
        })
        .unwrap_or_default();

    let disk = parse_remote_disk(sections.get("DISK").and_then(|v| v.first()));

    let context = format!("SSH 远程主机 · {user}@{host}");
    MotdSummary {
        context,
        host,
        user,
        os,
        kernel,
        time,
        uptime,
        cpu,
        memory,
        disk,
    }
}

/// 通过 SSH exec 收集远端摘要；超时或命令失败时退回会话基础信息。
pub async fn remote_summary(handle: &ClientHandle, session: &Session) -> MotdSummary {
    match tokio::time::timeout(
        Duration::from_millis(1800),
        crate::ssh::exec(handle, REMOTE_MOTD_CMD),
    )
    .await
    {
        Ok(Ok(out)) if out.code == 0 => parse_remote_summary(&out.stdout, session),
        _ => parse_remote_summary("", session),
    }
}

fn visible_width(s: &str) -> usize {
    s.chars()
        .map(|c| {
            if c.is_ascii() {
                1
            } else if matches!(c, '·' | '─' | '╭' | '╮' | '╰' | '╯' | '│' | '█' | '╔' | '╗' | '╚' | '╝' | '═' | '║' | '░' | '▀' | '▄') {
                1
            } else {
                2
            }
        })
        .sum()
}

fn summary_row(label: &str, value: &str, color: bool) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let width = visible_width(label);
    let pad = 8usize.saturating_sub(width);
    let label_text = if color {
        format!("\x1b[36m{label}\x1b[0m")
    } else {
        label.to_string()
    };
    Some(format!(
        "  {label_text}{}{value}",
        " ".repeat(pad.max(1))
    ))
}

/// 生成状态摘要主体（不含横幅）。返回使用 `\n` 换行。
fn summary_lines(
    summary: &MotdSummary,
    cols: u16,
    banner_width: usize,
    color: bool,
) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    let greeting = greeting();
    let compact_header = cols > 0 && (cols as usize) < 60;
    if color {
        let head = format!("  \x1b[1;36m[MOTD]\x1b[0m \x1b[1m{greeting}，欢迎使用 AcShell\x1b[0m");
        if compact_header {
            lines.push(head);
        } else {
            lines.push(format!(
                "{head}  \x1b[90m· 每日消息与系统状态摘要\x1b[0m"
            ));
        }
    } else if compact_header {
        lines.push(format!("  [MOTD] {greeting}，欢迎使用 AcShell"));
    } else {
        lines.push(format!(
            "  [MOTD] {greeting}，欢迎使用 AcShell · 每日消息与系统状态摘要"
        ));
    }
    if !summary.context.trim().is_empty() {
        let context_line = if color {
            format!("  \x1b[90m{}\x1b[0m", summary.context)
        } else {
            format!("  {}", summary.context)
        };
        if cols >= 20 && visible_width_plain(&context_line) > cols as usize {
            lines.push(truncate_to_cols(&context_line, cols as usize));
        } else {
            lines.push(context_line);
        }
    }

    let sep_len = cols
        .checked_sub(4)
        .map(|n| n as usize)
        .unwrap_or(banner_width + 6)
        .min(banner_width + 6)
        .max(24);
    let sep = if color {
        format!("  \x1b[36m{}\x1b[0m", "─".repeat(sep_len))
    } else {
        format!("  {}", "─".repeat(sep_len))
    };
    lines.push(sep.clone());

    let rows = [
        ("主机", &summary.host),
        ("用户", &summary.user),
        ("系统", &summary.os),
        ("内核", &summary.kernel),
        ("时间", &summary.time),
        ("运行", &summary.uptime),
        ("CPU", &summary.cpu),
        ("内存", &summary.memory),
        ("磁盘", &summary.disk),
    ];
    for (label, value) in rows {
        if let Some(row) = summary_row(label, value, color) {
            // 超窄终端下按可见宽度截断，避免状态摘要换行破坏排版
            if cols >= 20 && visible_width_plain(&row) > cols as usize {
                lines.push(truncate_to_cols(&row, cols as usize));
            } else {
                lines.push(row);
            }
        }
    }
    lines.push(sep);
    let tip = if cols > 0 && (cols as usize) < 48 {
        "设置 → 终端 可关闭启动 MOTD"
    } else {
        "在「设置 → 终端」中可关闭终端启动 MOTD 输出"
    };
    if color {
        lines.push(format!("  \x1b[90m{tip}\x1b[0m"));
    } else {
        lines.push(format!("  {tip}"));
    }
    lines.push(String::new());
    lines
}

/// 生成完整 MOTD + 系统状态摘要（静态版）。返回使用 `\n` 换行，送入终端前请转换为 `\r\n`。
pub fn render_motd(summary: &MotdSummary, cols: u16, color: bool) -> String {
    let width = banner_width();
    let mut lines: Vec<String> = Vec::new();
    lines.push(String::new());
    if cols > 0 && (cols as usize) < 60 {
        if cols >= 30 {
            // 宽终端放得下全角艺术字；窄终端退回同构半角字符画，而不是普通文本框
            for (i, line) in NARROW_BANNER_LINES.iter().enumerate() {
                if color {
                    lines.push(format!(" \x1b[{}m{}\x1b[0m", ansi_for(i), line.trim_end()));
                } else {
                    lines.push(format!(" {}", line.trim_end()));
                }
            }
        } else {
            for (i, line) in TINY_BANNER.iter().enumerate() {
                if color {
                    lines.push(format!("  \x1b[{}m{line}\x1b[0m", ansi_for(i)));
                } else {
                    lines.push(format!("  {line}"));
                }
            }
        }
    } else {
        lines.extend(colored_banner(color));
    }
    lines.push(String::new());
    lines.extend(summary_lines(summary, cols, width, color));
    lines.join("\n")
}

fn is_wide(c: char) -> bool {
    !c.is_ascii()
        && !matches!(
            c,
            '·' | '─' | '╭' | '╮' | '╰' | '╯' | '│' | '█' | '╔' | '╗' | '╚' | '╝' | '═' | '║' | '░' | '▀' | '▄'
        )
}

fn truncate_to_cols(s: &str, max_cols: usize) -> String {
    let mut out = String::new();
    let mut width = 0usize;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            out.push(c);
            out.push(chars.next().unwrap());
            for n in chars.by_ref() {
                out.push(n);
                if ('@'..='~').contains(&n) {
                    break;
                }
            }
            continue;
        }
        let w = if is_wide(c) { 2 } else { 1 };
        if width + w > max_cols {
            break;
        }
        width += w;
        out.push(c);
    }
    out.push_str("\x1b[0m");
    out
}

fn visible_width_plain(s: &str) -> usize {
    // 去掉 ANSI SGR 后按终端列宽估算
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for n in chars.by_ref() {
                if ('@'..='~').contains(&n) {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out.chars()
        .map(|c| if is_wide(c) { 2 } else { 1 })
        .sum()
}

/// 把 `\n` 换行转换为终端需要的 `\r\n`。
pub fn terminal_text(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\n', "\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_session() -> Session {
        Session {
            id: "s1".into(),
            name: "演示服务器".into(),
            kind: "ssh".into(),
            host: "192.0.2.10".into(),
            port: 22,
            user: "root".into(),
            ..Default::default()
        }
    }

    const SAMPLE: &str = "\
@@HOST
demo-host
@@OS
Ubuntu 24.04.1 LTS
@@KERNEL
6.8.0-45-generic
@@ARCH
x86_64
@@USER
root
@@TIME
2026-12-25 10:20:30 +0800
@@UPTIME
93784.50 12345.00
@@LOAD
0.42 0.35 0.28 1/234 5678
@@CPU
 Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz
8
@@MEM
MemTotal:       16384000 kB
MemFree:         2048000 kB
MemAvailable:    8192000 kB
Buffers:          100000 kB
Cached:          2000000 kB
@@DISK
/dev/sda1        40960000  20480000  20480000      50% /
";

    #[test]
    fn banner_uses_selected_acshell_art() {
        let lines = banner_lines();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0], "＿＿＿　　　　　　＿＿＿＿＿＿　　　　　　　＿＿＿＿");
        assert_eq!(lines[3], "／＿／　｜＿＼＿＿／＿＿＿／＿／／＿／＼＿＿／＿／＿／");
        let width = lines.iter().map(|l| visible_width(l)).max().unwrap_or(0);
        assert!(width >= 40 && width <= 60, "width: {width}");
        let colored = render_motd(&MotdSummary::default(), 100, true);
        assert!(colored.contains("\x1b[1;96m"));
        assert!(colored.contains("＿＿＿"));
    }

    #[test]
    fn parses_remote_summary_sections() {
        let s = parse_remote_summary(SAMPLE, &sample_session());
        assert_eq!(s.host, "demo-host");
        assert_eq!(s.user, "root");
        assert_eq!(s.os, "Ubuntu 24.04.1 LTS (x86_64)");
        assert_eq!(s.kernel, "6.8.0-45-generic");
        assert_eq!(s.time, "2026-12-25 10:20:30 +0800");
        assert_eq!(s.uptime, "1 天 02:03:04");
        assert!(s.cpu.contains("8 核"));
        assert!(s.cpu.contains("负载 0.42 / 0.35 / 0.28"));
        assert_eq!(s.memory, "7.8 GB / 15.6 GB (50%)");
        assert_eq!(s.disk, "/ · 19.5 GB / 39.1 GB (50%)");
        assert!(s.context.contains("root@demo-host"));
    }

    #[test]
    fn falls_back_to_session_when_remote_output_empty() {
        let s = parse_remote_summary("", &sample_session());
        assert_eq!(s.host, "192.0.2.10");
        assert_eq!(s.user, "root");
        assert!(s.context.contains("SSH 远程主机"));
    }

    #[test]
    fn renders_motd_with_banner_summary_and_newlines() {
        let s = parse_remote_summary(SAMPLE, &sample_session());
        let text = render_motd(&s, 100, false);
        assert!(text.contains("AcShell"));
        assert!(text.contains("每日消息与系统状态摘要"));
        assert!(text.contains("Ubuntu 24.04.1 LTS"));
        assert!(text.contains("7.8 GB / 15.6 GB"));
        let terminal = terminal_text(&text);
        assert!(terminal.contains("\r\n"));
        assert!(!terminal.contains("\n\n"));
    }


    fn strip_ansi(frame: &str) -> String {
        let mut out = String::new();
        let mut chars = frame.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\x1b' && chars.peek() == Some(&'[') {
                chars.next();
                for n in chars.by_ref() {
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            } else {
                out.push(c);
            }
        }
        out
    }

    #[test]
    fn animated_motd_sweeps_logo_and_ends_with_summary() {
        let s = parse_remote_summary(SAMPLE, &sample_session());
        let display = MotdDisplay::from_summary(&s, 100, true);
        assert_eq!(display.frame_delay_ms, ANIMATION_DELAY_MS);
        assert_eq!(display.frames.len(), ANIMATION_STEPS + 1);
        assert!(display.frames[0].contains("\x1b[?25l"));
        // 扫光动画会逐帧改变颜色序列
        assert_ne!(display.frames[0], display.frames[1]);
        let final_plain = strip_ansi(display.frames.last().unwrap()).replace('\r', "");
        assert!(display.frames.last().unwrap().contains("\x1b[?25h"));
        assert!(final_plain.contains("每日消息与系统状态摘要"));
        assert!(final_plain.contains("demo-host"));
        assert!(final_plain.contains("＿＿＿"));
        assert!(!final_plain.contains("/_o___*___o_\\"));
        // 终端极窄（连紧凑字符画也放不下）时退回静态输出
        let narrow = MotdDisplay::from_summary(&s, 20, true);
        assert_eq!(narrow.frames.len(), 1);
        assert_eq!(narrow.frame_delay_ms, 0);
    }

    #[test]
    fn layout_falls_back_by_terminal_width() {
        assert_eq!(MotdLayout::for_cols(100), Some(MotdLayout::Full));
        assert_eq!(MotdLayout::for_cols(60), Some(MotdLayout::Full));
        assert_eq!(MotdLayout::for_cols(59), Some(MotdLayout::Compact));
        assert_eq!(MotdLayout::for_cols(49), Some(MotdLayout::Compact));
        assert_eq!(MotdLayout::for_cols(30), Some(MotdLayout::Compact));
        assert_eq!(MotdLayout::for_cols(20), None);
    }

    #[test]
    fn narrow_terminal_still_shows_ascii_art_without_tree() {
        let s = parse_remote_summary(SAMPLE, &sample_session());
        // 49 列：默认窄终端下展示半角同构 AcShell 字符画，带扫光动画且没有生长树
        let display = MotdDisplay::from_summary(&s, 49, true);
        assert_eq!(display.frames.len(), ANIMATION_STEPS + 1);
        assert_eq!(display.frame_delay_ms, ANIMATION_DELAY_MS);
        let final_plain = strip_ansi(display.frames.last().unwrap()).replace('\r', "");
        assert!(final_plain.contains("/ _ |____/ __/ /"));
        assert!(!final_plain.contains("/_o___*___o_\\"));
        assert!(!final_plain.contains("AcShell  ·  >_  ready"));
        assert!(final_plain.contains("demo-host"));
        for step in (0..ANIMATION_STEPS).map(Some).chain(std::iter::once(None)) {
            for row in header_rows(true, step) {
                assert!(
                    visible_width_plain(&row) <= 30,
                    "row too wide: {}",
                    visible_width_plain(&row)
                );
            }
        }
    }

    #[test]
    fn fullwidth_art_is_kept_when_width_allows() {
        let s = parse_remote_summary(SAMPLE, &sample_session());
        // 60 列及以上保留用户选定的全角艺术字
        let display = MotdDisplay::from_summary(&s, 60, true);
        let final_plain = strip_ansi(display.frames.last().unwrap()).replace('\r', "");
        assert!(final_plain.contains("＿＿＿"));
        assert!(!final_plain.contains("/_o___*___o_\\"));
        for step in (0..ANIMATION_STEPS).map(Some).chain(std::iter::once(None)) {
            for row in header_rows(false, step) {
                assert!(
                    visible_width_plain(&row) <= 60,
                    "row too wide: {}",
                    visible_width_plain(&row)
                );
            }
        }
        // 极窄或关闭颜色时退回静态输出
        let tiny = MotdDisplay::from_summary(&s, 20, false);
        assert_eq!(tiny.frames.len(), 1);
        assert_eq!(tiny.frame_delay_ms, 0);
        assert!(tiny.frames[0].contains("AcShell"));
    }
}
