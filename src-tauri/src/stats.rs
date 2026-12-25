//! 客户端资源使用统计：主程序（含内嵌 SSH / VNC / SFTP）加上 RDP 引擎子进程的
//! CPU / 内存占用，系统网络实时吞吐，以及系统磁盘占用。

use std::collections::HashSet;
use std::time::Instant;

use serde::Serialize;
use sysinfo::{Disk, Disks, Networks, Pid, ProcessRefreshKind, ProcessesToUpdate, System};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DiskStats {
    /// 挂载点（Unix 如 /、/Volumes/Data，Windows 如 C:\）
    pub mount: String,
    pub used_mb: u64,
    pub total_mb: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClientStats {
    /// 主程序 + RDP 引擎进程的 CPU 占用（占整机 CPU 的百分比，0–100）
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
    /// 可用磁盘占用列表，系统盘排在第一位
    pub disks: Vec<DiskStats>,
    /// 是否为 SSH 远端服务器数据（false 表示本机）
    pub remote: bool,
}

/// 是否属于系统内部挂载点（避免把 APFS 系统卷、snap 等误当作独立磁盘）。
#[cfg(target_os = "macos")]
fn is_pseudo_mount(mount: &str) -> bool {
    mount.starts_with("/System/Volumes")
        || mount.starts_with("/private/var/vm")
        || mount.starts_with("/dev")
        || mount.starts_with("/Library/Developer/CoreSimulator")
}

#[cfg(target_os = "linux")]
fn is_pseudo_mount(mount: &str) -> bool {
    mount.starts_with("/snap")
        || mount.starts_with("/var/lib/docker")
        || mount.starts_with("/var/lib/containers")
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn is_pseudo_mount(_mount: &str) -> bool {
    false
}

/// 汇总当前可用的本地磁盘，系统盘优先，其余按挂载点排序。
pub(crate) fn collect_disks(disks: &Disks) -> Vec<DiskStats> {
    let mut list: Vec<DiskStats> = Vec::new();
    for disk in disks.list() {
        let total = disk.total_space();
        if total == 0 {
            continue;
        }
        let mount = disk.mount_point().to_string_lossy().into_owned();
        if is_pseudo_mount(&mount) {
            continue;
        }
        if list.iter().any(|d| d.mount == mount) {
            continue;
        }
        let used = total.saturating_sub(disk.available_space());
        list.push(DiskStats {
            mount,
            used_mb: used / (1024 * 1024),
            total_mb: total / (1024 * 1024),
        });
    }

    if let Some(primary) = system_disk(disks).map(|d| d.mount_point().to_string_lossy().into_owned())
    {
        list.sort_by(|a, b| {
            let a_primary = a.mount == primary;
            let b_primary = b.mount == primary;
            b_primary
                .cmp(&a_primary)
                .then_with(|| a.mount.cmp(&b.mount))
        });
    } else {
        list.sort_by(|a, b| a.mount.cmp(&b.mount));
    }
    list
}

/// 选出系统盘：优先根目录 / 系统盘符，取不到时退回容量最大的非 removable 磁盘。
fn system_disk(disks: &Disks) -> Option<&Disk> {
    let list = disks.list();
    #[cfg(windows)]
    let preferred = {
        let drive = std::env::var("SystemDrive")
            .unwrap_or_else(|_| "C:".to_string())
            .to_lowercase();
        let mut with_sep = drive.clone();
        with_sep.push('\\');
        list.iter().find(|d| {
            let mp = d.mount_point().to_string_lossy().to_lowercase();
            mp == drive || mp == with_sep || mp.starts_with(&with_sep)
        })
    };
    #[cfg(not(windows))]
    let preferred = list
        .iter()
        .find(|d| d.mount_point() == std::path::Path::new("/"));

    preferred
        .or_else(|| {
            list.iter()
                .filter(|d| !d.is_removable() && d.total_space() > 0)
                .max_by_key(|d| d.total_space())
        })
        .or_else(|| list.iter().max_by_key(|d| d.total_space()))
}

/// 需要跨两次采样保留的 sysinfo 状态（CPU / 网络都是基于差值的）。
pub struct StatsMonitor {
    system: System,
    networks: Networks,
    disks: Disks,
    last: Instant,
}

impl StatsMonitor {
    pub fn new() -> Self {
        let mut system = System::new();
        // 先取一次基准，后续 refresh 才能算出 CPU 占用
        system.refresh_cpu_usage();
        system.refresh_memory();
        let networks = Networks::new_with_refreshed_list();
        let disks = Disks::new_with_refreshed_list();
        Self {
            system,
            networks,
            disks,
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
        self.disks.refresh(true);

        // Networks::received()/transmitted() 是「上次 refresh 以来」的字节数
        let (rx, tx) = self
            .networks
            .values()
            .fold((0u64, 0u64), |(rx, tx), net| {
                (rx.saturating_add(net.received()), tx.saturating_add(net.transmitted()))
            });

        let targets: Vec<Pid> = pids.iter().map(|p| Pid::from_u32(*p)).collect();
        // 首次观察到某进程时 sysinfo 只能给出生命周期平均值，先仅建立 CPU 基准
        let known: HashSet<Pid> = targets
            .iter()
            .copied()
            .filter(|pid| self.system.process(*pid).is_some())
            .collect();
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&targets),
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        let mut raw_process_cpu = 0.0f32;
        let mut process_mem = 0u64;
        for pid in &targets {
            if let Some(proc_) = self.system.process(*pid) {
                if known.contains(pid) {
                    raw_process_cpu += proc_.cpu_usage();
                }
                process_mem = process_mem.saturating_add(proc_.memory());
            }
        }
        // sysinfo 的进程 CPU 以单核为 100%，换算成整机占比以与系统 CPU / 任务管理器一致
        let cpu_count = self.system.cpus().len().max(1) as f32;
        let process_cpu = (raw_process_cpu / cpu_count).clamp(0.0, 100.0);

        let disks = collect_disks(&self.disks);
        let total_mem = self.system.total_memory();
        ClientStats {
            process_cpu,
            process_mem_mb: process_mem / (1024 * 1024),
            system_cpu: self.system.global_cpu_usage(),
            system_mem_used_mb: self.system.used_memory() / (1024 * 1024),
            system_mem_total_mb: total_mem / (1024 * 1024),
            net_rx_bps: rx as f64 / elapsed,
            net_tx_bps: tx as f64 / elapsed,
            disks,
            remote: false,
        }
    }
}

/// SSH 远端资源快照：CPU / 内存 / 网络来自 /proc，磁盘来自 df -Pk。
#[derive(Default, Debug)]
pub struct RemoteSnapshot {
    cpu_total: Option<u64>,
    cpu_idle: Option<u64>,
    mem_total_mb: u64,
    mem_available_mb: u64,
    net_rx_bytes: Option<u64>,
    net_tx_bytes: Option<u64>,
    disks: Vec<DiskStats>,
}

/// 远端采样命令：一次 SSH exec 取回全部原始计数，由本地按两次采样差值计算占用。
pub const REMOTE_STATS_CMD: &str = "LC_ALL=C sh -c 'echo @@CPU; head -n1 /proc/stat; echo @@MEM; cat /proc/meminfo; echo @@NET; cat /proc/net/dev; echo @@DISK; df -Pk 2>/dev/null'";

fn remote_pseudo_fs(fs: &str) -> bool {
    matches!(
        fs,
        "tmpfs"
            | "devtmpfs"
            | "udev"
            | "none"
            | "overlay"
            | "squashfs"
            | "shm"
            | "efivarfs"
            | "proc"
            | "sysfs"
            | "cgroup"
            | "cgroup2"
            | "nsfs"
            | "ramfs"
            | "devfs"
            | "autofs"
            | "mqueue"
            | "hugetlbfs"
            | "debugfs"
            | "tracefs"
            | "securityfs"
            | "pstore"
            | "configfs"
            | "fusectl"
            | "binfmt_misc"
            | "selinuxfs"
            | "rpc_pipefs"
            | "nfsd"
    ) || fs.starts_with("/dev/loop")
}

fn remote_pseudo_mount(mount: &str) -> bool {
    mount.starts_with("/snap/")
        || mount.starts_with("/var/lib/docker/")
        || mount.starts_with("/var/lib/containerd/")
        || mount.starts_with("/run/")
        || mount.starts_with("/sys/")
        || mount.starts_with("/proc/")
}

/// 解析远端命令输出。缺少 /proc 的非 Linux 主机将返回 None。
pub fn parse_remote_snapshot(output: &str) -> Option<RemoteSnapshot> {
    #[derive(Clone, Copy, PartialEq)]
    enum Section {
        None,
        Cpu,
        Mem,
        Net,
        Disk,
    }
    let mut section = Section::None;
    let mut snap = RemoteSnapshot::default();
    let mut mem_free_kb: Option<u64> = None;
    let mut mem_available_kb: Option<u64> = None;
    let mut mem_total_kb: Option<u64> = None;
    let mut rx_sum = 0u64;
    let mut tx_sum = 0u64;
    let mut net_seen = false;

    for raw in output.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        match line {
            "@@CPU" => {
                section = Section::Cpu;
                continue;
            }
            "@@MEM" => {
                section = Section::Mem;
                continue;
            }
            "@@NET" => {
                section = Section::Net;
                continue;
            }
            "@@DISK" => {
                section = Section::Disk;
                continue;
            }
            _ => {}
        }
        match section {
            Section::Cpu => {
                if !line.starts_with("cpu ") && !line.starts_with("cpu\t") {
                    continue;
                }
                let nums: Vec<u64> = line
                    .split_whitespace()
                    .skip(1)
                    .filter_map(|v| v.parse::<u64>().ok())
                    .take(8)
                    .collect();
                if nums.len() >= 4 {
                    let total: u64 = nums.iter().copied().sum();
                    // idle + iowait 视为空闲
                    let idle = nums[3] + nums.get(4).copied().unwrap_or(0);
                    snap.cpu_total = Some(total);
                    snap.cpu_idle = Some(idle);
                }
                section = Section::None;
            }
            Section::Mem => {
                let mut parts = line.split_whitespace();
                let key = parts.next().unwrap_or("");
                let value = parts.next().and_then(|v| v.parse::<u64>().ok());
                let kb = match value {
                    Some(v) => v,
                    None => continue,
                };
                match key {
                    "MemTotal:" => mem_total_kb = Some(kb),
                    "MemAvailable:" => mem_available_kb = Some(kb),
                    "MemFree:" => mem_free_kb = Some(kb),
                    "Buffers:" => {
                        if let Some(free) = mem_free_kb.as_mut() {
                            *free = free.saturating_add(kb);
                        }
                    }
                    "Cached:" => {
                        if let Some(free) = mem_free_kb.as_mut() {
                            *free = free.saturating_add(kb);
                        }
                    }
                    _ => {}
                }
            }
            Section::Net => {
                let Some((iface, rest)) = line.split_once(':') else {
                    continue;
                };
                if iface.trim() == "lo" {
                    continue;
                }
                let nums: Vec<u64> = rest
                    .split_whitespace()
                    .filter_map(|v| v.parse::<u64>().ok())
                    .collect();
                if nums.len() >= 16 {
                    rx_sum = rx_sum.saturating_add(nums[0]);
                    tx_sum = tx_sum.saturating_add(nums[8]);
                    net_seen = true;
                }
            }
            Section::Disk => {
                if line.starts_with("Filesystem") {
                    continue;
                }
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() < 6 {
                    continue;
                }
                let fs = parts[0];
                let mount = parts[5..].join(" ");
                // overlay 常见于容器根分区，挂载在 / 时仍需作为服务器磁盘显示
                let pseudo = remote_pseudo_fs(fs) && !(fs == "overlay" && mount == "/");
                if pseudo || remote_pseudo_mount(&mount) {
                    continue;
                }
                let total_kb: u64 = match parts[1].parse() {
                    Ok(v) if v > 0 => v,
                    _ => continue,
                };
                let used_kb: u64 = parts[2].parse().unwrap_or(0);
                if snap.disks.iter().any(|d| d.mount == mount) {
                    continue;
                }
                snap.disks.push(DiskStats {
                    mount,
                    used_mb: used_kb / 1024,
                    total_mb: total_kb / 1024,
                });
            }
            Section::None => {}
        }
    }

    if let Some(total_kb) = mem_total_kb {
        let avail_kb = mem_available_kb
            .or(mem_free_kb)
            .unwrap_or(0)
            .min(total_kb);
        snap.mem_total_mb = total_kb / 1024;
        snap.mem_available_mb = avail_kb / 1024;
    }
    if net_seen {
        snap.net_rx_bytes = Some(rx_sum);
        snap.net_tx_bytes = Some(tx_sum);
    }
    snap.disks.sort_by(|a, b| {
        let a_root = a.mount == "/";
        let b_root = b.mount == "/";
        b_root
            .cmp(&a_root)
            .then_with(|| a.mount.cmp(&b.mount))
    });

    if snap.cpu_total.is_some() || snap.mem_total_mb > 0 || !snap.disks.is_empty() {
        Some(snap)
    } else {
        None
    }
}

/// 每个 SSH 终端各自保留上次远端采样计数，用于计算 CPU 百分比和网络速率。
#[derive(Default)]
pub struct RemoteStatsMonitor {
    last: Option<Instant>,
    prev_cpu_total: Option<u64>,
    prev_cpu_idle: Option<u64>,
    prev_rx: Option<u64>,
    prev_tx: Option<u64>,
}

impl RemoteStatsMonitor {
    pub fn apply(&mut self, snap: RemoteSnapshot) -> ClientStats {
        let now = Instant::now();
        let elapsed = self
            .last
            .map(|t| now.duration_since(t).as_secs_f64())
            .unwrap_or(0.0);
        let mut system_cpu = 0.0f32;
        if let (Some(total), Some(idle), Some(pt), Some(pi)) = (
            snap.cpu_total,
            snap.cpu_idle,
            self.prev_cpu_total,
            self.prev_cpu_idle,
        ) {
            if total > pt {
                let dt = total - pt;
                let di = idle.saturating_sub(pi).min(dt);
                system_cpu = ((dt - di) as f64 / dt as f64 * 100.0) as f32;
            }
        }
        let (net_rx, net_tx) = if elapsed > 0.05 {
            let rx = snap
                .net_rx_bytes
                .zip(self.prev_rx)
                .map(|(cur, prev)| cur.saturating_sub(prev))
                .unwrap_or(0);
            let tx = snap
                .net_tx_bytes
                .zip(self.prev_tx)
                .map(|(cur, prev)| cur.saturating_sub(prev))
                .unwrap_or(0);
            (rx as f64 / elapsed, tx as f64 / elapsed)
        } else {
            (0.0, 0.0)
        };

        self.prev_cpu_total = snap.cpu_total;
        self.prev_cpu_idle = snap.cpu_idle;
        self.prev_rx = snap.net_rx_bytes;
        self.prev_tx = snap.net_tx_bytes;
        self.last = Some(now);

        let used_mb = snap.mem_total_mb.saturating_sub(snap.mem_available_mb);
        ClientStats {
            // 远端没有“客户端进程”概念，这两个字段与整机数据保持一致
            process_cpu: system_cpu,
            process_mem_mb: used_mb,
            system_cpu,
            system_mem_used_mb: used_mb,
            system_mem_total_mb: snap.mem_total_mb,
            net_rx_bps: net_rx,
            net_tx_bps: net_tx,
            disks: snap.disks,
            remote: true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
@@CPU
cpu  100 0 50 800 50 0 0 0 0 0
@@MEM
MemTotal:       16384000 kB
MemFree:         2048000 kB
MemAvailable:    8192000 kB
Buffers:          100000 kB
Cached:          2000000 kB
@@NET
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 0 0 0 0 0 0 0 1000 0 0 0 0 0 0 0
  eth0: 5000 0 0 0 0 0 0 0 3000 0 0 0 0 0 0 0
@@DISK
Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/sda1        40960000 20480000  20480000      50% /
tmpfs             8192000        0   8192000       0% /dev/shm
/dev/sdb1       512000000 102400000 409600000      20% /data
overlay          10000000  5000000   5000000      50% /var/lib/docker/overlay2/x
";

    #[test]
    fn parses_remote_snapshot() {
        let snap = parse_remote_snapshot(SAMPLE).expect("应能解析 Linux 采样输出");
        assert_eq!(snap.cpu_total, Some(1000));
        assert_eq!(snap.cpu_idle, Some(850));
        assert_eq!(snap.mem_total_mb, 16000);
        assert_eq!(snap.mem_available_mb, 8000);
        // 回环接口不计入网络吞吐
        assert_eq!(snap.net_rx_bytes, Some(5000));
        assert_eq!(snap.net_tx_bytes, Some(3000));
        // tmpfs 与 docker overlay 被过滤，根分区排在最前
        let mounts: Vec<&str> = snap.disks.iter().map(|d| d.mount.as_str()).collect();
        assert_eq!(mounts, vec!["/", "/data"]);
        assert_eq!(snap.disks[0].used_mb, 20000);
        assert_eq!(snap.disks[0].total_mb, 40000);
        assert_eq!(snap.disks[1].used_mb, 100000);
        assert_eq!(snap.disks[1].total_mb, 500000);
    }

    #[test]
    fn keeps_container_root_overlay() {
        let out = "\
@@DISK
Filesystem     1024-blocks     Used Available Capacity Mounted on
overlay          10000000  5000000   5000000      50% /
overlay          10000000  1000000   9000000      10% /var/lib/docker/overlay2/y
";
        let snap = parse_remote_snapshot(out).expect("应能解析磁盘信息");
        let mounts: Vec<&str> = snap.disks.iter().map(|d| d.mount.as_str()).collect();
        assert_eq!(mounts, vec!["/"]);
    }

    #[test]
    fn rejects_non_linux_output() {
        assert!(parse_remote_snapshot("Filesystem 1024-blocks Used Available Capacity Mounted on\n").is_none());
    }
}
