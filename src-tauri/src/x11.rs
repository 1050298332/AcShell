//! 内置 / 本机 X 服务器服务管理。
//!
//! Windows 使用随安装包附带的 yserver（TCP 本机端口），macOS 管理本机 XQuartz
//! （Unix socket），Linux 直接使用桌面会话现有的 X11 / XWayland。
//! 每个由 AcShell 启动的实例使用独立显示号、临时 Xauthority 和随机 Cookie，
//! 连接结束或用户手动停止后退出进程并清理临时文件。

use std::collections::HashSet;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
use std::os::unix::fs::{FileTypeExt, MetadataExt};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::state::AppState;

pub const X11_STATUS_EVENT: &str = "x11://status";

/// X11 通道在本机要连接的目标。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum X11Endpoint {
    #[cfg(unix)]
    Unix(String),
    Tcp { host: String, port: u16 },
}

impl X11Endpoint {
    pub fn label(&self) -> String {
        match self {
            #[cfg(unix)]
            X11Endpoint::Unix(path) => format!("unix:{path}"),
            X11Endpoint::Tcp { host, port } => format!("tcp:{host}:{port}"),
        }
    }
}

/// 一次 SSH X11 转发需要交给 ssh 模块的信息。
#[derive(Clone, Debug)]
pub struct X11Session {
    pub display: u32,
    pub screen: u32,
    pub endpoint: X11Endpoint,
    pub cookie: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct X11Status {
    pub platform: String,
    /// 当前平台是否具备可用的 X 服务器（内置组件存在或系统显示可用）
    pub available: bool,
    pub running: bool,
    /// true 表示进程由 AcShell 启动和管理
    pub managed: bool,
    /// 使用随安装包附带的组件（Windows yserver）
    pub bundled: bool,
    pub server_kind: String,
    /// bundled | installed | system | missing
    pub source: String,
    pub display: String,
    pub endpoint: String,
    pub auth_file: Option<String>,
    pub pid: Option<u32>,
    pub can_start: bool,
    pub can_stop: bool,
    /// macOS 缺少 XQuartz 且随包附带官方安装包时，可由 AcShell 一键安装
    pub can_install: bool,
    /// 窗口 / 显示模式（例如多窗口、XQuartz、系统桌面）
    pub mode: String,
    /// 当前 X 服务器启用的配置项
    pub options: Vec<String>,
    /// 是否由 AcShell 启动并在会话结束后自动停止
    pub auto_stop: bool,
    pub detail: String,
    pub hint: String,
}

/// 设置页「测试 X 服务启动」的返回结果：`output` 为可直接复制的完整诊断文本。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct X11TestResult {
    pub ok: bool,
    pub status: X11Status,
    pub output: String,
}

#[derive(Clone, Debug)]
struct ActiveServer {
    kind: String,
    source: String,
    bundled: bool,
    /// true 表示进程由 AcShell 启动；false 表示复用用户已运行的实例
    managed: bool,
    display: u32,
    endpoint: X11Endpoint,
    auth_path: Option<PathBuf>,
    log_path: Option<PathBuf>,
    /// 运行时生成的 lavapipe ICD 清单（绝对 library_path），停止时清理。
    lavapipe_manifest: Option<PathBuf>,
    cookie: String,
    pid: Option<u32>,
    mode: String,
    options: Vec<String>,
    auto_stop: bool,
    detail: String,
}

impl ActiveServer {
    fn cleanup_files(&self) {
        for path in [
            self.auth_path.as_deref(),
            self.log_path.as_deref(),
            self.lavapipe_manifest.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            let _ = fs::remove_file(path);
        }
    }
}

#[derive(Clone, Debug)]
struct ServerPlan {
    kind: String,
    source: String,
    bundled: bool,
    executable: PathBuf,
}

pub struct X11Service {
    data_dir: PathBuf,
    child: Option<Child>,
    active: Option<ActiveServer>,
    users: HashSet<String>,
    last_error: Option<String>,
    /// 最近一次启动尝试的完整诊断信息，供设置页测试按钮复制反馈。
    last_diagnostics: String,
}

