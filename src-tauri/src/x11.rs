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
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(active) = self.active.take() {
            active.cleanup_files();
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
                .map(|active| active.auto_stop)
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
                managed: true,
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
                can_stop: true,
                mode: active.mode.clone(),
                options: active.options.clone(),
                auto_stop: active.auto_stop,
                detail: "X 服务器运行中".to_string(),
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
                mode: mode_for_kind(&plan.kind),
                options: options_for_kind(&plan.kind),
                auto_stop: false,
                detail: self
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "X 服务器未启动".to_string()),
                hint: platform_hint(&plan.kind),
            },
            None => X11Status {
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
                mode: String::new(),
                options: Vec::new(),
                auto_stop: false,
                detail: self
                    .last_error
                    .clone()
                    .unwrap_or_else(|| missing_detail().to_string()),
                hint: missing_hint().to_string(),
            },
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
            for rel in [
                "xserver/macos/XQuartz.app/Contents/MacOS/Xquartz",
                "xserver/macos/bin/XQuartz",
                "xserver/macos/XQuartz",
            ] {
                let cand = root.join(rel);
                diag.push(format!(
                    "检查 {}：{}",
                    cand.display(),
                    if cand.is_file() { "存在" } else { "不存在" }
                ));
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
                let msg = format!("{}。{}", missing_detail(), missing_hint());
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
                diag.push(format!("XKB 目录：{}（存在={}）", xkb.display(), xkb.is_dir()));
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

        #[cfg(target_os = "macos")]
        if plan.kind == "XQuartz" {
            let _ = fs::create_dir_all("/tmp/.X11-unix");
        }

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
            out.push_str("说明：测试启动的 X 服务会保持运行，可供 X11 转发会话直接使用。\n");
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
        self.users.clear();
        let active = self.active.take();
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(active) = active {
            active.cleanup_files();
        }
        self.last_error = None;
        self.last_diagnostics.clear();
        Ok(self.status(app))
    }

    fn reap_lost(&mut self, _app: &AppHandle) {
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
                active.cleanup_files();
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
        items.push("仅本机回环 TCP".to_string());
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
        "内置 yserver：优先使用硬件 Vulkan，驱动不兼容时自动回退到内置软件渲染；首次启动时 Windows 防火墙可能弹出网络授权提示，允许本机回环访问即可。".to_string()
    } else if kind == "XQuartz" {
        "使用本机 XQuartz；远端图形窗口会作为 XQuartz 窗口显示在桌面上。".to_string()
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
        "未检测到 XQuartz（/opt/X11/bin/Xquartz）"
    } else if cfg!(windows) {
        "未找到内置 X 服务器组件（yserver）"
    } else {
        "未检测到可用的系统 X11 显示"
    }
}

fn missing_hint() -> &'static str {
    if cfg!(target_os = "macos") {
        "请安装 XQuartz（https://www.xquartz.org）后重试；安装完成后可在终端 X11 标识中手动启动。"
    } else if cfg!(windows) {
        "请重新安装 AcShell 以恢复内置 X 服务器组件，或安装 VcXsrv / Xming 作为替代。"
    } else {
        "请确认当前处于图形桌面会话，并已设置 DISPLAY（X11 或 XWayland）。"
    }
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
            for rel in [
                "xserver/macos/XQuartz.app/Contents/MacOS/Xquartz",
                "xserver/macos/bin/Xquartz",
                "xserver/macos/Xquartz",
            ] {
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
            let xkb = parent.join("xkb");
            if xkb.is_dir() {
                cmd.env("XKB_CONFIG_ROOT", xkb);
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
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut ready = false;
    while Instant::now() < deadline {
        if endpoint_ready(endpoint) {
            ready = true;
            break;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let log_tail = read_log_tail(log_path);
                let msg = if log_tail.is_empty() {
                    format!("X 服务器启动后立即退出（{status}）")
                } else {
                    format!("X 服务器启动失败（{status}）：{log_tail}")
                };
                return Err(msg);
            }
            Ok(None) => {}
            Err(e) => {
                let msg = format!("检查 X 服务器进程失败：{e}");
                let _ = child.kill();
                let _ = child.wait();
                return Err(msg);
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if !ready {
        let log_tail = read_log_tail(log_path);
        let msg = if log_tail.is_empty() {
            format!("等待 {} 启动超时（{}）", plan.kind, endpoint.label())
        } else {
            format!(
                "等待 {} 启动超时（{}）：{log_tail}",
                plan.kind,
                endpoint.label()
            )
        };
        let _ = child.kill();
        let _ = child.wait();
        return Err(msg);
    }
    Ok(child)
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
        let sock_free = if cfg!(unix) {
            !Path::new(&format!("/tmp/.X11-unix/X{n}")).exists()
        } else {
            true
        };
        if tcp_free && sock_free {
            return n;
        }
    }
    10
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
}
