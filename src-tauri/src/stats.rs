//! 客户端资源使用统计：主程序（含内嵌 SSH / VNC / SFTP）加上 RDP 引擎子进程的
//! CPU / 内存占用，以及系统网络实时吞吐。

use std::time::Instant;

use serde::Serialize;
use sysinfo::{Networks, Pid, ProcessRefreshKind, ProcessesToUpdate, System};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClientStats {
    /// 主程序 + RDP 引擎进程的 CPU 占用（百分比，可能超过 100 表示占满多核）
    pub process_cpu: f32,
    /// 主程序 + RDP 引擎进程的常驻内存（MB）
    pub process_mem_mb: u64,
    /// 整机 CPU 占用（百分比）
    pub system_cpu: f32,
    pub system_mem_used_mb: u64,
    pub system_mem_total_mb: u64,
    /// 系统网络实时吞吐（字节 / 秒）
    pub net_rx_bps: f64,
    pub net_tx_bps: f64,
}

/// 需要跨两次采样保留的 sysinfo 状态（CPU / 网络都是基于差值的）。
pub struct StatsMonitor {
    system: System,
    networks: Networks,
    last: Instant,
}

impl StatsMonitor {
    pub fn new() -> Self {
        let mut system = System::new();
        // 先取一次基准，后续 refresh 才能算出 CPU 占用
        system.refresh_cpu_usage();
        system.refresh_memory();
        let networks = Networks::new_with_refreshed_list();
        Self {
            system,
            networks,
            last: Instant::now(),
        }
    }

    pub fn sample(&mut self, pids: &[u32]) -> ClientStats {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last).as_secs_f64().max(0.05);
        self.last = now;

        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        self.networks.refresh(true);

        // Networks::received()/transmitted() 是「上次 refresh 以来」的字节数
        let (rx, tx) = self
            .networks
            .values()
            .fold((0u64, 0u64), |(rx, tx), net| {
                (rx.saturating_add(net.received()), tx.saturating_add(net.transmitted()))
            });

        let targets: Vec<Pid> = pids.iter().map(|p| Pid::from_u32(*p)).collect();
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&targets),
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        let mut process_cpu = 0.0f32;
        let mut process_mem = 0u64;
        for pid in &targets {
            if let Some(proc_) = self.system.process(*pid) {
                process_cpu += proc_.cpu_usage();
                process_mem = process_mem.saturating_add(proc_.memory());
            }
        }

        let total_mem = self.system.total_memory();
        ClientStats {
            process_cpu,
            process_mem_mb: process_mem / (1024 * 1024),
            system_cpu: self.system.global_cpu_usage(),
            system_mem_used_mb: self.system.used_memory() / (1024 * 1024),
            system_mem_total_mb: total_mem / (1024 * 1024),
            net_rx_bps: rx as f64 / elapsed,
            net_tx_bps: tx as f64 / elapsed,
        }
    }
}