impl X11Service {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            child: None,
            active: None,
            users: HashSet::new(),
            last_error: None,
            last_diagnostics: String::new(),
        }
    }

    /// 关闭并清理由 AcShell 启动的 X 服务器；应用退出时调用。
    pub fn stop_silent(&mut self) {
        self.users.clear();
        let active = self.active.take();
        if let Some(mut child) = self.child.take() {
            terminate_child(
                &mut child,
                active.as_ref().map(|a| a.kind.as_str()).unwrap_or(""),
                active.as_ref().and_then(|a| a.auth_path.as_deref()),
            );
        }
        if let Some(active) = active {
            if active.managed {
                active.cleanup_files();
            }
        }
        self.last_error = None;
        self.last_diagnostics.clear();
    }

    /// 确保 X 服务器可用，返回本次 SSH 转发需要的连接信息。
    pub fn ensure_running(&mut self, app: &AppHandle) -> Result<X11Session, String> {
        let status = self.status(app);
        if status.running {
            if let Some(session) = self.current_session() {
                return Ok(session);
            }
        }
        if !status.can_start {
            let mut msg = status.detail.clone();
            if !status.hint.is_empty() {
                if !msg.is_empty() {
                    msg.push('。');
                }
                msg.push_str(&status.hint);
            }
            return Err(msg);
        }
        self.start_server(app, false)?;
        self.current_session()
            .ok_or_else(|| "X 服务器启动后未能获取显示配置".to_string())
    }

    /// 为指定终端获取 X 服务器并登记使用关系；最后一个使用者关闭时自动回收。
    pub fn acquire(
        &mut self,
        app: &AppHandle,
        term_id: &str,
    ) -> Result<(X11Session, X11Status), (String, X11Status)> {
        match self.ensure_running(app) {
            Ok(session) => {
                self.users.insert(term_id.to_string());
                let status = self.status(app);
                Ok((session, status))
            }
            Err(e) => {
                let status = self.status(app);
                Err((e, status))
            }
        }
    }

    /// 释放终端对 X 服务器的使用关系；自动启动的实例在无会话时停止并返回最新状态。
    pub fn release(&mut self, app: &AppHandle, term_id: &str) -> Option<X11Status> {
        self.users.remove(term_id);
        let should_stop = self.users.is_empty()
            && self
                .active
                .as_ref()
                .map(|active| active.managed && active.auto_stop)
                .unwrap_or(false);
        if should_stop {
            let _ = self.stop(app);
            return Some(self.status(app));
        }
        None
    }

    fn current_session(&self) -> Option<X11Session> {
        if let Some(active) = &self.active {
            return Some(X11Session {
                display: active.display,
                screen: 0,
                endpoint: active.endpoint.clone(),
                cookie: active.cookie.clone(),
            });
        }
        if cfg!(target_os = "linux") {
            return system_x11_session();
        }
        None
    }

    pub fn status(&mut self, app: &AppHandle) -> X11Status {
        self.reap_lost(app);
        if let Some(active) = &self.active {
            return X11Status {
                platform: platform_name().to_string(),
                available: true,
                running: true,
                managed: active.managed,
                bundled: active.bundled,
                server_kind: active.kind.clone(),
                source: active.source.clone(),
                display: format!(":{}", active.display),
                endpoint: active.endpoint.label(),
                auth_file: active
                    .auth_path
                    .as_ref()
                    .map(|p| p.display().to_string()),
                pid: active.pid,
                can_start: false,
                can_stop: active.managed,
                can_install: false,
                mode: active.mode.clone(),
                options: active.options.clone(),
                auto_stop: active.auto_stop,
                detail: active.detail.clone(),
                hint: platform_hint(&active.kind),
            };
        }

        if cfg!(target_os = "linux") {
            return linux_status(self.last_error.clone());
        }

        let root = resource_root(app);
        match detect_plan(root) {
            Some(plan) => X11Status {
                platform: platform_name().to_string(),
                available: true,
                running: false,
                managed: false,
                bundled: plan.bundled,
                server_kind: plan.kind.clone(),
                source: plan.source.clone(),
                display: String::new(),
                endpoint: String::new(),
                auth_file: None,
                pid: None,
                can_start: true,
                can_stop: false,
                can_install: false,
                mode: mode_for_kind(&plan.kind),
                options: options_for_kind(&plan.kind),
                auto_stop: false,
                detail: self
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "X 服务器未启动".to_string()),
                hint: platform_hint(&plan.kind),
            },
            None => {
                let can_install = can_install_xquartz(app);
                X11Status {
                    platform: platform_name().to_string(),
                    available: false,
                    running: false,
                    managed: false,
                    bundled: false,
                    server_kind: String::new(),
                    source: "missing".to_string(),
                    display: String::new(),
                    endpoint: String::new(),
                    auth_file: None,
                    pid: None,
                    can_start: false,
                    can_stop: false,
                    can_install,
                    mode: String::new(),
                    options: Vec::new(),
                    auto_stop: false,
                    detail: self
                        .last_error
                        .clone()
                        .unwrap_or_else(|| missing_detail().to_string()),
                    hint: macos_missing_hint(can_install),
                }
            }
        }
    }

    pub fn start(&mut self, app: &AppHandle) -> Result<X11Status, String> {
        self.start_server(app, true)
    }

    fn start_server(&mut self, app: &AppHandle, manual: bool) -> Result<X11Status, String> {
        self.reap_lost(app);
        self.last_diagnostics.clear();
        let mut diag: Vec<String> = Vec::new();
        diag.push(format!("平台：{}", platform_name()));
        diag.push(format!("数据目录：{}", self.data_dir.display()));
        if self.active.is_some() {
            return Ok(self.status(app));
        }
        if cfg!(target_os = "linux") {
            let status = linux_status(self.last_error.clone());
            if status.running {
                return Ok(status);
            }
            let msg = if status.detail.is_empty() {
                "未检测到系统 X11 显示".to_string()
            } else {
                status.detail
            };
            diag.push(format!(
                "DISPLAY={}",
                std::env::var("DISPLAY").unwrap_or_else(|_| "（未设置）".to_string())
            ));
            diag.push(format!(
                "XAUTHORITY={}",
                std::env::var("XAUTHORITY").unwrap_or_else(|_| "（未设置）".to_string())
            ));
            self.last_diagnostics = diag.join("\n");
            self.last_error = Some(msg.clone());
            return Err(format!("{msg}。{}", status.hint));
        }

        let root = resource_root(app);
        diag.push(format!(
            "资源目录：{}",
            root.as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "未定位到包含 xserver 目录的资源路径".to_string())
        ));
        if let Ok(custom) = std::env::var("ACSHELL_XSERVER_PATH") {
            if !custom.trim().is_empty() {
                diag.push(format!(
                    "环境变量 ACSHELL_XSERVER_PATH={}（存在={}）",
                    custom,
                    Path::new(custom.trim()).is_file()
                ));
            }
        }
        if let Some(root) = &root {
            #[cfg(windows)]
            for rel in [
                "xserver/windows/yserver.exe",
                "xserver/win/yserver.exe",
                "xserver/yserver.exe",
            ] {
                let cand = root.join(rel);
                diag.push(format!(
                    "检查 {}：{}",
                    cand.display(),
                    if cand.is_file() { "存在" } else { "不存在" }
                ));
            }
            #[cfg(target_os = "macos")]
            {
                for rel in [
                    "xserver/macos/XQuartz-2.8.7.pkg",
                    "xserver/macos/XQuartz.pkg",
                    "xserver/macos/bin/Xquartz",
                    "xserver/macos/Xquartz",
                    "xserver/macos/XQuartz.app/Contents/MacOS/X11.bin",
                ] {
                    let cand = root.join(rel);
                    diag.push(format!(
                        "检查 {}：{}",
                        cand.display(),
                        if cand.is_file() { "存在" } else { "不存在" }
                    ));
                }
                for path in [
                    Path::new("/opt/X11/bin/Xquartz"),
                    Path::new("/Applications/Utilities/XQuartz.app"),
                    Path::new("/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin"),
                ] {
                    diag.push(format!(
                        "检查 {}：{}",
                        path.display(),
                        if path.is_file() {
                            "文件存在"
                        } else if path.is_dir() {
                            "目录存在"
                        } else {
                            "不存在"
                        }
                    ));
                }
            }
            let _ = root;
        }
        for key in [
            "VK_DRIVER_FILES",
            "VK_ICD_FILENAMES",
            "VK_ADD_DRIVER_FILES",
            "YSERVER_AUTH",
            "XKB_CONFIG_ROOT",
        ] {
            if let Ok(value) = std::env::var(key) {
                if !value.trim().is_empty() {
                    diag.push(format!("环境变量 {key}={value}"));
                }
            }
        }
        let plan = match detect_plan(root) {
            Some(plan) => plan,
            None => {
                let hint = macos_missing_hint(can_install_xquartz(app));
                let msg = format!("{}。{}", missing_detail(), hint);
                diag.push("未检测到可用的 X 服务器组件。".to_string());
                self.last_diagnostics = diag.join("\n");
                self.last_error = Some(missing_detail().to_string());
                return Err(msg);
            }
        };
        diag.push(format!("X 服务器组件：{}", plan.kind));
        diag.push(format!(
            "来源：{}（内置={}）",
            plan.source, plan.bundled
        ));
        diag.push(format!(
            "可执行文件：{}（存在={}）",
            plan.executable.display(),
            plan.executable.is_file()
        ));
        if let Some(parent) = plan.executable.parent() {
            if plan.kind == "yserver" {
                let xkb = parent.join("xkb");
                diag.push(format!(
                    "XKB 目录：{}（存在={}；将以相对路径 xkb 传给 yserver，兼容非 ASCII 安装目录）",
                    xkb.display(),
                    xkb.is_dir()
                ));
                if !plan.executable.to_string_lossy().is_ascii() {
                    diag.push("安装路径包含非 ASCII 字符：已使用相对 XKB 数据根目录并生成 UTF-8 绝对路径的 lavapipe 清单。".to_string());
                }
            }
            let lav = parent.join("lavapipe");
            diag.push(format!("lavapipe 目录：{}（存在={}）", lav.display(), lav.is_dir()));
            if cfg!(windows) {
                for rel in [
                    "vulkan-1.dll",
                    "lavapipe/lvp_icd.x86_64.json",
                    "lavapipe/vulkan_lvp.dll",
                ] {
                    let dep = parent.join(rel);
                    diag.push(format!(
                        "依赖 {}：{}",
                        rel,
                        if dep.is_file() { "存在" } else { "缺失" }
                    ));
                }
            }
        }

        #[cfg(target_os = "macos")]
        if plan.kind == "XQuartz" {
            let auth_dir = self.data_dir.join("x11");
            if let Some(existing) = find_reusable_xquartz_session(&auth_dir) {
                let mut options = options_for_kind("XQuartz");
                options.push("复用本机已有 XQuartz 实例".to_string());
                diag.push(format!(
                    "检测到可复用的已有 XQuartz：显示号 :{}，端点 {}，PID={}",
                    existing.display,
                    existing.endpoint.label(),
                    existing
                        .pid
                        .map(|p| p.to_string())
                        .unwrap_or_else(|| "未知".to_string())
                ));
                self.last_diagnostics = diag.join("\n");
                self.last_error = None;
                self.active = Some(ActiveServer {
                    kind: "XQuartz".to_string(),
                    source: "installed".to_string(),
                    bundled: false,
                    managed: false,
                    display: existing.display,
                    endpoint: existing.endpoint,
                    auth_path: None,
                    log_path: None,
                    lavapipe_manifest: None,
                    cookie: existing.cookie,
                    pid: existing.pid,
                    mode: mode_for_kind("XQuartz"),
                    options,
                    auto_stop: false,
                    detail: "正在复用本机已有的 XQuartz 显示（不是由 AcShell 启动，也不会被自动关闭）".to_string(),
                });
                return Ok(self.status(app));
            }
            if let Err(msg) = validate_xquartz_socket_dir(Path::new("/tmp/.X11-unix")) {
                diag.push(format!("XQuartz 目录检查失败：{msg}"));
                self.last_diagnostics = diag.join("\n");
                self.last_error = Some(msg.clone());
                return Err(msg);
            }
            if let Err(msg) = terminate_stale_xquartz(&auth_dir) {
                diag.push(format!("清理残留 XQuartz 失败：{msg}"));
                self.last_diagnostics = diag.join("\n");
                self.last_error = Some(msg.clone());
                return Err(msg);
            }
        }

        let display = pick_display_number();
        let auth_dir = self.data_dir.join("x11");
        let auth_path = auth_dir.join(format!("Xauthority-{display}"));
        let cookie = new_cookie_hex();
        if let Err(e) = write_authority(&auth_path, display, &cookie) {
            let msg = format!("写入 X11 认证文件失败：{e}");
            diag.push(format!("认证文件：{}（写入失败：{e}）", auth_path.display()));
            self.last_diagnostics = diag.join("\n");
            self.last_error = Some(msg.clone());
            return Err(msg);
        }
        diag.push(format!("认证文件：{}", auth_path.display()));

        let endpoint = match plan.kind.as_str() {
            "XQuartz" => {
                #[cfg(unix)]
                {
                    X11Endpoint::Unix(format!("/tmp/.X11-unix/X{display}"))
                }
                #[cfg(not(unix))]
                {
                    X11Endpoint::Tcp {
                        host: "127.0.0.1".to_string(),
                        port: 6000 + display as u16,
                    }
                }
            }
            _ => X11Endpoint::Tcp {
                host: "127.0.0.1".to_string(),
                port: 6000 + display as u16,
            },
        };
        diag.push(format!("显示号：:{display}"));
        diag.push(format!("连接端点：{}", endpoint.label()));

        let log_path = auth_dir.join(format!("xserver-{display}.log"));
        let lavapipe_icd = if plan.kind == "yserver" {
            lavapipe_manifest_for(&plan.executable)
        } else {
            None
        };
        diag.push(format!(
            "lavapipe 回退：{}",
            if lavapipe_icd.is_some() { "可用" } else { "不可用" }
        ));

        // 先使用本机硬件 Vulkan；yserver 因 Vulkan 驱动不兼容退出时，
        // 自动回退到随包附带的 Mesa lavapipe（软件 Vulkan）重试一次。
        let mut software_render = false;
        let mut runtime_icd: Option<PathBuf> = None;
        let child = match spawn_and_wait_xserver(
            &plan,
            display,
            &endpoint,
            &auth_path,
            &log_path,
            None,
        ) {
            Ok(child) => child,
            Err(first_err) => {
                let first_log = read_log_full(&log_path);
                diag.push(format!("第一次启动（硬件 Vulkan）失败：{first_err}"));
                if first_log.is_empty() {
                    diag.push("第一次启动日志：空".to_string());
                } else {
                    diag.push(format!("第一次启动日志：\n{first_log}"));
                }
                if let Some(embedded_icd) = &lavapipe_icd {
                    // 生成带绝对 library_path 的临时 ICD 清单，避免相对路径解析歧义。
                    let icd = match create_lavapipe_runtime_manifest(&auth_dir, display, embedded_icd) {
                        Ok(path) => {
                            runtime_icd = Some(path.clone());
                            path
                        }
                        Err(e) => {
                            diag.push(format!("生成临时 lavapipe 清单失败：{e}"));
                            embedded_icd.clone()
                        }
                    };
                    diag.push(format!("软件渲染 ICD：{}", icd.display()));
                    match spawn_and_wait_xserver(
                        &plan,
                        display,
                        &endpoint,
                        &auth_path,
                        &log_path,
                        Some(&icd),
                    ) {
                        Ok(child) => {
                            software_render = true;
                            child
                        }
                        Err(fallback_err) => {
                            let fallback_log = read_log_full(&log_path);
                            if fallback_log.is_empty() {
                                diag.push(format!(
                                    "第二次启动（lavapipe 软件渲染）失败：{fallback_err}"
                                ));
                                diag.push("第二次启动日志：空".to_string());
                            } else {
                                diag.push(format!(
                                    "第二次启动（lavapipe 软件渲染）失败：{fallback_err}"
                                ));
                                diag.push(format!("第二次启动日志：\n{fallback_log}"));
                            }
                            append_failure_diagnostics(&plan.kind, display, &auth_path, &mut diag);
                            let msg = format!(
                                "{first_err}；使用内置软件渲染（lavapipe）重试仍失败：{fallback_err}"
                            );
                            self.last_diagnostics = diag.join("\n");
                            self.last_error = Some(msg.clone());
                            let _ = fs::remove_file(&auth_path);
                            let _ = fs::remove_file(&log_path);
                            if let Some(path) = runtime_icd {
                                let _ = fs::remove_file(path);
                            }
                            return Err(msg);
                        }
                    }
                } else {
                    append_failure_diagnostics(&plan.kind, display, &auth_path, &mut diag);
                    self.last_diagnostics = diag.join("\n");
                    self.last_error = Some(first_err.clone());
                    let _ = fs::remove_file(&auth_path);
                    let _ = fs::remove_file(&log_path);
                    return Err(first_err);
                }
            }
        };
        let pid = child.id();
        let mut options = options_for_kind(&plan.kind);
        if software_render {
            options.push("内置软件渲染（lavapipe）".to_string());
        }
        diag.push(format!("进程 PID：{pid}"));
        diag.push(format!("进程启动参数：显示号 :{display}，认证文件 {}", auth_path.display()));
        diag.push(format!("启动结果：{}", if software_render { "成功（lavapipe 软件渲染回退）" } else { "成功" }));

        self.last_diagnostics = diag.join("\n");
        self.last_error = None;
        self.active = Some(ActiveServer {
            kind: plan.kind.clone(),
            source: plan.source,
            bundled: plan.bundled,
            managed: true,
            display,
            endpoint,
            auth_path: Some(auth_path),
            log_path: Some(log_path),
            lavapipe_manifest: runtime_icd,
            cookie,
            pid: Some(pid),
            mode: mode_for_kind(&plan.kind),
            options,
            auto_stop: !manual,
            detail: "X 服务器运行中".to_string(),
        });
        self.child = Some(child);
        Ok(self.status(app))
    }

    /// 设置页「测试 X 服务启动」：独立启动 X 服务（无需先连接 SSH 服务器），
    /// 执行 X11 握手验证认证，并返回可复制的完整诊断与日志。
    pub fn test_start(&mut self, app: &AppHandle) -> X11TestResult {
        let mut out = String::new();
        out.push_str("AcShell X 服务启动测试\n");
        out.push_str(&format!("平台：{}\n", platform_name()));
        let before = self.status(app);
        let was_running = before.running;
        if was_running {
            out.push_str("当前状态：X 服务已在运行，直接执行 X11 连接与认证测试。\n");
        } else {
            out.push_str("当前状态：X 服务未运行，开始独立启动测试（无需连接 SSH 服务器）。\n");
            match self.start_server(app, true) {
                Ok(_) => {
                    out.push_str("启动结果：成功\n");
                    if !self.last_diagnostics.is_empty() {
                        out.push_str("\n--- 启动诊断 ---\n");
                        out.push_str(&self.last_diagnostics);
                        out.push('\n');
                    }
                }
                Err(start_err) => {
                    out.push_str("启动结果：失败\n");
                    out.push_str(&format!("错误：{start_err}\n"));
                    if !self.last_diagnostics.is_empty() {
                        out.push_str("\n--- 诊断信息 ---\n");
                        out.push_str(&self.last_diagnostics);
                        out.push('\n');
                    }
                    let status = self.status(app);
                    append_status_report(&mut out, &status);
                    return X11TestResult {
                        ok: false,
                        status,
                        output: out,
                    };
                }
            }
        }

        let status = self.status(app);
        if !status.running {
            out.push_str("连接测试：失败，X 服务未处于运行状态。\n");
            append_status_report(&mut out, &status);
            return X11TestResult {
                ok: false,
                status,
                output: out,
            };
        }
        out.push_str(&format!(
            "显示号：{}\n连接端点：{}\n",
            status.display, status.endpoint
        ));
        let Some(session) = self.current_session() else {
            out.push_str("连接测试：失败，未能读取 X 服务器显示配置。\n");
            append_status_report(&mut out, &status);
            return X11TestResult {
                ok: false,
                status,
                output: out,
            };
        };
        if let Err(err) = x11_handshake(&session.endpoint, &session.cookie) {
            out.push_str(&format!("连接测试：失败：{err}\n"));
            let log = self
                .active
                .as_ref()
                .and_then(|a| a.log_path.as_ref())
                .map(|p| read_log_full(p))
                .unwrap_or_default();
            if !log.is_empty() {
                out.push_str("\n--- X 服务器日志 ---\n");
                out.push_str(&log);
                out.push('\n');
            }
            append_status_report(&mut out, &status);
            if !was_running {
                let _ = self.stop(app);
            }
            let final_status = self.status(app);
            return X11TestResult {
                ok: false,
                status: final_status,
                output: out,
            };
        }
        out.push_str("连接测试：成功（X11 握手与认证通过）\n");
        let log = self
            .active
            .as_ref()
            .and_then(|a| a.log_path.as_ref())
            .map(|p| read_log_full(p))
            .unwrap_or_default();
        if !log.is_empty() {
            out.push_str("\n--- X 服务器日志 ---\n");
            out.push_str(&log);
            out.push('\n');
        }
        out.push_str("\n测试结论：通过，X 服务可独立启动并接受连接。\n");
        if !was_running {
            if status.managed {
                out.push_str("说明：测试启动的 X 服务会保持运行，可供 X11 转发会话直接使用。\n");
            } else {
                out.push_str("说明：已检测并复用本机已有的 XQuartz 实例，测试不会停止该实例。\n");
            }
        }
        append_status_report(&mut out, &status);
        let final_status = self.status(app);
        X11TestResult {
            ok: true,
            status: final_status,
            output: out,
        }
    }

    pub fn stop(&mut self, app: &AppHandle) -> Result<X11Status, String> {
        self.reap_lost(app);
        if cfg!(target_os = "linux") {
            let status = linux_status(self.last_error.clone());
            if status.running {
                return Err("Linux 桌面使用系统 X 服务器，无法由 AcShell 停止".to_string());
            }
            return Ok(status);
        }
        if self.active.is_none() && self.child.is_none() {
            return Ok(self.status(app));
        }
        if let Some(active) = &self.active {
            if !active.managed {
                return Err(
                    "当前正在复用本机已有的 XQuartz 实例，AcShell 不会停止或强制结束该进程"
                        .to_string(),
                );
            }
        }
        self.users.clear();
        let active = self.active.take();
        if let Some(mut child) = self.child.take() {
            terminate_child(
                &mut child,
                active.as_ref().map(|a| a.kind.as_str()).unwrap_or(""),
                active.as_ref().and_then(|a| a.auth_path.as_deref()),
            );
        }
        if let Some(active) = active {
            if active.managed {
                active.cleanup_files();
            }
        }
        self.last_error = None;
        self.last_diagnostics.clear();
        Ok(self.status(app))
    }

    fn reap_lost(&mut self, _app: &AppHandle) {
        if let Some(active) = &self.active {
            if !active.managed && !endpoint_ready(&active.endpoint) {
                self.active = None;
                self.users.clear();
                self.last_error = Some("已复用的本机 XQuartz 显示已关闭".to_string());
            }
        }
        let exited = match self.child.as_mut() {
            Some(child) => match child.try_wait() {
                Ok(Some(status)) => Some(status.to_string()),
                Ok(None) => None,
                Err(e) => Some(e.to_string()),
            },
            None => None,
        };
        if let Some(info) = exited {
            self.child = None;
            self.users.clear();
            if let Some(active) = self.active.take() {
                terminate_orphans_for_active(&active);
                if active.managed {
                    active.cleanup_files();
                }
            }
            self.last_error = Some(format!("X 服务器进程已退出（{info}）"));
        }
    }
}

impl Drop for X11Service {
    fn drop(&mut self) {
        self.stop_silent();
    }
}

fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    }
}

fn mode_for_kind(kind: &str) -> String {
    if kind == "yserver" || kind == "VcXsrv" || kind == "Xming" {
        "多窗口（Rootless）".to_string()
    } else if kind == "XQuartz" {
        "XQuartz 独立窗口".to_string()
    } else if kind == "system" {
        "系统桌面显示".to_string()
    } else {
        String::new()
    }
}

fn options_for_kind(kind: &str) -> Vec<String> {
    let mut items = Vec::new();
    if kind == "yserver" {
        items.push("多窗口".to_string());
        items.push("剪贴板同步".to_string());
        items.push("MIT-MAGIC-COOKIE-1 认证".to_string());
        items.push("TCP 监听（端口 6000+显示号）".to_string());
        items.push("Vulkan 不兼容时自动回退软件渲染".to_string());
    } else if kind == "VcXsrv" || kind == "Xming" {
        items.push("多窗口".to_string());
        items.push("剪贴板 / PRIMARY 同步".to_string());
        items.push("原生 OpenGL".to_string());
        items.push("MIT-MAGIC-COOKIE-1 认证".to_string());
    } else if kind == "XQuartz" {
        items.push("XQuartz 独立窗口".to_string());
        items.push("剪贴板同步".to_string());
        items.push("MIT-MAGIC-COOKIE-1 认证".to_string());
        items.push("禁用 TCP 监听".to_string());
    } else if kind == "system" {
        items.push("使用桌面现有 DISPLAY / XAUTHORITY".to_string());
        items.push("不单独启动进程".to_string());
    }
    items
}

fn platform_hint(kind: &str) -> String {
    if kind == "yserver" {
        "内置 yserver：优先使用硬件 Vulkan，驱动不兼容时自动回退到内置软件渲染；首次启动时 Windows 防火墙可能弹出网络授权提示，请允许本机 / 专用网络访问（AcShell 仅连接 127.0.0.1）。".to_string()
    } else if kind == "XQuartz" {
        "使用本机 XQuartz；若检测到已运行且可读取认证的 XQuartz 显示，AcShell 会直接复用且不会关闭它。".to_string()
    } else if kind == "VcXsrv" || kind == "Xming" {
        "使用本机安装的 X 服务器；远端图形窗口会显示在桌面上。".to_string()
    } else if cfg!(target_os = "linux") {
        "Linux 直接使用桌面会话的 X11 / XWayland 显示，无需单独启动进程。".to_string()
    } else {
        "开启后，勾选了 X11 转发的 SSH 会话会自动使用该 X 服务器。".to_string()
    }
}

fn missing_detail() -> &'static str {
    if cfg!(target_os = "macos") {
        "未检测到可用的 XQuartz（缺少 /opt/X11/bin/Xquartz）"
    } else if cfg!(windows) {
        "未找到内置 X 服务器组件（yserver）"
    } else {
        "未检测到可用的系统 X11 显示"
    }
}

fn missing_hint() -> &'static str {
    if cfg!(target_os = "macos") {
        "未找到随包内置的 XQuartz 安装包，请重新安装 AcShell，或从 https://www.xquartz.org 手动安装完整 XQuartz（应包含 /opt/X11/bin/Xquartz 和 /Applications/Utilities/XQuartz.app）。"
    } else if cfg!(windows) {
        "请重新安装 AcShell 以恢复内置 X 服务器组件，或安装 VcXsrv / Xming 作为替代。"
    } else {
        "请确认当前处于图形桌面会话，并已设置 DISPLAY（X11 或 XWayland）。"
    }
}

fn macos_missing_hint(can_install: bool) -> String {
    if cfg!(target_os = "macos") && can_install {
        "未检测到 XQuartz。可点击「安装内置 XQuartz」自动安装随包附带的官方签名/公证 XQuartz 2.8.7（需要管理员授权），安装完成后即可启动 X 服务。".to_string()
    } else {
        missing_hint().to_string()
    }
}

#[cfg(target_os = "macos")]
const XQUARTZ_BUNDLED_PKG_FILE: &str = "XQuartz-2.8.7.pkg";
#[cfg(target_os = "macos")]
const XQUARTZ_BUNDLED_PKG_SHA256: &str =
    "025cde5c3541950b7f12ba9cf04861892d500b3b3072a622302bc20764e2fce6";

#[cfg(target_os = "macos")]
fn bundled_xquartz_pkg_path(app: &AppHandle) -> Option<PathBuf> {
    let root = resource_root(app)?;
    for rel in [
        format!("xserver/macos/{XQUARTZ_BUNDLED_PKG_FILE}"),
        "xserver/macos/XQuartz.pkg".to_string(),
    ] {
        let path = root.join(rel);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn xquartz_installed() -> bool {
    Path::new("/opt/X11/bin/Xquartz").is_file()
        && Path::new("/Applications/Utilities/XQuartz.app").is_dir()
}

fn can_install_xquartz(app: &AppHandle) -> bool {
    #[cfg(target_os = "macos")]
    {
        !xquartz_installed() && bundled_xquartz_pkg_path(app).is_some()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        false
    }
}

#[cfg(target_os = "macos")]
fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(target_os = "macos")]
fn applescript_escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(target_os = "macos")]
fn verify_bundled_xquartz_pkg(pkg: &Path) -> Result<(), String> {
    let output = Command::new("/usr/bin/shasum")
        .args(["-a", "256"])
        .arg(pkg)
        .output()
        .map_err(|e| format!("校验内置 XQuartz 安装包失败：{e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "校验内置 XQuartz 安装包失败".to_string()
        } else {
            format!("校验内置 XQuartz 安装包失败：{err}")
        });
    }
    let actual = String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if actual != XQUARTZ_BUNDLED_PKG_SHA256 {
        return Err(format!(
            "内置 XQuartz 安装包校验失败（期望 {XQUARTZ_BUNDLED_PKG_SHA256}，实际 {actual}），请重新安装 AcShell。"
        ));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn truncate_install_error(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= 600 {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(600).collect();
    out.push('…');
    out
}

#[cfg(target_os = "macos")]
fn install_bundled_xquartz(app: &AppHandle) -> Result<(), String> {
    if xquartz_installed() {
        return Ok(());
    }
    let pkg = bundled_xquartz_pkg_path(app).ok_or_else(|| {
        "未找到随包内置的 XQuartz 安装包（xserver/macos/XQuartz-2.8.7.pkg），请重新下载安装 AcShell。"
            .to_string()
    })?;
    verify_bundled_xquartz_pkg(&pkg)?;

    let shell_cmd = format!(
        "/usr/sbin/installer -pkg {} -target / && /bin/mkdir -p /tmp/.X11-unix && /usr/sbin/chown root:wheel /tmp/.X11-unix && /bin/chmod 1777 /tmp/.X11-unix",
        shell_single_quote(&pkg.to_string_lossy())
    );
    let script = format!(
        "do shell script \"{}\" with administrator privileges",
        applescript_escape(&shell_cmd)
    );
    let output = Command::new("/usr/bin/osascript")
        .args(["-e", &script])
        .output()
        .map_err(|e| format!("无法调用系统安装授权：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let combined = if !stderr.is_empty() { stderr } else { stdout };
        let lower = combined.to_lowercase();
        if combined.contains("-128")
            || lower.contains("cancel")
            || combined.contains("取消")
            || combined.contains("已取消")
        {
            return Err("已取消安装内置 XQuartz（需要管理员授权）。".to_string());
        }
        let detail = truncate_install_error(&combined);
        return Err(if detail.is_empty() {
            "安装内置 XQuartz 失败：系统安装器返回错误".to_string()
        } else {
            format!("安装内置 XQuartz 失败：{detail}")
        });
    }
    if !xquartz_installed() {
        return Err(
            "安装命令已完成，但未检测到 /opt/X11/bin/Xquartz 与 XQuartz.app。请重新登录 macOS 后重试，或手动安装随包附带的 XQuartz 安装包。"
                .to_string(),
        );
    }
    Ok(())
}

fn resource_root(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir);
    }
    #[cfg(debug_assertions)]
    {
        if let Ok(dir) = std::env::var("ACSHELL_RESOURCE_DIR") {
            if !dir.trim().is_empty() {
                candidates.push(PathBuf::from(dir));
            }
        }
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources"));
    }
    for candidate in candidates {
        if candidate.join("xserver").is_dir() {
            return Some(candidate);
        }
        let nested = candidate.join("resources");
        if nested.join("xserver").is_dir() {
            return Some(nested);
        }
    }
    None
}

fn detect_plan(root: Option<PathBuf>) -> Option<ServerPlan> {
    if let Ok(custom) = std::env::var("ACSHELL_XSERVER_PATH") {
        let exe = PathBuf::from(custom.trim());
        if !custom.trim().is_empty() && exe.is_file() {
            let name = exe
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_lowercase();
            let kind = if name.contains("yserver") {
                "yserver"
            } else if name.contains("vcxsrv") || name.contains("xwin") {
                "VcXsrv"
            } else if name.contains("xming") {
                "Xming"
            } else if name.contains("xquartz") {
                "XQuartz"
            } else {
                "X11"
            };
            return Some(ServerPlan {
                kind: kind.to_string(),
                source: "installed".to_string(),
                bundled: false,
                executable: exe,
            });
        }
    }

    if cfg!(windows) {
        let rels = [
            "xserver/windows/yserver.exe",
            "xserver/win/yserver.exe",
            "xserver/yserver.exe",
        ];
        if let Some(root) = &root {
            for rel in rels {
                let exe = root.join(rel);
                if exe.is_file() {
                    return Some(ServerPlan {
                        kind: "yserver".to_string(),
                        source: "bundled".to_string(),
                        bundled: true,
                        executable: exe,
                    });
                }
            }
        }
        for (kind, path) in [
            ("VcXsrv", r"C:\Program Files\VcXsrv\vcxsrv.exe"),
            ("VcXsrv", r"C:\Program Files (x86)\VcXsrv\vcxsrv.exe"),
            ("Xming", r"C:\Program Files\Xming\Xming.exe"),
            ("Xming", r"C:\Program Files (x86)\Xming\Xming.exe"),
        ] {
            let exe = PathBuf::from(path);
            if exe.is_file() {
                return Some(ServerPlan {
                    kind: kind.to_string(),
                    source: "installed".to_string(),
                    bundled: false,
                    executable: exe,
                });
            }
        }
        return None;
    }

    if cfg!(target_os = "macos") {
        if let Some(root) = &root {
            for rel in ["xserver/macos/bin/Xquartz", "xserver/macos/Xquartz"] {
                let exe = root.join(rel);
                if exe.is_file() {
                    return Some(ServerPlan {
                        kind: "XQuartz".to_string(),
                        source: "bundled".to_string(),
                        bundled: true,
                        executable: exe,
                    });
                }
            }
        }
        let installed = PathBuf::from("/opt/X11/bin/Xquartz");
        if installed.is_file() {
            return Some(ServerPlan {
                kind: "XQuartz".to_string(),
                source: "installed".to_string(),
                bundled: false,
                executable: installed,
            });
        }
        return None;
    }

    // Linux 使用系统显示，不走独立进程。
    None
}

/// 随包附带的 lavapipe 清单与驱动均存在时才启用软件渲染回退。
fn lavapipe_manifest_for(executable: &Path) -> Option<PathBuf> {
    let parent = executable.parent()?;
    let dir = parent.join("lavapipe");
    let manifest = dir.join("lvp_icd.x86_64.json");
    let library = dir.join("vulkan_lvp.dll");
    if manifest.is_file() && library.is_file() {
        Some(manifest)
    } else {
        None
    }
}

/// 基于随包 lavapipe 清单生成运行时 ICD JSON，把 library_path 改写为绝对路径。
fn create_lavapipe_runtime_manifest(
    auth_dir: &Path,
    display: u32,
    embedded_manifest: &Path,
) -> Result<PathBuf, String> {
    let raw = fs::read_to_string(embedded_manifest)
        .map_err(|e| format!("读取 lavapipe 清单失败：{e}"))?;
    let mut value: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("解析 lavapipe 清单失败：{e}"))?;
    let library = embedded_manifest
        .parent()
        .ok_or_else(|| "lavapipe 清单缺少所在目录".to_string())?
        .join("vulkan_lvp.dll");
    let library_abs = if library.is_absolute() {
        library
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(&library))
            .unwrap_or(library)
    };
    let icd = value
        .get_mut("ICD")
        .and_then(|v| v.as_object_mut())
        .ok_or_else(|| "lavapipe 清单缺少 ICD 字段".to_string())?;
    icd.insert(
        "library_path".to_string(),
        serde_json::Value::String(library_abs.to_string_lossy().into_owned()),
    );
    fs::create_dir_all(auth_dir).map_err(|e| format!("创建 X11 目录失败：{e}"))?;
    let path = auth_dir.join(format!("lavapipe-{display}.json"));
    let body = serde_json::to_vec_pretty(&value)
        .map_err(|e| format!("序列化 lavapipe 清单失败：{e}"))?;
    fs::write(&path, body).map_err(|e| format!("写入 lavapipe 清单失败：{e}"))?;
    Ok(path)
}

/// yserver 的 xkb 数据目录存在时，固定返回相对可执行文件目录的路径。
/// Windows 下 libxkbcommon 通过 ANSI CRT 打开路径，绝对路径含中文等非 ASCII
/// 字符会失败；相对路径配合工作目录可绕过该限制。
fn relative_xkb_root(parent: &Path) -> Option<&'static str> {
    parent.join("xkb").is_dir().then_some("xkb")
}

/// 启动 X 服务器进程并等待端口就绪；失败时清理进程并返回带日志末尾的错误。
fn spawn_and_wait_xserver(
    plan: &ServerPlan,
    display: u32,
    endpoint: &X11Endpoint,
    auth_path: &Path,
    log_path: &Path,
    lavapipe_icd: Option<&Path>,
) -> Result<Child, String> {
    let _ = fs::create_dir_all(log_path.parent().unwrap_or_else(|| Path::new(".")));
    let log_file = File::create(log_path).ok();
    let mut cmd = Command::new(&plan.executable);
    match plan.kind.as_str() {
        "XQuartz" => {
            cmd.arg(format!(":{display}"))
                .arg("-auth")
                .arg(auth_path)
                .arg("-nolisten")
                .arg("tcp")
                .arg("-noreset");
        }
        "yserver" => {
            cmd.arg(format!(":{display}"))
                .arg("-auth")
                .arg(auth_path)
                .arg("--rootless");
        }
        "VcXsrv" | "Xming" => {
            // 参考常见 XLaunch 配置：多窗口、剪贴板 / PRIMARY、原生 OpenGL，
            // 并强制使用本次会话生成的 Xauthority，不关闭访问控制。
            cmd.arg(format!(":{display}"))
                .arg("-multiwindow")
                .arg("-clipboard")
                .arg("-primary")
                .arg("-wgl")
                .arg("-auth")
                .arg(auth_path);
        }
        _ => {
            cmd.arg(format!(":{display}"))
                .arg("-auth")
                .arg(auth_path);
        }
    }
    cmd.env("XAUTHORITY", auth_path);
    if plan.kind == "yserver" {
        cmd.env("YSERVER_AUTH", auth_path);
        if let Some(parent) = plan.executable.parent() {
            if let Some(root) = relative_xkb_root(parent) {
                // 必须传相对路径：libxkbcommon 在 Windows 上用 CRT 的 ANSI
                // getenv/stat 读取该变量，绝对路径一旦包含中文等非 ASCII
                // 字符就会找不到 xkb 数据，导致键盘映射初始化失败并退出。
                // 进程工作目录已切到安装目录，相对路径 "xkb" 始终可解析。
                cmd.env("XKB_CONFIG_ROOT", root);
            }
        }
        if let Some(icd) = lavapipe_icd {
            // 仅加载随包 lavapipe，避免用户环境中的额外驱动干扰回退。
            cmd.env_remove("VK_ADD_DRIVER_FILES");
            cmd.env("VK_DRIVER_FILES", icd);
            cmd.env("VK_ICD_FILENAMES", icd);
        }
    }
    if let Some(parent) = plan.executable.parent() {
        cmd.current_dir(parent);
    }
    cmd.stdin(Stdio::null());
    if let Some(file) = log_file {
        if let Ok(err_copy) = file.try_clone() {
            cmd.stdout(Stdio::from(file));
            cmd.stderr(Stdio::from(err_copy));
        } else {
            cmd.stdout(Stdio::null());
            cmd.stderr(Stdio::null());
        }
    } else {
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::null());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 {} 失败：{e}", plan.executable.display()))?;

    // 等待 X 服务器开始监听；期间若进程提前退出，把日志末尾作为错误提示。
    // XQuartz 的 stub 自身最多会等待约 10 秒再通过 LaunchServices 启动 app，
    // 因此给它更长的启动窗口；yserver 的 lavapipe 软件渲染初始化也可能较慢。
    let deadline = Instant::now() + xserver_start_timeout(&plan.kind);
    let mut ready = false;
    while Instant::now() < deadline {
        if endpoint_ready(endpoint) {
            ready = true;
            break;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                terminate_orphans_for_auth(&plan.kind, Some(auth_path));
                let detail = failure_log_excerpt(&plan.kind, log_path);
                let msg = if detail.is_empty() {
                    format!("X 服务器启动后立即退出（{status}）")
                } else {
                    format!("X 服务器启动失败（{status}）：{detail}")
                };
                return Err(msg);
            }
            Ok(None) => {}
            Err(e) => {
                let msg = format!("检查 X 服务器进程失败：{e}");
                terminate_child(&mut child, &plan.kind, Some(auth_path));
                return Err(msg);
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if !ready {
        let detail = failure_log_excerpt(&plan.kind, log_path);
        let msg = if detail.is_empty() {
            format!("等待 {} 启动超时（{}）", plan.kind, endpoint.label())
        } else {
            format!(
                "等待 {} 启动超时（{}）：{detail}",
                plan.kind,
                endpoint.label()
            )
        };
        terminate_child(&mut child, &plan.kind, Some(auth_path));
        return Err(msg);
    }
    Ok(child)
}

fn xserver_start_timeout(kind: &str) -> Duration {
    match kind {
        "XQuartz" => Duration::from_secs(25),
        "yserver" => Duration::from_secs(30),
        _ => Duration::from_secs(10),
    }
}

fn failure_log_excerpt(kind: &str, log_path: &Path) -> String {
    let file_tail = read_log_tail(log_path);
    let platform_tail = platform_log_tail(kind);
    match (file_tail.is_empty(), platform_tail.is_empty()) {
        (true, true) => String::new(),
        (false, true) => file_tail,
        (true, false) => platform_tail,
        (false, false) => format!("{file_tail} | {platform_tail}"),
    }
}

fn platform_log_tail(kind: &str) -> String {
    #[cfg(target_os = "macos")]
    if kind == "XQuartz" {
        let raw = xquartz_system_logs(30);
        let lines: Vec<&str> = raw
            .lines()
            .filter(|line| !line.trim().is_empty())
            .collect();
        if lines.is_empty() {
            return String::new();
        }
        let start = lines.len().saturating_sub(4);
        let mut text = lines[start..].join(" | ");
        if text.chars().count() > 320 {
            text = text
                .chars()
                .skip(text.chars().count() - 320)
                .collect::<String>();
        }
        return text;
    }
    let _ = kind;
    String::new()
}

fn append_failure_diagnostics(
    kind: &str,
    display: u32,
    _auth_path: &Path,
    diag: &mut Vec<String>,
) {
    #[cfg(target_os = "macos")]
    if kind == "XQuartz" {
        diag.push("--- XQuartz 统一日志（最近 60 秒）---".to_string());
        let logs = xquartz_system_logs(60);
        if logs.is_empty() {
            diag.push("（未读取到 XQuartz 统一日志；XQuartz stub 日志写入系统日志，普通 stdout 文件可能为空）".to_string());
        } else {
            let lines: Vec<&str> = logs.lines().collect();
            let start = lines.len().saturating_sub(120);
            diag.push(lines[start..].join("\n"));
        }
        diag.push("--- XQuartz 相关进程 ---".to_string());
        let procs = list_xquartz_processes();
        if procs.is_empty() {
            diag.push("（当前没有 XQuartz / X11 进程）".to_string());
        } else {
            for proc in procs {
                diag.push(format!("PID {} {} {}", proc.pid, proc.name, proc.args));
            }
        }
        diag.push(format!(
            "显示锁 /tmp/.X{display}-lock：{}",
            if fs::symlink_metadata(format!("/tmp/.X{display}-lock")).is_ok() {
                "存在"
            } else {
                "不存在"
            }
        ));
        diag.push(format!(
            "显示套接字 /tmp/.X11-unix/X{display}：{}",
            if fs::symlink_metadata(format!("/tmp/.X11-unix/X{display}")).is_ok() {
                "存在"
            } else {
                "不存在"
            }
        ));
    }
    let _ = (kind, display, _auth_path, diag);
}

fn terminate_orphans_for_active(active: &ActiveServer) {
    if active.managed {
        terminate_orphans_for_auth(&active.kind, active.auth_path.as_deref());
    }
}

fn terminate_orphans_for_auth(kind: &str, auth_path: Option<&Path>) {
    #[cfg(target_os = "macos")]
    if kind == "XQuartz" {
        if let Some(path) = auth_path {
            terminate_xquartz_processes_for_auth(path, None, Duration::from_secs(5));
        }
    }
    let _ = (kind, auth_path);
}

/// 结束 AcShell 启动的子进程。macOS 上 XQuartz 的 stub 需要先收到 SIGTERM，
/// 由它通知真正的 XQuartz.app 退出；直接 SIGKILL stub 会留下占用 bootstrap
/// 服务的孤儿 app，导致后续启动永久卡住。
fn terminate_child(child: &mut Child, kind: &str, auth_path: Option<&Path>) {
    #[cfg(target_os = "macos")]
    if kind == "XQuartz" {
        let display = auth_path.and_then(display_from_xauthority_name);
        // 记录停止前 X 服务器锁文件中的 PID（通常是 X11.bin app 本体），
        // 以便即使锁文件/套接字随后被清理也能定位到这个受管实例。
        let known_pid = display.and_then(read_x_display_lock_pid);
        let pid = child.id();
        let _ = send_signal(pid, libc::SIGTERM);
        let exited = wait_child_timeout(child, Duration::from_secs(5));
        if !exited {
            let _ = send_signal(pid, libc::SIGKILL);
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(path) = auth_path {
            terminate_xquartz_processes_for_auth(
                path,
                known_pid,
                Duration::from_secs(5),
            );
        } else if let Some(display) = display {
            terminate_xquartz_for_session(
                Some(display),
                None,
                known_pid,
                Duration::from_secs(5),
            );
        }
        return;
    }
    let _ = child.kill();
    let _ = child.wait();
    #[cfg(target_os = "macos")]
    terminate_orphans_for_auth(kind, auth_path);
    let _ = (kind, auth_path);
}

#[cfg(target_os = "macos")]
fn wait_child_timeout(child: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => {}
            Err(_) => return false,
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(target_os = "macos")]
fn send_signal(pid: u32, signal: libc::c_int) -> bool {
    if pid == std::process::id() {
        return false;
    }
    // SAFETY: kill(2) 只向指定 PID 发送信号，不涉及内存访问。
    unsafe { libc::kill(pid as libc::pid_t, signal) == 0 }
}

#[cfg(target_os = "macos")]
fn pid_alive(pid: u32) -> bool {
    if pid == std::process::id() {
        return false;
    }
    // SAFETY: signal 0 只探测进程是否存在，不发送实际信号。
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(target_os = "macos")]
#[derive(Clone, Debug)]
struct XQuartzProc {
    pid: u32,
    name: String,
    args: String,
}

#[cfg(target_os = "macos")]
fn parse_ps_processes(output: &str) -> Vec<XQuartzProc> {
    let mut out = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() {
            continue;
        }
        let Some((pid_str, rest)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let Ok(pid) = pid_str.trim().parse::<u32>() else {
            continue;
        };
        let rest = rest.trim_start();
        let Some((name, args)) = rest.split_once(char::is_whitespace) else {
            continue;
        };
        let args = args.trim_start();
        if name.is_empty() || args.is_empty() {
            continue;
        }
        out.push(XQuartzProc {
            pid,
            name: name.to_string(),
            args: args.to_string(),
        });
    }
    out
}

#[cfg(target_os = "macos")]
fn is_xquartz_process_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "xquartz" | "x11" | "x11.bin" | "x11.sh"
    )
}

#[cfg(target_os = "macos")]
fn list_xquartz_processes() -> Vec<XQuartzProc> {
    let Ok(output) = Command::new("/bin/ps")
        .args(["-axww", "-o", "pid=,ucomm=,args="])
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_ps_processes(&text)
        .into_iter()
        .filter(|proc| is_xquartz_process_name(&proc.name))
        .collect()
}

#[cfg(target_os = "macos")]
fn xquartz_display_from_args(args: &str) -> Option<u32> {
    for token in args.split_whitespace() {
        let Some(rest) = token.strip_prefix(':') else {
            continue;
        };
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            if let Ok(display) = digits.parse::<u32>() {
                return Some(display);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn terminate_xquartz_pids(pids: &[u32], timeout: Duration) {
    let current = std::process::id();
    let targets: Vec<u32> = pids
        .iter()
        .copied()
        .filter(|&pid| pid != current)
        .collect();
    if targets.is_empty() {
        return;
    }
    for &pid in &targets {
        let _ = send_signal(pid, libc::SIGTERM);
    }
    let deadline = Instant::now() + timeout;
    loop {
        if !targets.iter().any(|&pid| pid_alive(pid)) {
            return;
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    for &pid in &targets {
        if pid_alive(pid) {
            let _ = send_signal(pid, libc::SIGKILL);
        }
    }
    let kill_deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < kill_deadline {
        if !targets.iter().any(|&pid| pid_alive(pid)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(target_os = "macos")]
fn parse_x_display_lock_pid(raw: &str) -> Option<u32> {
    raw.trim().parse::<u32>().ok().filter(|pid| *pid > 0)
}

#[cfg(target_os = "macos")]
fn read_lock_file_pid(path: &Path) -> Option<u32> {
    let raw = fs::read_to_string(path).ok()?;
    parse_x_display_lock_pid(&raw)
}

#[cfg(target_os = "macos")]
fn read_x_display_lock_pid(display: u32) -> Option<u32> {
    read_lock_file_pid(Path::new(&format!("/tmp/.X{display}-lock")))
}

#[cfg(target_os = "macos")]
fn display_from_xauthority_name(path: &Path) -> Option<u32> {
    let name = path.file_name()?.to_str()?;
    name.strip_prefix("Xauthority-")?.parse::<u32>().ok()
}

#[cfg(target_os = "macos")]
fn collect_x_lock_owners() -> Vec<(u32, u32)> {
    let mut owners = Vec::new();
    for display in 0u32..=255 {
        if let Some(pid) = read_x_display_lock_pid(display) {
            owners.push((display, pid));
        }
    }
    owners
}

#[cfg(target_os = "macos")]
fn collect_proc_pids(procs: &[XQuartzProc]) -> HashSet<u32> {
    procs.iter().map(|proc| proc.pid).collect()
}

#[cfg(target_os = "macos")]
fn x_display_socket_ready(display: u32) -> bool {
    endpoint_ready(&X11Endpoint::Unix(format!("/tmp/.X11-unix/X{display}")))
}

/// 仅删除确认已经没有存活 XQuartz 进程持有、且无法连接的显示锁 / 套接字，
/// 避免残留文件长期占用显示号或阻塞下次 XQuartz 启动。
/// 若锁文件中的 PID 仍对应存活进程，或套接字仍可连接，则保留文件。
#[cfg(target_os = "macos")]
fn cleanup_x_display_paths(
    lock_path: &Path,
    socket_path: &Path,
    socket_ready: bool,
    active_procs: &HashSet<u32>,
) {
    if socket_ready {
        return;
    }
    let lock_pid = read_lock_file_pid(lock_path);
    if lock_pid.is_some_and(|pid| active_procs.contains(&pid)) {
        return;
    }
    let _ = fs::remove_file(lock_path);
    if let Ok(meta) = fs::symlink_metadata(socket_path) {
        let ft = meta.file_type();
        if ft.is_socket() || ft.is_symlink() {
            let _ = fs::remove_file(socket_path);
        }
    }
}

#[cfg(target_os = "macos")]
fn cleanup_x_display_files_if_stale(display: u32, active_procs: &HashSet<u32>) {
    let lock = format!("/tmp/.X{display}-lock");
    let socket = format!("/tmp/.X11-unix/X{display}");
    cleanup_x_display_paths(
        Path::new(&lock),
        Path::new(&socket),
        x_display_socket_ready(display),
        active_procs,
    );
}

#[cfg(target_os = "macos")]
fn terminate_xquartz_for_session(
    display: Option<u32>,
    auth_path: Option<&Path>,
    known_pid: Option<u32>,
    timeout: Duration,
) {
    let procs = list_xquartz_processes();
    let lock_owners = collect_x_lock_owners();
    let needle = auth_path.map(|p| p.to_string_lossy().into_owned());
    let mut targets = Vec::new();
    for proc in &procs {
        let by_args = needle
            .as_deref()
            .is_some_and(|needle| proc.args.contains(needle));
        let by_display = display.is_some_and(|display| {
            xquartz_display_from_args(&proc.args) == Some(display)
                || lock_owners
                    .iter()
                    .any(|(lock_display, pid)| *lock_display == display && *pid == proc.pid)
        });
        let by_known = known_pid == Some(proc.pid);
        if by_args || by_display || by_known {
            targets.push(proc.pid);
        }
    }
    terminate_xquartz_pids(&targets, timeout);
    if let Some(display) = display {
        let remaining = collect_proc_pids(&list_xquartz_processes());
        cleanup_x_display_files_if_stale(display, &remaining);
    }
}

#[cfg(target_os = "macos")]
fn terminate_xquartz_processes_for_auth(
    auth_path: &Path,
    known_pid: Option<u32>,
    timeout: Duration,
) {
    terminate_xquartz_for_session(
        display_from_xauthority_name(auth_path),
        Some(auth_path),
        known_pid,
        timeout,
    );
}

#[cfg(target_os = "macos")]
fn xquartz_system_logs(last_seconds: u32) -> String {
    let predicate =
        r#"process == "Xquartz" OR process == "X11" OR process == "X11.bin" OR process == "XQuartz""#;
    let last = format!("{last_seconds}s");
    let Ok(output) = Command::new("/usr/bin/log")
        .args([
            "show",
            "--last",
            &last,
            "--style",
            "compact",
            "--predicate",
            predicate,
        ])
        .output()
    else {
        return String::new();
    };
    if !output.status.success() {
        return String::new();
    }
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

#[cfg(target_os = "macos")]
struct ReusableXQuartz {
    display: u32,
    endpoint: X11Endpoint,
    cookie: String,
    pid: Option<u32>,
}

#[cfg(target_os = "macos")]
fn auth_dir_files(auth_dir: &Path) -> Vec<(u32, PathBuf)> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(auth_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(display) = display_from_xauthority_name(&path) else {
            continue;
        };
        out.push((display, path));
    }
    out.sort_by_key(|(display, _)| *display);
    out
}

#[cfg(target_os = "macos")]
fn find_reusable_xquartz_session(auth_dir: &Path) -> Option<ReusableXQuartz> {
    let procs = list_xquartz_processes();
    let lock_owners = collect_x_lock_owners();
    let mut auth_paths = xauthority_paths();
    for (_, path) in auth_dir_files(auth_dir) {
        if !auth_paths.contains(&path) {
            auth_paths.push(path);
        }
    }
    for display in 0u32..=255 {
        let socket = format!("/tmp/.X11-unix/X{display}");
        let Ok(meta) = fs::symlink_metadata(&socket) else {
            continue;
        };
        if !meta.file_type().is_socket() {
            continue;
        }
        let endpoint = X11Endpoint::Unix(socket);
        if !endpoint_ready(&endpoint) {
            continue;
        }
        for auth_path in &auth_paths {
            let Ok(raw) = fs::read(auth_path) else {
                continue;
            };
            if raw.len() > 1024 * 1024 {
                continue;
            }
            let Some(cookie) = parse_xauthority(&raw, display) else {
                continue;
            };
            if x11_handshake(&endpoint, &cookie).is_ok() {
                let pid = procs
                    .iter()
                    .find(|proc| {
                        xquartz_display_from_args(&proc.args) == Some(display)
                            || lock_owners
                                .iter()
                                .any(|(lock_display, lock_pid)| {
                                    *lock_display == display && *lock_pid == proc.pid
                                })
                    })
                    .map(|proc| proc.pid);
                return Some(ReusableXQuartz {
                    display,
                    endpoint,
                    cookie,
                    pid,
                });
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn validate_xquartz_socket_dir(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            let ft = meta.file_type();
            validate_x11_socket_dir_meta(
                path,
                ft.is_dir(),
                ft.is_symlink(),
                meta.uid(),
                meta.mode() & 0o7777,
            )
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(format!(
            "缺少 XQuartz 所需的 {} 目录（XQuartz 不能用普通用户身份自行创建）。修复命令：sudo mkdir -p -m 1777 {} && sudo chown root:wheel {} && sudo chmod 1777 {}；若尚未安装，请从 https://www.xquartz.org 安装并先启动一次 XQuartz。",
            path.display(),
            path.display(),
            path.display(),
            path.display()
        )),
        Err(e) => Err(format!(
            "无法检查 XQuartz 所需目录 {}：{e}。修复命令：sudo mkdir -p -m 1777 {} && sudo chown root:wheel {} && sudo chmod 1777 {}",
            path.display(),
            path.display(),
            path.display(),
            path.display()
        )),
    }
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum XQuartzProcClass {
    /// 有可连接的显示套接字，属于健康实例；不能强杀
    Healthy,
    /// 明确由 AcShell 先前启动但已无可用显示，可安全清理
    StaleManaged,
    /// 非 AcShell 启动且显示未就绪，不主动结束，返回提示
    ExternalNotReady,
}

#[cfg(target_os = "macos")]
fn classify_xquartz_proc(
    proc: &XQuartzProc,
    lock_owners: &[(u32, u32)],
    ready_displays: &[u32],
    auth_dir: &Path,
    auth_displays: &HashSet<u32>,
) -> (Option<u32>, XQuartzProcClass) {
    let display = xquartz_display_from_args(&proc.args).or_else(|| {
        lock_owners
            .iter()
            .find(|(_, pid)| *pid == proc.pid)
            .map(|(display, _)| *display)
    });
    let live = match display {
        Some(display) => ready_displays.contains(&display),
        // X11.bin 可能只带 --listenonly 启动且尚未写入锁文件映射；
        // 只要系统里有可连接的 XQuartz 显示，就不能把它当作残留进程。
        None => !ready_displays.is_empty(),
    };
    if live {
        return (display, XQuartzProcClass::Healthy);
    }
    let marker = auth_dir.to_string_lossy();
    let by_args = proc.args.contains("Xauthority-") && proc.args.contains(marker.as_ref());
    let by_display_auth = display.is_some_and(|display| auth_displays.contains(&display));
    if by_args || by_display_auth {
        (display, XQuartzProcClass::StaleManaged)
    } else {
        (display, XQuartzProcClass::ExternalNotReady)
    }
}

#[cfg(target_os = "macos")]
fn terminate_stale_xquartz(auth_dir: &Path) -> Result<(), String> {
    let lock_owners = collect_x_lock_owners();
    let mut ready_displays = Vec::new();
    for display in 0u32..=255 {
        let socket = format!("/tmp/.X11-unix/X{display}");
        if fs::symlink_metadata(&socket).is_ok() && x_display_socket_ready(display) {
            ready_displays.push(display);
        }
    }
    let auth_displays: HashSet<u32> = auth_dir_files(auth_dir)
        .into_iter()
        .map(|(display, _)| display)
        .collect();
    let procs = list_xquartz_processes();
    let mut stale_pids = Vec::new();
    let mut healthy = Vec::new();
    let mut external = Vec::new();
    for proc in &procs {
        let (display, class) = classify_xquartz_proc(
            proc,
            &lock_owners,
            &ready_displays,
            auth_dir,
            &auth_displays,
        );
        match class {
            XQuartzProcClass::Healthy => healthy.push((proc, display)),
            XQuartzProcClass::StaleManaged => stale_pids.push(proc.pid),
            XQuartzProcClass::ExternalNotReady => external.push((proc, display)),
        }
    }
    if !healthy.is_empty() {
        let list = healthy
            .iter()
            .map(|(proc, display)| {
                let where_ = display
                    .map(|display| format!("，显示 :{display}"))
                    .unwrap_or_default();
                format!("PID {} {}{}", proc.pid, proc.name, where_)
            })
            .collect::<Vec<_>>()
            .join("；");
        return Err(format!(
            "检测到正在运行的 XQuartz 实例（{list}），但无法从 XAUTHORITY、~/.Xauthority 或 AcShell 临时认证文件读取其 Cookie 进行复用；AcShell 不会强制结束已有实例，请先从菜单栏退出 XQuartz 后重试。"
        ));
    }
    if !external.is_empty() {
        let list = external
            .iter()
            .map(|(proc, display)| {
                let where_ = display
                    .map(|display| format!("，显示 :{display}"))
                    .unwrap_or_default();
                format!("PID {} {}{}", proc.pid, proc.name, where_)
            })
            .collect::<Vec<_>>()
            .join("；");
        return Err(format!(
            "检测到尚未就绪或异常的 XQuartz 进程（{list}）；AcShell 不会强制结束非 AcShell 启动的实例，请稍候重试，或先从菜单栏退出 XQuartz。"
        ));
    }
    if !stale_pids.is_empty() {
        terminate_xquartz_pids(&stale_pids, Duration::from_secs(5));
    }
    let remaining = collect_proc_pids(&list_xquartz_processes());
    for display in 0u32..=255 {
        cleanup_x_display_files_if_stale(display, &remaining);
    }
    Ok(())
}

fn linux_status(last_error: Option<String>) -> X11Status {
    let ambient = system_x11_details();
    let hint = platform_hint("system");
    match ambient {
        Some(env) => {
            let running = endpoint_ready(&env.endpoint);
            X11Status {
                platform: "linux".to_string(),
                available: running,
                running,
                managed: false,
                bundled: false,
                server_kind: "系统 X11".to_string(),
                source: "system".to_string(),
                display: env.display_label,
                endpoint: env.endpoint.label(),
                auth_file: env.auth_file.map(|p| p.display().to_string()),
                pid: None,
                can_start: false,
                can_stop: false,
                can_install: false,
                mode: mode_for_kind("system"),
                options: options_for_kind("system"),
                auto_stop: false,
                detail: if running {
                    "正在使用桌面会话的 X11 显示".to_string()
                } else {
                    last_error
                        .clone()
                        .unwrap_or_else(|| "未检测到可用的系统 X11 显示".to_string())
                },
                hint,
            }
        }
        None => X11Status {
            platform: "linux".to_string(),
            available: false,
            running: false,
            managed: false,
            bundled: false,
            server_kind: "系统 X11".to_string(),
            source: "missing".to_string(),
            display: String::new(),
            endpoint: String::new(),
            auth_file: None,
            pid: None,
            can_start: false,
            can_stop: false,
            can_install: false,
            mode: mode_for_kind("system"),
            options: options_for_kind("system"),
            auto_stop: false,
            detail: last_error.unwrap_or_else(|| "未检测到系统 X11 显示（DISPLAY 未设置或无效）".to_string()),
            hint,
        },
    }
}

struct AmbientX11 {
    display_label: String,
    endpoint: X11Endpoint,
    auth_file: Option<PathBuf>,
    cookie: String,
    screen: u32,
    display: u32,
}

fn system_x11_details() -> Option<AmbientX11> {
    let raw = std::env::var("DISPLAY").ok()?;
    let parsed = parse_display(&raw)?;
    let endpoint = resolve_endpoint(&parsed)?;
    let cookie = read_xauthority(parsed.display).unwrap_or_default();
    let auth_file = find_xauthority_file();
    Some(AmbientX11 {
        display_label: raw,
        endpoint,
        auth_file,
        cookie,
        screen: parsed.screen,
        display: parsed.display,
    })
}

pub fn ambient_session() -> Option<X11Session> {
    system_x11_session()
}

fn system_x11_session() -> Option<X11Session> {
    let details = system_x11_details()?;
    if !endpoint_ready(&details.endpoint) {
        return None;
    }
    Some(X11Session {
        display: details.display,
        screen: details.screen,
        endpoint: details.endpoint,
        cookie: details.cookie,
    })
}

fn pick_display_number() -> u32 {
    for n in 10u32..100 {
        let port = 6000u16.saturating_add(n as u16);
        let tcp_free = std::net::TcpListener::bind(("127.0.0.1", port)).is_ok();
        if tcp_free && !display_socket_or_lock_exists(n) {
            return n;
        }
    }
    10
}

fn display_socket_or_lock_exists(display: u32) -> bool {
    #[cfg(unix)]
    {
        let socket = format!("/tmp/.X11-unix/X{display}");
        let lock = format!("/tmp/.X{display}-lock");
        // 用 symlink_metadata 避免把断链等异常残留误判为空闲显示号。
        if fs::symlink_metadata(&socket).is_ok() || fs::symlink_metadata(&lock).is_ok() {
            return true;
        }
    }
    let _ = display;
    false
}

#[cfg(target_os = "macos")]
fn validate_x11_socket_dir_meta(
    path: &Path,
    is_dir: bool,
    is_symlink: bool,
    uid: u32,
    mode: u32,
) -> Result<(), String> {
    if is_symlink || !is_dir {
        return Err(format!(
            "{} 不是真实目录（可能是符号链接或普通文件）；XQuartz 要求 root 属主、权限 1777 的目录。修复命令：sudo rm -f {} && sudo mkdir -p -m 1777 {} && sudo chown root:wheel {} && sudo chmod 1777 {}",
            path.display(),
            path.display(),
            path.display(),
            path.display(),
            path.display()
        ));
    }
    if uid != 0 || mode != 0o1777 {
        return Err(format!(
            "{} 当前属主 uid={}、权限={:04o}，XQuartz 要求 root 属主且权限 1777。修复命令：sudo chown root:wheel {} && sudo chmod 1777 {}",
            path.display(),
            uid,
            mode,
            path.display(),
            path.display()
        ));
    }
    Ok(())
}

fn endpoint_ready(endpoint: &X11Endpoint) -> bool {
    match endpoint {
        #[cfg(unix)]
        X11Endpoint::Unix(path) => std::os::unix::net::UnixStream::connect(path).is_ok(),
        X11Endpoint::Tcp { host, port } => {
            let addr = format!("{host}:{port}");
            let Ok(addrs) = std::net::ToSocketAddrs::to_socket_addrs(&addr) else {
                return false;
            };
            addrs.into_iter().any(|addr| {
                std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok()
            })
        }
    }
}

/// 异步探测 X11 端点是否可连接，供 SSH 转发前检查。
pub async fn probe_endpoint(endpoint: &X11Endpoint) -> Result<(), String> {
    match endpoint {
        #[cfg(unix)]
        X11Endpoint::Unix(path) => match tokio::time::timeout(
            Duration::from_millis(500),
            tokio::net::UnixStream::connect(path),
        )
        .await
        {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(e)) => Err(format!("未检测到本机 X 服务器（{path}）：{e}")),
            Err(_) => Err(format!("连接本机 X 服务器 {path} 超时")),
        },
        X11Endpoint::Tcp { host, port } => match tokio::time::timeout(
            Duration::from_millis(500),
            tokio::net::TcpStream::connect((host.as_str(), *port)),
        )
        .await
        {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(e)) => Err(format!("无法连接本机 X 服务器 {host}:{port}：{e}")),
            Err(_) => Err(format!("连接本机 X 服务器 {host}:{port} 超时")),
        },
    }
}

pub fn client_hint() -> &'static str {
    if cfg!(target_os = "macos") {
        "请安装并启动 XQuartz（https://www.xquartz.org）。"
    } else if cfg!(windows) {
        "请确认内置 X 服务组件完整，或启动 VcXsrv、Xming 等本机 X 服务器并允许本地 TCP 连接（默认端口 6000）。"
    } else {
        "请确认本机 X11 显示已启动，且 DISPLAY / XAUTHORITY 配置正确。"
    }
}

fn read_log_tail(path: &Path) -> String {
    let Ok(raw) = fs::read_to_string(path) else {
        return String::new();
    };
    let lines: Vec<&str> = raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .collect();
    let tail = lines
        .iter()
        .rev()
        .take(4)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ");
    let mut text = tail.trim().to_string();
    if text.chars().count() > 240 {
        text = text.chars().take(240).collect::<String>() + "…";
    }
    text
}

fn read_log_full(path: &Path) -> String {
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    let raw = String::from_utf8_lossy(&bytes);
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    const MAX: usize = 64 * 1024;
    if trimmed.len() <= MAX {
        return trimmed.to_string();
    }
    let mut start = trimmed.len() - MAX;
    while start < trimmed.len() && !trimmed.is_char_boundary(start) {
        start += 1;
    }
    format!("（日志过长，仅显示最后 64 KB）\n{}", &trimmed[start..])
}

fn append_status_report(out: &mut String, status: &X11Status) {
    out.push_str("\n--- 当前状态 ---\n");
    let state = if status.running {
        "运行中"
    } else if status.available {
        "未启动"
    } else {
        "不可用"
    };
    out.push_str(&format!("运行状态：{state}\n"));
    out.push_str(&format!(
        "服务组件：{}（来源：{}，内置：{}）\n",
        if status.server_kind.is_empty() {
            "—"
        } else {
            &status.server_kind
        },
        if status.source.is_empty() {
            "—"
        } else {
            &status.source
        },
        if status.bundled { "是" } else { "否" }
    ));
    if !status.display.is_empty() {
        out.push_str(&format!("显示号：{}\n", status.display));
    }
    if !status.endpoint.is_empty() {
        out.push_str(&format!("连接端点：{}\n", status.endpoint));
    }
    if !status.mode.is_empty() {
        out.push_str(&format!("运行模式：{}\n", status.mode));
    }
    if let Some(pid) = status.pid {
        out.push_str(&format!("进程 PID：{pid}\n"));
    }
    if !status.options.is_empty() {
        out.push_str(&format!("启动参数：{}\n", status.options.join("、")));
    }
    if !status.detail.is_empty() {
        out.push_str(&format!("详情：{}\n", status.detail));
    }
    if !status.hint.is_empty() {
        out.push_str(&format!("提示：{}\n", status.hint));
    }
}

fn x11_handshake_io<S: std::io::Read + std::io::Write>(
    stream: &mut S,
    req: &[u8],
) -> Result<(), String> {
    stream
        .write_all(req)
        .map_err(|e| format!("发送 X11 握手请求失败：{e}"))?;
    stream
        .flush()
        .map_err(|e| format!("发送 X11 握手请求失败：{e}"))?;
    let mut head = [0u8; 8];
    stream
        .read_exact(&mut head)
        .map_err(|e| format!("读取 X11 握手响应失败：{e}"))?;
    let status = head[0];
    let reason_len = head[1] as usize;
    if status == 1 {
        return Ok(());
    }
    let mut reason = vec![0u8; reason_len.min(1024)];
    if !reason.is_empty() {
        let _ = stream.read_exact(&mut reason);
    }
    let reason_text = String::from_utf8_lossy(&reason).trim().to_string();
    if reason_text.is_empty() {
        Err(format!("X 服务器拒绝连接（状态码 {status}）"))
    } else {
        Err(format!(
            "X 服务器拒绝连接（状态码 {status}）：{reason_text}"
        ))
    }
}

fn x11_handshake(endpoint: &X11Endpoint, cookie_hex: &str) -> Result<(), String> {
    let name = b"MIT-MAGIC-COOKIE-1";
    let cookie = cookie_bytes(cookie_hex);
    let mut req = Vec::with_capacity(48);
    req.push(0x6c); // little-endian byte order
    req.push(0);
    req.extend_from_slice(&11u16.to_le_bytes());
    req.extend_from_slice(&0u16.to_le_bytes());
    req.extend_from_slice(&(name.len() as u16).to_le_bytes());
    req.extend_from_slice(&(cookie.len() as u16).to_le_bytes());
    req.extend_from_slice(&0u16.to_le_bytes());
    req.extend_from_slice(name);
    while req.len() % 4 != 0 {
        req.push(0);
    }
    req.extend_from_slice(&cookie);

    match endpoint {
        #[cfg(unix)]
        X11Endpoint::Unix(path) => {
            let mut stream = std::os::unix::net::UnixStream::connect(path)
                .map_err(|e| format!("无法连接 {path}：{e}"))?;
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
            x11_handshake_io(&mut stream, &req)
        }
        X11Endpoint::Tcp { host, port } => {
            let addr_str = format!("{host}:{port}");
            let addrs: Vec<_> = std::net::ToSocketAddrs::to_socket_addrs(&addr_str)
                .map_err(|e| format!("解析地址 {addr_str} 失败：{e}"))?
                .collect();
            let mut last_err = format!("未解析到地址 {addr_str}");
            for addr in addrs {
                match std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)) {
                    Ok(mut stream) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                        return x11_handshake_io(&mut stream, &req);
                    }
                    Err(e) => last_err = format!("无法连接 {addr_str}：{e}"),
                }
            }
            Err(last_err)
        }
    }
}

// ---------- DISPLAY 解析与 Xauthority ----------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisplayInfo {
    /// None 表示本机 Unix socket；Some 表示通过 TCP 连接该主机。
    pub host: Option<String>,
    pub display: u32,
    pub screen: u32,
}

pub fn parse_display(raw: &str) -> Option<DisplayInfo> {
    let mut s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let mut force_tcp = false;
    if let Some(rest) = s.strip_prefix("tcp/") {
        s = rest;
        force_tcp = true;
    } else if let Some(rest) = s.strip_prefix("unix/") {
        s = rest;
    }
    let colon = s.rfind(':')?;
    let host_part = &s[..colon];
    let rest = &s[colon + 1..];
    let (num_part, screen_part) = match rest.split_once('.') {
        Some((num, screen)) => (num, screen),
        None => (rest, "0"),
    };
    let display = num_part.parse::<u32>().ok()?;
    let screen = if screen_part.is_empty() {
        0
    } else {
        screen_part.parse::<u32>().ok()?
    };
    let host = if force_tcp {
        if host_part.is_empty() {
            Some("127.0.0.1".to_string())
        } else {
            Some(host_part.to_string())
        }
    } else if host_part.is_empty() || host_part.eq_ignore_ascii_case("unix") {
        None
    } else {
        Some(host_part.to_string())
    };
    Some(DisplayInfo {
        host,
        display,
        screen,
    })
}

pub fn resolve_endpoint(display: &DisplayInfo) -> Option<X11Endpoint> {
    let port = 6000u16.checked_add(u16::try_from(display.display).ok()?)?;
    if let Some(host) = &display.host {
        let host = host.trim_matches(|c| c == '[' || c == ']').to_string();
        return Some(X11Endpoint::Tcp { host, port });
    }
    #[cfg(unix)]
    {
        Some(X11Endpoint::Unix(format!(
            "/tmp/.X11-unix/X{}",
            display.display
        )))
    }
    #[cfg(windows)]
    {
        Some(X11Endpoint::Tcp {
            host: "127.0.0.1".to_string(),
            port,
        })
    }
}

fn xauthority_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(value) = std::env::var_os("XAUTHORITY") {
        if !value.is_empty() {
            paths.push(PathBuf::from(value));
        }
    }
    if let Some(home) = dirs::home_dir() {
        for name in [".Xauthority", "Xauthority"] {
            let cand = home.join(name);
            if !paths.contains(&cand) {
                paths.push(cand);
            }
        }
    }
    paths
}

fn find_xauthority_file() -> Option<PathBuf> {
    xauthority_paths().into_iter().find(|p| p.is_file())
}

fn read_xauthority(display: u32) -> Option<String> {
    xauthority_paths().iter().find_map(|path| {
        let raw = fs::read(path).ok()?;
        parse_xauthority(&raw, display)
    })
}

fn read_auth_u16(buf: &[u8], i: &mut usize) -> Option<u16> {
    let end = i.checked_add(2)?;
    if end > buf.len() {
        return None;
    }
    let v = u16::from_be_bytes([buf[*i], buf[*i + 1]]);
    *i = end;
    Some(v)
}

fn read_auth_field(buf: &[u8], i: &mut usize) -> Option<Vec<u8>> {
    let len = read_auth_u16(buf, i)? as usize;
    let end = i.checked_add(len)?;
    if end > buf.len() {
        return None;
    }
    let out = buf[*i..end].to_vec();
    *i = end;
    Some(out)
}

/// 解析 Xauthority：大端长度前缀的条目列表。
pub fn parse_xauthority(raw: &[u8], display: u32) -> Option<String> {
    let mut i = 0usize;
    let mut fallback = None;
    while i < raw.len() {
        let _family = read_auth_u16(raw, &mut i)?;
        let _addr = read_auth_field(raw, &mut i)?;
        let number = read_auth_field(raw, &mut i)?;
        let name = read_auth_field(raw, &mut i)?;
        let data = read_auth_field(raw, &mut i)?;

        if name == b"MIT-MAGIC-COOKIE-1" {
            let hex = data.iter().map(|b| format!("{b:02x}")).collect::<String>();
            if number == display.to_string().as_bytes() {
                return Some(hex);
            }
            if fallback.is_none() || number.is_empty() {
                fallback = Some(hex);
            }
        }
    }
    fallback
}

fn new_cookie_hex() -> String {
    let id = uuid::Uuid::new_v4();
    id.as_simple().to_string()
}

fn cookie_bytes(cookie_hex: &str) -> Vec<u8> {
    let bytes = cookie_hex.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i + 1 < bytes.len() {
        let hi = (bytes[i] as char).to_digit(16);
        let lo = (bytes[i + 1] as char).to_digit(16);
        if let (Some(hi), Some(lo)) = (hi, lo) {
            out.push(((hi << 4) | lo) as u8);
        }
        i += 2;
    }
    out
}

fn write_authority(path: &Path, display: u32, cookie_hex: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut out = Vec::new();
    // FamilyWild：任意主机都可用；number 填 display，Xlib 也会按显示号匹配。
    out.extend_from_slice(&65535u16.to_be_bytes());
    out.extend_from_slice(&0u16.to_be_bytes()); // 地址为空
    let number = display.to_string();
    out.extend_from_slice(&(number.len() as u16).to_be_bytes());
    out.extend_from_slice(number.as_bytes());
    let name = b"MIT-MAGIC-COOKIE-1";
    out.extend_from_slice(&(name.len() as u16).to_be_bytes());
    out.extend_from_slice(name);
    let data = cookie_bytes(cookie_hex);
    out.extend_from_slice(&(data.len() as u16).to_be_bytes());
    out.extend_from_slice(&data);
    fs::write(path, out)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub fn x11_status(app: AppHandle, state: State<'_, AppState>) -> X11Status {
    let service = state.x11.clone();
    let status = service.lock().unwrap().status(&app);
    status
}

#[tauri::command]
pub async fn x11_start(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<X11Status, String> {
    let service = state.x11.clone();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut guard = service.lock().unwrap();
        guard.start(&handle)
    })
    .await
    .map_err(|e| format!("启动 X 服务器失败：{e}"))?;
    if let Ok(status) = &result {
        let _ = app.emit(X11_STATUS_EVENT, status);
    }
    result
}

#[tauri::command]
pub async fn x11_stop(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<X11Status, String> {
    let service = state.x11.clone();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut guard = service.lock().unwrap();
        guard.stop(&handle)
    })
    .await
    .map_err(|e| format!("停止 X 服务器失败：{e}"))?;
    if let Ok(status) = &result {
        let _ = app.emit(X11_STATUS_EVENT, status);
    }
    result
}

#[tauri::command]
pub async fn x11_install_xquartz(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<X11Status, String> {
    let service = state.x11.clone();
    let handle = app.clone();
    let install = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            install_bundled_xquartz(&handle)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = &handle;
            Err("只有 macOS 支持安装内置 XQuartz。".to_string())
        }
    })
    .await
    .map_err(|e| format!("安装内置 XQuartz 任务失败：{e}"))?;
    install?;
    let status = {
        let mut guard = service.lock().unwrap();
        guard.last_error = None;
        guard.status(&app)
    };
    let _ = app.emit(X11_STATUS_EVENT, &status);
    Ok(status)
}

#[tauri::command]
pub async fn x11_test(app: AppHandle, state: State<'_, AppState>) -> Result<X11TestResult, String> {
    let service = state.x11.clone();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut guard = service.lock().unwrap();
        guard.test_start(&handle)
    })
    .await
    .unwrap_or_else(|e| X11TestResult {
        ok: false,
        status: X11Status::default(),
        output: format!("X 服务测试任务失败：{e}"),
    });
    let _ = app.emit(X11_STATUS_EVENT, &result.status);
    Ok(result)
}

/// 供 terminal_open 自动确保 X 服务器运行并返回最新状态（用于事件推送）。
pub async fn acquire_for_session(
    service: &Arc<std::sync::Mutex<X11Service>>,
    app: &AppHandle,
    term_id: &str,
) -> Result<(X11Session, X11Status), (String, X11Status)> {
    let svc = service.clone();
    let handle = app.clone();
    let tid = term_id.to_string();
    let app_for_emit = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut guard = svc.lock().unwrap();
        guard.acquire(&handle, &tid)
    })
    .await
    .unwrap_or_else(|e| {
        Err((
            format!("X 服务器启动任务失败：{e}"),
            X11Status::default(),
        ))
    });
    match &result {
        Ok((_, status)) | Err((_, status)) => {
            let _ = app_for_emit.emit(X11_STATUS_EVENT, status);
        }
    }
    result
}

pub async fn release_for_session(
    service: &Arc<std::sync::Mutex<X11Service>>,
    app: &AppHandle,
    term_id: &str,
) {
    let svc = service.clone();
    let handle = app.clone();
    let tid = term_id.to_string();
    let app_for_emit = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut guard = svc.lock().unwrap();
        guard.release(&handle, &tid)
    })
    .await
    .ok()
    .flatten();
    if let Some(status) = result {
        let _ = app_for_emit.emit(X11_STATUS_EVENT, status);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_common_display_forms() {
        let local = parse_display(":0").unwrap();
        assert_eq!(local.host, None);
        assert_eq!(local.display, 0);
        assert_eq!(local.screen, 0);

        let with_screen = parse_display(":1.2").unwrap();
        assert_eq!(with_screen.host, None);
        assert_eq!(with_screen.display, 1);
        assert_eq!(with_screen.screen, 2);

        let unix = parse_display("unix:0").unwrap();
        assert_eq!(unix.host, None);

        let tcp = parse_display("localhost:10.0").unwrap();
        assert_eq!(tcp.host.as_deref(), Some("localhost"));
        assert_eq!(tcp.display, 10);
        assert_eq!(tcp.screen, 0);

        let ipv6 = parse_display("[::1]:0.0").unwrap();
        assert_eq!(ipv6.host.as_deref(), Some("[::1]"));
        assert_eq!(ipv6.display, 0);

        assert!(parse_display("").is_none());
        assert!(parse_display("localhost").is_none());
    }

    #[test]
    fn resolves_tcp_endpoint_for_remote_host() {
        let d = parse_display("127.0.0.1:0.0").unwrap();
        assert_eq!(
            resolve_endpoint(&d),
            Some(X11Endpoint::Tcp {
                host: "127.0.0.1".to_string(),
                port: 6000,
            })
        );
        let d = parse_display("localhost:2").unwrap();
        assert_eq!(
            resolve_endpoint(&d),
            Some(X11Endpoint::Tcp {
                host: "localhost".to_string(),
                port: 6002,
            })
        );
    }

    fn auth_entry(number: &str, name: &str, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let push_u16 = |out: &mut Vec<u8>, v: u16| out.extend_from_slice(&v.to_be_bytes());
        let push_field = |out: &mut Vec<u8>, field: &[u8]| {
            push_u16(out, field.len() as u16);
            out.extend_from_slice(field);
        };
        push_u16(&mut out, 256);
        push_field(&mut out, b"");
        push_field(&mut out, number.as_bytes());
        push_field(&mut out, name.as_bytes());
        push_field(&mut out, data);
        out
    }

    #[test]
    fn picks_cookie_matching_display_and_falls_back() {
        let mut raw = auth_entry("10", "MIT-MAGIC-COOKIE-1", &[0xaa, 0xbb]);
        raw.extend(auth_entry("0", "MIT-MAGIC-COOKIE-1", &[0x01, 0x02]));

        assert_eq!(parse_xauthority(&raw, 0).as_deref(), Some("0102"));
        assert_eq!(parse_xauthority(&raw, 99).as_deref(), Some("aabb"));
        let other = auth_entry("0", "XDM-AUTHORIZATION-1", &[0x01]);
        assert_eq!(parse_xauthority(&other, 0), None);
        assert_eq!(parse_xauthority(&raw[..3], 0), None);
    }

    #[test]
    fn writes_and_reads_generated_authority() {
        let dir = std::env::temp_dir().join(format!("acshell-x11-{}", uuid::Uuid::new_v4()));
        let path = dir.join("Xauthority-10");
        let cookie = "00112233445566778899aabbccddeeff";
        write_authority(&path, 10, cookie).unwrap();
        let raw = fs::read(&path).unwrap();
        assert_eq!(parse_xauthority(&raw, 10).as_deref(), Some(cookie));
        // 任意 display 也能通过 FamilyWild fallback 拿到唯一 Cookie
        assert_eq!(parse_xauthority(&raw, 99).as_deref(), Some(cookie));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn prepares_lavapipe_manifest_with_absolute_library_path() {
        let dir = std::env::temp_dir().join(format!("acshell-lvp-{}", uuid::Uuid::new_v4()));
        let lav = dir.join("lavapipe");
        fs::create_dir_all(&lav).unwrap();
        let manifest = lav.join("lvp_icd.x86_64.json");
        let library = lav.join("vulkan_lvp.dll");
        fs::write(
            &manifest,
            r#"{"ICD":{"api_version":"1.4.363","library_arch":"64","library_path":".\\vulkan_lvp.dll"},"file_format_version":"1.0.1"}"#,
        )
        .unwrap();
        fs::write(&library, b"dummy").unwrap();

        let detected = lavapipe_manifest_for(&dir.join("yserver.exe"));
        assert_eq!(detected.as_deref(), Some(manifest.as_path()));

        let out_dir = dir.join("runtime");
        let runtime = create_lavapipe_runtime_manifest(&out_dir, 10, &manifest).unwrap();
        let parsed: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&runtime).unwrap()).unwrap();
        assert_eq!(
            parsed["ICD"]["library_path"].as_str(),
            Some(library.to_string_lossy().as_ref())
        );
        assert_eq!(parsed["ICD"]["api_version"].as_str(), Some("1.4.363"));
        assert_eq!(runtime.file_name().unwrap(), "lavapipe-10.json");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn x11_handshake_accepts_valid_cookie_and_reports_rejection() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for status in [1u8, 0u8] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut head = [0u8; 12];
                stream.read_exact(&mut head).unwrap();
                // 客户端声明小端字节序（'l'），长度字段按小端解析
                assert_eq!(head[0], b'l');
                let name_len = u16::from_le_bytes([head[6], head[7]]) as usize;
                let data_len = u16::from_le_bytes([head[8], head[9]]) as usize;
                let padded_name = (name_len + 3) & !3;
                let padded_data = (data_len + 3) & !3;
                let mut rest = vec![0u8; padded_name + padded_data];
                stream.read_exact(&mut rest).unwrap();
                if status == 1 {
                    let mut ok = [0u8; 8];
                    ok[0] = 1;
                    stream.write_all(&ok).unwrap();
                } else {
                    let reason = b"bad cookie";
                    let mut out = vec![0u8; 8 + reason.len()];
                    out[0] = 0;
                    out[1] = reason.len() as u8;
                    out[8..].copy_from_slice(reason);
                    stream.write_all(&out).unwrap();
                }
            }
        });

        let endpoint = X11Endpoint::Tcp {
            host: "127.0.0.1".to_string(),
            port,
        };
        let cookie = "00112233445566778899aabbccddeeff";
        x11_handshake(&endpoint, cookie).unwrap();
        let err = x11_handshake(&endpoint, cookie).unwrap_err();
        assert!(err.contains("bad cookie"), "{err}");
        server.join().unwrap();
    }

    #[test]
    fn xkb_root_stays_relative_for_unicode_install_paths() {
        let dir = std::env::temp_dir().join(format!("acshell-中文路径-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("xkb")).unwrap();
        assert_eq!(relative_xkb_root(&dir), Some("xkb"));
        assert!(relative_xkb_root(&dir.join("missing")).is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn start_timeouts_allow_for_xquartz_bootstrap_and_lavapipe() {
        assert!(xserver_start_timeout("XQuartz") >= Duration::from_secs(20));
        assert!(xserver_start_timeout("yserver") >= Duration::from_secs(20));
        assert_eq!(xserver_start_timeout("VcXsrv"), Duration::from_secs(10));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn validates_x11_socket_dir_owner_and_mode() {
        let path = Path::new("/tmp/.X11-unix");
        assert!(validate_x11_socket_dir_meta(path, true, false, 0, 0o1777).is_ok());
        assert!(validate_x11_socket_dir_meta(path, true, false, 501, 0o1777).is_err());
        assert!(validate_x11_socket_dir_meta(path, true, false, 0, 0o755).is_err());
        assert!(validate_x11_socket_dir_meta(path, true, false, 0, 0o777).is_err());
        assert!(validate_x11_socket_dir_meta(path, false, true, 0, 0o1777).is_err());
        assert!(validate_x11_socket_dir_meta(path, false, false, 0, 0o1777).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn parses_xquartz_processes_and_display_numbers() {
        let output = concat!(
            "    1 launchd    /sbin/launchd\n",
            "  123 Xquartz    /opt/X11/bin/Xquartz :10 -auth /tmp/a -nolisten tcp -noreset\n",
            "  456 X11.bin    /Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin :0 -auth /Users/me/.Xauthority\n",
            "  789 grep       grep xquartz\n",
        );
        let procs: Vec<XQuartzProc> = parse_ps_processes(output)
            .into_iter()
            .filter(|proc| is_xquartz_process_name(&proc.name))
            .collect();
        assert_eq!(procs.len(), 2);
        assert_eq!(procs[0].pid, 123);
        assert_eq!(xquartz_display_from_args(&procs[0].args), Some(10));
        assert_eq!(procs[1].pid, 456);
        assert_eq!(xquartz_display_from_args(&procs[1].args), Some(0));
        assert_eq!(
            xquartz_display_from_args("/opt/X11/bin/Xquartz --listenonly"),
            None
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn parses_xquartz_lock_pid_and_auth_display_names() {
        assert_eq!(parse_x_display_lock_pid("       123\n"), Some(123));
        assert_eq!(parse_x_display_lock_pid("0\n"), None);
        assert_eq!(parse_x_display_lock_pid("not-a-pid"), None);
        assert_eq!(
            display_from_xauthority_name(Path::new(
                "/Users/me/Library/Application Support/AcShell/x11/Xauthority-42"
            )),
            Some(42)
        );
        assert_eq!(
            display_from_xauthority_name(Path::new("/tmp/Xauthority")),
            None
        );
        assert_eq!(
            display_from_xauthority_name(Path::new("/tmp/Xauthority-x")),
            None
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn classifies_healthy_stale_and_external_xquartz_processes() {
        let auth_dir = Path::new("/Users/me/Library/Application Support/AcShell/x11");
        let lock_owners = vec![(0u32, 456u32), (12u32, 777u32)];

        // X11.bin 只带 --listenonly，显示号只能从锁文件 PID 反查；套接字可用即健康。
        let no_display_arg = XQuartzProc {
            pid: 456,
            name: "X11.bin".into(),
            args: "/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin --listenonly".into(),
        };
        assert_eq!(
            classify_xquartz_proc(
                &no_display_arg,
                &lock_owners,
                &[0],
                auth_dir,
                &HashSet::new()
            ),
            (Some(0), XQuartzProcClass::Healthy)
        );

        // 无显示号参数、也未匹配锁文件，但只要存在可用显示就不应被判为残留。
        let unknown = XQuartzProc {
            pid: 999,
            name: "X11.bin".into(),
            args: "/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin --listenonly".into(),
        };
        assert_eq!(
            classify_xquartz_proc(&unknown, &lock_owners, &[0], auth_dir, &HashSet::new()),
            (None, XQuartzProcClass::Healthy)
        );

        // 认证路径位于 AcShell 数据目录且显示已不可用：可安全清理。
        let managed = XQuartzProc {
            pid: 321,
            name: "Xquartz".into(),
            args: "/opt/X11/bin/Xquartz :10 -auth /Users/me/Library/Application Support/AcShell/x11/Xauthority-10".into(),
        };
        assert_eq!(
            classify_xquartz_proc(&managed, &lock_owners, &[0], auth_dir, &HashSet::new()),
            (Some(10), XQuartzProcClass::StaleManaged)
        );

        // stub 已消失，仅剩锁文件对应的 X11.bin；该显示号有 AcShell 临时认证文件，按受管残留清理。
        let orphan = XQuartzProc {
            pid: 777,
            name: "X11.bin".into(),
            args: "/Applications/Utilities/XQuartz.app/Contents/MacOS/X11.bin --listenonly".into(),
        };
        let auth_displays = HashSet::from([12u32]);
        assert_eq!(
            classify_xquartz_proc(&orphan, &lock_owners, &[], auth_dir, &auth_displays),
            (Some(12), XQuartzProcClass::StaleManaged)
        );

        // 外部 XQuartz 且显示未就绪：不主动结束。
        let external = XQuartzProc {
            pid: 654,
            name: "Xquartz".into(),
            args: "/opt/X11/bin/Xquartz :20 -auth /tmp/Xauthority-external".into(),
        };
        assert_eq!(
            classify_xquartz_proc(&external, &lock_owners, &[], auth_dir, &auth_displays),
            (Some(20), XQuartzProcClass::ExternalNotReady)
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn cleans_stale_display_lock_and_socket_only_when_unused() {
        use std::os::unix::fs::FileTypeExt;
        // Unix 套接字路径受 SUN_LEN 限制，测试使用 /tmp 下的短目录。
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let root = PathBuf::from(format!("/tmp/acshell-x11-clean-{}", &suffix[..8]));
        fs::create_dir_all(&root).unwrap();

        let setup = |name: &str, pid: &str| {
            let dir = root.join(name);
            fs::create_dir_all(&dir).unwrap();
            let lock = dir.join(".X10-lock");
            let socket = dir.join("X10");
            fs::write(&lock, format!("{pid:>10}\n")).unwrap();
            let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
            drop(listener);
            assert!(fs::symlink_metadata(&socket).unwrap().file_type().is_socket());
            (lock, socket)
        };

        // 套接字不可连接、锁 PID 已不属于存活进程：清理两个残留文件。
        let (lock, socket) = setup("stale", "123");
        cleanup_x_display_paths(&lock, &socket, false, &HashSet::new());
        assert!(!lock.exists());
        assert!(!socket.exists());

        // 锁 PID 仍对应存活进程：保留锁与套接字。
        let (lock, socket) = setup("live", "456");
        cleanup_x_display_paths(&lock, &socket, false, &HashSet::from([456u32]));
        assert!(lock.exists());
        assert!(socket.exists());

        // 套接字仍可连接：无论锁内容如何都不清理。
        let (lock, socket) = setup("ready", "789");
        cleanup_x_display_paths(&lock, &socket, true, &HashSet::new());
        assert!(lock.exists());
        assert!(socket.exists());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn documents_yserver_tcp_listener_and_localhost_connection() {
        let options = options_for_kind("yserver").join("、");
        assert!(options.contains("TCP 监听"));
        assert!(!options.contains("回环"));
        let hint = platform_hint("yserver");
        assert!(hint.contains("127.0.0.1"));
        assert!(hint.contains("专用网络"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn quotes_xquartz_installer_paths_for_shell_and_applescript() {
        assert_eq!(
            shell_single_quote("/Applications/Ac Shell.app/x'1.pkg"),
            "'/Applications/Ac Shell.app/x'\\''1.pkg'"
        );
        assert_eq!(
            applescript_escape("do shell script \"a\\b\""),
            "do shell script \\\"a\\\\b\\\""
        );
    }
}
