use std::collections::{BTreeMap, HashSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::UNIX_EPOCH;

use anyhow::{bail, Context, Result};
use futures_util::future::join_all;
use russh_sftp::client::fs::File as SftpFile;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::localfs;
use crate::model::{FileEntry, FileMeta};

const CHUNK: usize = 128 * 1024;
/// 并发分块 / 断点续传的块大小（每块独立记录完成状态）
const PART_CHUNK: u64 = 4 * 1024 * 1024;
/// 单文件并发传输流数量
const TRANSFER_PARALLEL: usize = 4;
/// 块内进度落盘的间隔字节数，缩短取消 / 断网时的回退范围
const PARTIAL_FLUSH_STEP: u64 = 1024 * 1024;

pub async fn home(sftp: &SftpSession) -> Option<String> {
    sftp.canonicalize(".".to_string())
        .await
        .ok()
        .map(|s| s.to_string())
}

pub async fn list(sftp: &SftpSession, path: &str) -> Result<Vec<FileEntry>> {
    let path = if path.trim().is_empty() { "." } else { path };
    let mut out = Vec::new();
    for entry in sftp.read_dir(path.to_string()).await? {
        let meta = entry.metadata();
        let ft = meta.file_type();
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        out.push(FileEntry {
            name: entry.file_name().to_string(),
            path: entry.path().to_string(),
            is_dir: ft.is_dir(),
            is_link: ft.is_symlink(),
            size: meta.len(),
            modified,
        });
    }
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

fn is_cancelled(cancel: &AtomicBool) -> bool {
    cancel.load(Ordering::Relaxed)
}

/// 并发进度统计：已落盘块 + 各并发流正在传输的字节，按节流回调上报。
struct ParProgress<'a> {
    base: u64,
    total: u64,
    completed: AtomicU64,
    slots: Vec<AtomicU64>,
    callback: &'a (dyn Fn(u64, u64) + Send + Sync),
}

impl<'a> ParProgress<'a> {
    fn new(
        base: u64,
        total: u64,
        completed: u64,
        workers: usize,
        callback: &'a (dyn Fn(u64, u64) + Send + Sync),
    ) -> Self {
        Self {
            base,
            total,
            completed: AtomicU64::new(completed),
            slots: (0..workers).map(|_| AtomicU64::new(0)).collect(),
            callback,
        }
    }

    fn report(&self) {
        let slots: u64 = self
            .slots
            .iter()
            .map(|s| s.load(Ordering::Relaxed))
            .sum();
        let done = self
            .base
            .saturating_add(self.completed.load(Ordering::Relaxed))
            .saturating_add(slots)
            .min(self.total);
        (self.callback)(done, self.total);
    }

    fn add_inflight(&self, worker: usize, n: u64) {
        self.slots[worker].fetch_add(n, Ordering::Relaxed);
        self.report();
    }

    fn commit_bytes(&self, worker: usize, n: u64) {
        self.slots[worker].store(0, Ordering::Relaxed);
        self.completed.fetch_add(n, Ordering::Relaxed);
        self.report();
    }

}

/// 尚未传完的块已落盘的前缀字节数。
#[derive(Serialize, Deserialize, Clone, Debug)]
struct PartialChunk {
    idx: u64,
    bytes: u64,
}

/// 分块传输的断点记录（下载存本机 `.name.acshell-part.json`，上传存远端同目录）。
#[derive(Serialize, Deserialize, Clone, Debug)]
struct PartJournal {
    v: u32,
    chunk: u64,
    size: u64,
    /// 源文件大小 + 修改时间，源变化时自动重新传输
    sig: String,
    done: Vec<u64>,
    /// 未完成块内已可靠写入的前缀进度（块内字节数）
    #[serde(default)]
    partial: Vec<PartialChunk>,
}

impl PartJournal {
    fn fresh(size: u64, sig: String) -> Self {
        Self {
            v: 1,
            chunk: PART_CHUNK,
            size,
            sig,
            done: Vec::new(),
            partial: Vec::new(),
        }
    }

    fn valid(&self, size: u64, sig: &str) -> bool {
        self.v == 1 && self.chunk == PART_CHUNK && self.size == size && self.sig == sig
    }
}

fn chunk_count(size: u64, chunk: u64) -> u64 {
    if size == 0 {
        0
    } else {
        size.div_ceil(chunk)
    }
}

fn chunk_len(size: u64, chunk: u64, index: u64) -> u64 {
    let start = index.saturating_mul(chunk);
    size.saturating_sub(start).min(chunk)
}

fn file_sig(len: u64, mtime: Option<std::time::SystemTime>) -> String {
    let nanos = mtime
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{len}:{nanos}")
}

fn remote_sig(meta: &FileAttributes) -> String {
    file_sig(meta.len(), meta.modified().ok())
}

fn local_sig(meta: &std::fs::Metadata) -> String {
    file_sig(meta.len(), meta.modified().ok())
}

fn local_part_path(local: &Path) -> PathBuf {
    let name = local
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    local.with_file_name(format!(".{name}.acshell-part"))
}

fn local_journal_path(local: &Path) -> PathBuf {
    let name = local
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    local.with_file_name(format!(".{name}.acshell-part.json"))
}

fn remote_part_path(remote: &str) -> String {
    let parent = parent_of(remote);
    let name = basename(remote);
    join(&parent, &format!(".{name}.acshell-part"))
}

fn remote_journal_path(remote: &str) -> String {
    let parent = parent_of(remote);
    let name = basename(remote);
    join(&parent, &format!(".{name}.acshell-part.json"))
}

async fn write_local_journal(path: &Path, j: &PartJournal) -> Result<()> {
    let raw = serde_json::to_vec(j)?;
    tokio::fs::write(path, raw).await?;
    Ok(())
}

async fn write_remote_journal(sftp: &SftpSession, path: &str, j: &PartJournal) -> Result<()> {
    let raw = serde_json::to_vec(j)?;
    sftp.write(path.to_string(), &raw)
        .await
        .with_context(|| format!("无法写入断点记录：{path}"))?;
    Ok(())
}

/// 从断点记录中筛出有效且已完成的块编号。
fn load_done_chunks(j: &PartJournal, size: u64) -> Vec<u64> {
    let total = chunk_count(size, PART_CHUNK);
    let mut seen = HashSet::new();
    let mut done: Vec<u64> = j
        .done
        .iter()
        .copied()
        .filter(|idx| *idx < total && seen.insert(*idx))
        .collect();
    done.sort_unstable();
    done
}

/// 读出未完成块内已可靠写入的前缀字节数（同块取最大值，忽略已完成 / 越界记录）。
fn load_partial_chunks(
    j: &PartJournal,
    done_set: &HashSet<u64>,
    size: u64,
) -> Vec<(u64, u64)> {
    let total = chunk_count(size, PART_CHUNK);
    let mut map: BTreeMap<u64, u64> = BTreeMap::new();
    for partial in &j.partial {
        if partial.idx >= total || done_set.contains(&partial.idx) {
            continue;
        }
        let len = chunk_len(size, PART_CHUNK, partial.idx);
        if partial.bytes == 0 || partial.bytes >= len {
            continue;
        }
        let slot = map.entry(partial.idx).or_insert(0);
        if partial.bytes > *slot {
            *slot = partial.bytes;
        }
    }
    map.into_iter().collect()
}

fn mark_done_in_journal(j: &mut PartJournal, idx: u64) {
    j.partial.retain(|p| p.idx != idx);
    j.done.push(idx);
}

fn mark_partial_in_journal(j: &mut PartJournal, idx: u64, bytes: u64, len: u64) {
    j.partial.retain(|p| p.idx != idx);
    if bytes > 0 && bytes < len {
        j.partial.push(PartialChunk { idx, bytes });
    }
}

async fn persist_local_journal(
    path: &Path,
    journal: &StdMutex<PartJournal>,
    lock: &tokio::sync::Mutex<()>,
) {
    let _guard = lock.lock().await;
    let snapshot = journal.lock().unwrap().clone();
    let _ = write_local_journal(path, &snapshot).await;
}

async fn persist_remote_journal(
    sftp: &SftpSession,
    path: &str,
    journal: &StdMutex<PartJournal>,
    lock: &tokio::sync::Mutex<()>,
) {
    let _guard = lock.lock().await;
    let snapshot = journal.lock().unwrap().clone();
    let _ = write_remote_journal(sftp, path, &snapshot).await;
}

/// 多流并发下载单个文件，支持断点续传（`.acshell-part` + `.acshell-part.json`）。
/// 块内进度也会周期性落盘，取消或断网后从已写入位置继续。
/// 返回是否被取消。
async fn download_file(
    sftp: &Arc<SftpSession>,
    remote: &str,
    local: &Path,
    cancel: &AtomicBool,
    base_done: u64,
    total: u64,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> Result<bool> {
    let meta = sftp
        .symlink_metadata(remote.to_string())
        .await
        .with_context(|| format!("远端路径不存在：{remote}"))?;
    let size = meta.len();
    let sig = remote_sig(&meta);
    if let Some(parent) = local.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let part = local_part_path(local);
    let journal_path = local_journal_path(local);

    let mut journal_done: Vec<u64> = Vec::new();
    let mut journal_partial: Vec<(u64, u64)> = Vec::new();
    let mut resumed = false;
    if let Ok(raw) = tokio::fs::read_to_string(&journal_path).await {
        if let Ok(j) = serde_json::from_str::<PartJournal>(&raw) {
            if j.valid(size, &sig) && tokio::fs::try_exists(&part).await.unwrap_or(false) {
                journal_done = load_done_chunks(&j, size);
                let done_set: HashSet<u64> = journal_done.iter().copied().collect();
                journal_partial = load_partial_chunks(&j, &done_set, size);
                resumed = true;
            }
        }
    }
    if !resumed {
        let _ = tokio::fs::remove_file(&part).await;
        let _ = tokio::fs::remove_file(&journal_path).await;
        write_local_journal(&journal_path, &PartJournal::fresh(size, sig.clone())).await?;
    }
    {
        let f = tokio::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(!resumed)
            .open(&part)
            .await
            .with_context(|| format!("无法写入：{}", part.display()))?;
        drop(f);
    }

    let total_chunks = chunk_count(size, PART_CHUNK);
    let initial_done: u64 = journal_done
        .iter()
        .map(|&i| chunk_len(size, PART_CHUNK, i))
        .sum::<u64>()
        + journal_partial.iter().map(|&(_, bytes)| bytes).sum::<u64>();
    let done_set: HashSet<u64> = journal_done.iter().copied().collect();
    let partial_map: std::collections::HashMap<u64, u64> =
        journal_partial.iter().copied().collect();
    let queue: VecDeque<u64> = (0..total_chunks)
        .filter(|i| !done_set.contains(i))
        .collect();
    let queue = StdMutex::new(queue);
    let journal = StdMutex::new(PartJournal {
        v: 1,
        chunk: PART_CHUNK,
        size,
        sig,
        done: journal_done,
        partial: journal_partial
            .iter()
            .map(|&(idx, bytes)| PartialChunk { idx, bytes })
            .collect(),
    });
    let journal_lock = tokio::sync::Mutex::new(());

    let tracker = ParProgress::new(
        base_done,
        total,
        initial_done,
        TRANSFER_PARALLEL,
        progress,
    );
    tracker.report();

    let abort = AtomicBool::new(false);
    let futures: Vec<Pin<Box<dyn Future<Output = Result<()>> + Send + '_>>> = (0..TRANSFER_PARALLEL)
        .map(|worker| -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
            let abort = &abort;
            let queue = &queue;
            let partial_map = &partial_map;
            let tracker = &tracker;
            let journal = &journal;
            let journal_lock = &journal_lock;
            let part = part.clone();
            let journal_path = journal_path.clone();
            Box::pin(async move {
                let mut src: Option<SftpFile> = None;
                let mut dst: Option<tokio::fs::File> = None;
                loop {
                    if is_cancelled(cancel) || abort.load(Ordering::Relaxed) {
                        break;
                    }
                    let Some(idx) = queue.lock().unwrap().pop_front() else {
                        break;
                    };
                    let offset = idx * PART_CHUNK;
                    let len = chunk_len(size, PART_CHUNK, idx);
                    if len == 0 {
                        continue;
                    }
                    let start_in_chunk = partial_map.get(&idx).copied().unwrap_or(0).min(len);
                    let start = offset + start_in_chunk;
                    let mut written = start_in_chunk;
                    let mut last_persist = written;
                    let result: Result<bool> = async {
                        if src.is_none() {
                            src = Some(
                                sftp.open(remote.to_string())
                                    .await
                                    .with_context(|| format!("无法读取远端文件：{remote}"))?,
                            );
                        }
                        if dst.is_none() {
                            dst = Some(
                                tokio::fs::OpenOptions::new()
                                    .write(true)
                                    .create(true)
                                    .open(&part)
                                    .await
                                    .with_context(|| format!("无法写入：{}", part.display()))?,
                            );
                        }
                        let src = src.as_mut().unwrap();
                        let dst = dst.as_mut().unwrap();
                        src.seek(std::io::SeekFrom::Start(start)).await?;
                        dst.seek(std::io::SeekFrom::Start(start)).await?;
                        let mut buf = vec![0u8; CHUNK];
                        let mut io_err: Option<anyhow::Error> = None;
                        while written < len {
                            if is_cancelled(cancel) || abort.load(Ordering::Relaxed) {
                                break;
                            }
                            let want = (len - written).min(CHUNK as u64) as usize;
                            match src.read(&mut buf[..want]).await {
                                Ok(0) => {
                                    io_err = Some(anyhow::anyhow!(
                                        "远端文件读取提前结束（偏移 {}）",
                                        offset + written
                                    ));
                                    break;
                                }
                                Ok(n) => {
                                    if let Err(e) = dst.write_all(&buf[..n]).await {
                                        io_err = Some(e.into());
                                        break;
                                    }
                                    written += n as u64;
                                    tracker.add_inflight(worker, n as u64);
                                    if written < len
                                        && written.saturating_sub(last_persist)
                                            >= PARTIAL_FLUSH_STEP
                                    {
                                        if let Err(e) = dst.flush().await {
                                            io_err = Some(e.into());
                                            break;
                                        }
                                        {
                                            let mut j = journal.lock().unwrap();
                                            mark_partial_in_journal(
                                                &mut j, idx, written, len,
                                            );
                                        }
                                        persist_local_journal(
                                            &journal_path,
                                            journal,
                                            journal_lock,
                                        )
                                        .await;
                                        last_persist = written;
                                    }
                                }
                                Err(e) => {
                                    io_err = Some(e.into());
                                    break;
                                }
                            }
                        }
                        if written < len {
                            if written > 0 && dst.flush().await.is_ok() {
                                {
                                    let mut j = journal.lock().unwrap();
                                    mark_partial_in_journal(&mut j, idx, written, len);
                                }
                                persist_local_journal(&journal_path, journal, journal_lock)
                                    .await;
                            }
                        } else {
                            dst.flush().await?;
                        }
                        if let Some(e) = io_err {
                            return Err(e);
                        }
                        Ok(written == len)
                    }
                    .await;
                    let delta = written.saturating_sub(start_in_chunk);
                    tracker.commit_bytes(worker, delta);
                    match result {
                        Ok(true) => {
                            {
                                let mut j = journal.lock().unwrap();
                                mark_done_in_journal(&mut j, idx);
                            }
                            persist_local_journal(&journal_path, journal, journal_lock).await;
                        }
                        Ok(false) => break,
                        Err(e) => {
                            if is_cancelled(cancel) || abort.load(Ordering::Relaxed) {
                                break;
                            }
                            abort.store(true, Ordering::Relaxed);
                            return Err(e);
                        }
                    }
                }
                if let Some(f) = src.take() {
                    let _ = f.close().await;
                }
                Ok(())
            })
        })
        .collect();

    let results = join_all(futures).await;
    let mut first_err: Option<anyhow::Error> = None;
    for r in results {
        if let Err(e) = r {
            if first_err.is_none() {
                first_err = Some(e);
            }
        }
    }
    if is_cancelled(cancel) {
        tracker.report();
        return Ok(true);
    }
    if let Some(e) = first_err {
        return Err(e);
    }
    if journal.lock().unwrap().done.len() as u64 != total_chunks {
        bail!("下载未完成，请重试续传");
    }
    tracker.report();
    if tokio::fs::try_exists(local).await.unwrap_or(false) {
        let parent = local.parent().unwrap_or_else(|| Path::new("."));
        let name = local
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let backup = parent.join(format!(
            ".{name}.acshell-old-{}",
            uuid::Uuid::new_v4().simple()
        ));
        tokio::fs::rename(local, &backup)
            .await
            .with_context(|| format!("无法替换已有文件：{}", local.display()))?;
        match tokio::fs::rename(&part, local).await {
            Ok(()) => {
                let _ = tokio::fs::remove_file(&backup).await;
            }
            Err(e) => {
                let _ = tokio::fs::rename(&backup, local).await;
                return Err(e)
                    .with_context(|| format!("无法保存文件：{}", local.display()));
            }
        }
    } else {
        tokio::fs::rename(&part, local)
            .await
            .with_context(|| format!("无法保存文件：{}", local.display()))?;
    }
    let _ = tokio::fs::remove_file(&journal_path).await;
    Ok(false)
}

async fn download_dir(
    sftp: &Arc<SftpSession>,
    remote: &str,
    local: &Path,
    cancel: &AtomicBool,
    done: &mut u64,
    total: u64,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> Result<bool> {
    tokio::fs::create_dir_all(local).await?;
    for entry in sftp.read_dir(remote.to_string()).await? {
        if is_cancelled(cancel) {
            return Ok(true);
        }
        let meta = entry.metadata();
        let ft = meta.file_type();
        let name = entry.file_name().to_string();
        if name == "." || name == ".." {
            continue;
        }
        let rpath = join(remote, &name);
        let lpath = local.join(&name);
        if ft.is_dir() {
            // 符号链接目录不跟随，避免递归环
            if ft.is_symlink() {
                continue;
            }
            if Box::pin(download_dir(
                sftp, &rpath, &lpath, cancel, done, total, progress,
            ))
            .await?
            {
                return Ok(true);
            }
        } else {
            let file_len = meta.len();
            if Box::pin(download_file(
                sftp, &rpath, &lpath, cancel, *done, total, progress,
            ))
            .await?
            {
                return Ok(true);
            }
            *done = done.saturating_add(file_len);
        }
    }
    Ok(false)
}

/// 递归统计远端目录内文件总大小。
async fn dir_total(sftp: &SftpSession, remote: &str) -> Result<u64> {
    let mut total = 0u64;
    let mut dirs = vec![remote.to_string()];
    while let Some(dir) = dirs.pop() {
        for entry in sftp.read_dir(dir.clone()).await? {
            let meta = entry.metadata();
            let ft = meta.file_type();
            let name = entry.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            if ft.is_dir() {
                if !ft.is_symlink() {
                    dirs.push(join(&dir, &name));
                }
            } else {
                total += meta.len();
            }
        }
    }
    Ok(total)
}

/// 下载远端文件或目录。单文件时 `local` 是完整目标文件路径；
/// 目录时 `local` 是目标父目录，会在其中创建同名目录。
/// 单文件传输支持多流并发与断点续传。
pub async fn download(
    sftp: &Arc<SftpSession>,
    remote: &str,
    local: &str,
    cancel: &AtomicBool,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> Result<()> {
    let meta = sftp
        .symlink_metadata(remote.to_string())
        .await
        .with_context(|| format!("远端路径不存在：{remote}"))?;
    let mut done = 0u64;
    if meta.file_type().is_dir() {
        let name = basename(remote);
        let target = PathBuf::from(local).join(&name);
        // 计算总大小用于进度条；失败时退化为 0（前端显示不确定进度）
        let total = dir_total(sftp, remote).await.unwrap_or(0);
        if Box::pin(download_dir(
            sftp, remote, &target, cancel, &mut done, total, progress,
        ))
        .await?
        {
            bail!("已取消");
        }
    } else {
        let total = meta.len();
        let target = PathBuf::from(local);
        if Box::pin(download_file(
            sftp, remote, &target, cancel, 0, total, progress,
        ))
        .await?
        {
            bail!("已取消");
        }
    }
    Ok(())
}

/// 多流并发上传单个文件，支持断点续传（远端 `.name.acshell-part` + 记录文件）。
/// 块内进度也会周期性落盘，取消或断网后从已写入位置继续。
async fn upload_file(
    sftp: &Arc<SftpSession>,
    local: &Path,
    remote: &str,
    cancel: &AtomicBool,
    base_done: u64,
    total: u64,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> Result<bool> {
    let meta = tokio::fs::symlink_metadata(local)
        .await
        .with_context(|| format!("本地路径不存在：{}", local.display()))?;
    let size = meta.len();
    let sig = local_sig(&meta);
    let part = remote_part_path(remote);
    let journal_path = remote_journal_path(remote);

    let mut journal_done: Vec<u64> = Vec::new();
    let mut journal_partial: Vec<(u64, u64)> = Vec::new();
    let mut resumed = false;
    if sftp.try_exists(journal_path.clone()).await.unwrap_or(false) {
        if let Ok(raw) = sftp.read(journal_path.clone()).await {
            if let Ok(j) = serde_json::from_slice::<PartJournal>(&raw) {
                if j.valid(size, &sig)
                    && sftp.try_exists(part.clone()).await.unwrap_or(false)
                {
                    journal_done = load_done_chunks(&j, size);
                    let done_set: HashSet<u64> = journal_done.iter().copied().collect();
                    journal_partial = load_partial_chunks(&j, &done_set, size);
                    resumed = true;
                }
            }
        }
    }
    if !resumed {
        let _ = sftp.remove_file(part.clone()).await;
        let _ = sftp.remove_file(journal_path.clone()).await;
        write_remote_journal(sftp, &journal_path, &PartJournal::fresh(size, sig.clone())).await?;
        let f = sftp
            .open_with_flags(
                part.clone(),
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
            )
            .await
            .with_context(|| format!("无法写入远端：{part}"))?;
        let _ = f.close().await;
    }

    let total_chunks = chunk_count(size, PART_CHUNK);
    let initial_done: u64 = journal_done
        .iter()
        .map(|&i| chunk_len(size, PART_CHUNK, i))
        .sum::<u64>()
        + journal_partial.iter().map(|&(_, bytes)| bytes).sum::<u64>();
    let done_set: HashSet<u64> = journal_done.iter().copied().collect();
    let partial_map: std::collections::HashMap<u64, u64> =
        journal_partial.iter().copied().collect();
    let queue: VecDeque<u64> = (0..total_chunks)
        .filter(|i| !done_set.contains(i))
        .collect();
    let queue = StdMutex::new(queue);
    let journal = StdMutex::new(PartJournal {
        v: 1,
        chunk: PART_CHUNK,
        size,
        sig,
        done: journal_done,
        partial: journal_partial
            .iter()
            .map(|&(idx, bytes)| PartialChunk { idx, bytes })
            .collect(),
    });
    let journal_lock = tokio::sync::Mutex::new(());

    let tracker = ParProgress::new(
        base_done,
        total,
        initial_done,
        TRANSFER_PARALLEL,
        progress,
    );
    tracker.report();

    let abort = AtomicBool::new(false);
    let futures: Vec<Pin<Box<dyn Future<Output = Result<()>> + Send + '_>>> = (0..TRANSFER_PARALLEL)
        .map(|worker| -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
            let abort = &abort;
            let queue = &queue;
            let partial_map = &partial_map;
            let tracker = &tracker;
            let journal = &journal;
            let journal_lock = &journal_lock;
            let part = part.clone();
            let journal_path = journal_path.clone();
            Box::pin(async move {
                let mut src: Option<tokio::fs::File> = None;
                loop {
                    if is_cancelled(cancel) || abort.load(Ordering::Relaxed) {
                        break;
                    }
                    let Some(idx) = queue.lock().unwrap().pop_front() else {
                        break;
                    };
                    let offset = idx * PART_CHUNK;
                    let len = chunk_len(size, PART_CHUNK, idx);
                    if len == 0 {
                        continue;
                    }
                    let start_in_chunk = partial_map.get(&idx).copied().unwrap_or(0).min(len);
                    let start = offset + start_in_chunk;
                    let mut written = start_in_chunk;
                    let mut last_persist = written;
                    let result: Result<bool> = async {
                        if src.is_none() {
                            src = Some(
                                tokio::fs::File::open(local)
                                    .await
                                    .with_context(|| {
                                        format!("无法读取：{}", local.display())
                                    })?,
                            );
                        }
                        let src = src.as_mut().unwrap();
                        src.seek(std::io::SeekFrom::Start(start)).await?;
                        // 每个块单独打开远端句柄，写完 close 确保服务端确认后再记断点
                        let mut dst = sftp
                            .open_with_flags(
                                part.clone(),
                                OpenFlags::WRITE | OpenFlags::CREATE,
                            )
                            .await
                            .with_context(|| format!("无法写入远端：{part}"))?;
                        dst.seek(std::io::SeekFrom::Start(start)).await?;
                        let mut buf = vec![0u8; CHUNK];
                        let mut io_err: Option<anyhow::Error> = None;
                        while written < len {
                            if is_cancelled(cancel) || abort.load(Ordering::Relaxed) {
                                break;
                            }
                            let want = (len - written).min(CHUNK as u64) as usize;
                            match src.read(&mut buf[..want]).await {
                                Ok(0) => {
                                    io_err = Some(anyhow::anyhow!(
                                        "本地文件读取提前结束（偏移 {}）",
                                        offset + written
                                    ));
                                    break;
                                }
                                Ok(n) => {
                                    if let Err(e) = dst.write_all(&buf[..n]).await {
                                        io_err = Some(e.into());
                                        break;
                                    }
                                    written += n as u64;
                                    tracker.add_inflight(worker, n as u64);
                                    if written < len
                                        && written.saturating_sub(last_persist)
                                            >= PARTIAL_FLUSH_STEP
                                    {
                                        if let Err(e) = dst.flush().await {
                                            io_err = Some(e.into());
                                            break;
                                        }
                                        {
                                            let mut j = journal.lock().unwrap();
                                            mark_partial_in_journal(
                                                &mut j, idx, written, len,
                                            );
                                        }
                                        persist_remote_journal(
                                            sftp,
                                            &journal_path,
                                            journal,
                                            journal_lock,
                                        )
                                        .await;
                                        last_persist = written;
                                    }
                                }
                                Err(e) => {
                                    io_err = Some(e.into());
                                    break;
                                }
                            }
                        }
                        let mut flush_close_err: Option<std::io::Error> = None;
                        let mut flush_ok = true;
                        if let Err(e) = dst.flush().await {
                            flush_ok = false;
                            flush_close_err = Some(e);
                        }
                        if flush_ok && written > 0 && written < len {
                            {
                                let mut j = journal.lock().unwrap();
                                mark_partial_in_journal(&mut j, idx, written, len);
                            }
                            persist_remote_journal(sftp, &journal_path, journal, journal_lock)
                                .await;
                        }
                        if let Err(e) = dst.close().await {
                            if flush_close_err.is_none() {
                                flush_close_err = Some(e);
                            }
                        }
                        if let Some(e) = io_err {
                            return Err(e);
                        }
                        if let Some(e) = flush_close_err {
                            return Err(e.into());
                        }
                        Ok(written == len)
                    }
                    .await;
                    let delta = written.saturating_sub(start_in_chunk);
                    tracker.commit_bytes(worker, delta);
                    match result {
                        Ok(true) => {
                            {
                                let mut j = journal.lock().unwrap();
                                mark_done_in_journal(&mut j, idx);
                            }
                            persist_remote_journal(sftp, &journal_path, journal, journal_lock)
                                .await;
                        }
                        Ok(false) => break,
                        Err(e) => {
                            if is_cancelled(cancel) || abort.load(Ordering::Relaxed) {
                                break;
                            }
                            abort.store(true, Ordering::Relaxed);
                            return Err(e);
                        }
                    }
                }
                Ok(())
            })
        })
        .collect();

    let results = join_all(futures).await;
    let mut first_err: Option<anyhow::Error> = None;
    for r in results {
        if let Err(e) = r {
            if first_err.is_none() {
                first_err = Some(e);
            }
        }
    }
    if is_cancelled(cancel) {
        tracker.report();
        return Ok(true);
    }
    if let Some(e) = first_err {
        return Err(e);
    }
    if journal.lock().unwrap().done.len() as u64 != total_chunks {
        bail!("上传未完成，请重试续传");
    }
    tracker.report();
    // 原子替换为目标文件；部分服务器 rename 不支持覆盖已有文件。
    // 若目标已存在，先把旧文件改名为临时备份，新文件替换成功后再删除备份，失败则恢复旧文件。
    if sftp.rename(part.clone(), remote.to_string()).await.is_err() {
        let parent = parent_of(remote);
        let name = basename(remote);
        let backup = join(
            &parent,
            &format!(".{name}.acshell-old-{}", uuid::Uuid::new_v4().simple()),
        );
        let moved_old = sftp.rename(remote.to_string(), backup.clone()).await.is_ok();
        match sftp.rename(part.clone(), remote.to_string()).await {
            Ok(()) => {
                if moved_old {
                    let _ = sftp.remove_file(backup).await;
                }
            }
            Err(e) => {
                if moved_old {
                    let _ = sftp.rename(backup, remote.to_string()).await;
                }
                return Err(e)
                    .with_context(|| format!("无法保存远端文件：{remote}"));
            }
        }
    }
    let _ = sftp.remove_file(journal_path).await;
    Ok(false)
}

async fn upload_dir(
    sftp: &Arc<SftpSession>,
    local: &Path,
    remote: &str,
    cancel: &AtomicBool,
    done: &mut u64,
    total: u64,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> Result<bool> {
    if !sftp.try_exists(remote.to_string()).await.unwrap_or(false) {
        sftp.create_dir(remote.to_string())
            .await
            .with_context(|| format!("无法创建远端目录：{remote}"))?;
    }
    let mut rd = tokio::fs::read_dir(local).await?;
    while let Some(entry) = rd.next_entry().await? {
        if is_cancelled(cancel) {
            return Ok(true);
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let rpath = join(remote, &name);
        let meta = tokio::fs::symlink_metadata(&path).await?;
        if meta.file_type().is_symlink() {
            // 跳过符号链接，避免上传到自身或循环
            continue;
        }
        if meta.is_dir() {
            if Box::pin(upload_dir(
                sftp, &path, &rpath, cancel, done, total, progress,
            ))
            .await?
            {
                return Ok(true);
            }
        } else {
            let file_len = meta.len();
            if Box::pin(upload_file(
                sftp, &path, &rpath, cancel, *done, total, progress,
            ))
            .await?
            {
                return Ok(true);
            }
            *done = done.saturating_add(file_len);
        }
    }
    Ok(false)
}

fn local_dir_total(path: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(p);
            } else {
                total += meta.len();
            }
        }
    }
    total
}

/// 上传本地文件或目录到远端目录。单文件上传到 `remote_dir/<文件名>`；
/// 目录上传到 `remote_dir/<目录名>/...`。
/// 单文件传输支持多流并发与断点续传。
pub async fn upload(
    sftp: &Arc<SftpSession>,
    local: &str,
    remote_dir: &str,
    cancel: &AtomicBool,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> Result<String> {
    let src = PathBuf::from(local);
    let meta = tokio::fs::symlink_metadata(&src)
        .await
        .with_context(|| format!("本地路径不存在：{}", src.display()))?;
    let mut done = 0u64;
    if meta.is_dir() {
        let remote = join(remote_dir, &basename(local));
        let total = local_dir_total(&src);
        if Box::pin(upload_dir(
            sftp, &src, &remote, cancel, &mut done, total, progress,
        ))
        .await?
        {
            bail!("已取消");
        }
        Ok(remote)
    } else {
        let remote = join(remote_dir, &basename(local));
        let total = meta.len();
        if Box::pin(upload_file(
            sftp, &src, &remote, cancel, 0, total, progress,
        ))
        .await?
        {
            bail!("已取消");
        }
        Ok(remote)
    }
}

/// 远端路径拼接，始终保持 POSIX 风格。
pub fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() || dir == "/" {
        format!("/{name}")
    } else if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// 取路径最后一段作为文件名
pub fn basename(path: &str) -> String {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_string()
}

/// 将远端路径解析为绝对路径；相对路径按 SFTP 主目录展开。
pub async fn absolute_remote(sftp: &SftpSession, path: &str) -> String {
    let raw = path.trim();
    if raw.starts_with('/') {
        return norm_path(raw);
    }
    if let Some(home) = home(sftp).await {
        if raw.is_empty() || raw == "." {
            return home;
        }
        let joined = join(&home, raw.trim_start_matches("./"));
        return norm_path(&joined);
    }
    if raw.is_empty() || raw == "." {
        ".".to_string()
    } else {
        norm_path(raw)
    }
}

#[allow(dead_code)]
pub fn parent_of(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/".to_string();
    }
    match trimmed.rfind('/') {
        Some(0) => "/".to_string(),
        Some(i) => trimmed[..i].to_string(),
        None => ".".to_string(),
    }
}

/// 新建空文件（同名已存在时报错）。
pub async fn create_file(sftp: &SftpSession, remote: &str) -> Result<()> {
    if sftp.try_exists(remote.to_string()).await.unwrap_or(false) {
        bail!("目标文件已存在：{remote}");
    }
    let f = sftp
        .open_with_flags(
            remote.to_string(),
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
        )
        .await
        .with_context(|| format!("无法创建文件：{remote}"))?;
    let _ = f.close().await;
    Ok(())
}

/// 读取远端文本文件（最多 2 MB，检测二进制与 UTF-8）。
pub async fn read_text(sftp: &SftpSession, remote: &str) -> Result<String> {
    let meta = sftp
        .metadata(remote.to_string())
        .await
        .with_context(|| format!("无法访问远端文件：{remote}"))?;
    if meta.file_type().is_dir() {
        bail!("目录不能作为文本编辑");
    }
    localfs::check_text_size(meta.len())?;
    let mut f = sftp
        .open(remote.to_string())
        .await
        .with_context(|| format!("无法读取远端文件：{remote}"))?;
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes).await?;
    let _ = f.close().await;
    localfs::decode_text_bytes(bytes)
}

/// 覆盖保存远端文本文件。
pub async fn write_text(sftp: &SftpSession, remote: &str, content: &str) -> Result<()> {
    if content.len() as u64 > localfs::TEXT_LIMIT {
        bail!("内容超过 2 MB，内置编辑器无法保存");
    }
    let mut f = sftp
        .open_with_flags(
            remote.to_string(),
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
        )
        .await
        .with_context(|| format!("无法写入远端文件：{remote}"))?;
    f.write_all(content.as_bytes()).await?;
    f.flush().await?;
    let _ = f.close().await;
    Ok(())
}

/// 流式计算远端文件 SHA-256。
pub async fn sha256_remote(sftp: &SftpSession, remote: &str) -> Result<String> {
    let meta = sftp
        .metadata(remote.to_string())
        .await
        .with_context(|| format!("无法访问远端文件：{remote}"))?;
    if meta.file_type().is_dir() {
        bail!("目录不能计算 SHA-256");
    }
    let mut f = sftp
        .open(remote.to_string())
        .await
        .with_context(|| format!("无法读取远端文件：{remote}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; CHUNK];
    loop {
        let n = f.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let _ = f.close().await;
    let digest = hasher.finalize();
    Ok(localfs::hex(&digest))
}

/// 递归删除远端文件或目录（跳过符号链接目录，不跟随进入）。
pub async fn remove_recursive(sftp: &SftpSession, remote: &str) -> Result<()> {
    let meta = sftp
        .symlink_metadata(remote.to_string())
        .await
        .with_context(|| format!("远端路径不存在：{remote}"))?;
    let ft = meta.file_type();
    if ft.is_dir() && !ft.is_symlink() {
        for entry in sftp
            .read_dir(remote.to_string())
            .await
            .with_context(|| format!("无法读取目录：{remote}"))?
        {
            let name = entry.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let child = join(remote, &name);
            Box::pin(remove_recursive(sftp, &child)).await?;
        }
        sftp.remove_dir(remote.to_string())
            .await
            .with_context(|| format!("无法删除目录：{remote}"))?;
    } else {
        sftp.remove_file(remote.to_string())
            .await
            .with_context(|| format!("无法删除：{remote}"))?;
    }
    Ok(())
}

fn norm_path(p: &str) -> String {
    let t = p.trim_end_matches('/');
    if t.is_empty() {
        "/".to_string()
    } else {
        t.to_string()
    }
}

/// 远端目录内生成不冲突的新路径：重名时追加 (1)、(2)。
pub async fn unique_remote(sftp: &SftpSession, dir: &str, name: &str) -> Result<String> {
    let first = join(dir, name);
    if !sftp.try_exists(first.clone()).await.unwrap_or(false) {
        return Ok(first);
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    for n in 1..=999 {
        let candidate = join(dir, &format!("{stem} ({n}){ext}"));
        if !sftp.try_exists(candidate.clone()).await.unwrap_or(false) {
            return Ok(candidate);
        }
    }
    for n in 1000..=9999 {
        let candidate = join(dir, &format!("{stem} ({n}){ext}"));
        if !sftp.try_exists(candidate.clone()).await.unwrap_or(false) {
            return Ok(candidate);
        }
    }
    bail!("无法生成唯一的远端文件名，请清理同名文件后重试");
}

async fn copy_sftp_file(sftp: &SftpSession, from: &str, to: &str) -> Result<()> {
    let mut src = sftp
        .open(from.to_string())
        .await
        .with_context(|| format!("无法读取：{from}"))?;
    let mut dst = sftp
        .open_with_flags(
            to.to_string(),
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
        )
        .await
        .with_context(|| format!("无法写入远端：{to}"))?;
    let mut buf = vec![0u8; CHUNK];
    loop {
        let n = src.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).await?;
    }
    dst.flush().await?;
    let _ = src.close().await;
    let _ = dst.close().await;
    Ok(())
}

fn copy_sftp_dir<'a>(
    sftp: &'a SftpSession,
    from: &'a str,
    to: &'a str,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<()>> + Send + 'a>> {
    Box::pin(async move {
        if !sftp.try_exists(to.to_string()).await.unwrap_or(false) {
            sftp.create_dir(to.to_string())
                .await
                .with_context(|| format!("无法创建远端目录：{to}"))?;
        }
        for entry in sftp
            .read_dir(from.to_string())
            .await
            .with_context(|| format!("无法读取目录：{from}"))?
        {
            let name = entry.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let ft = entry.metadata().file_type();
            if ft.is_symlink() {
                // 不复制符号链接，避免递归环
                continue;
            }
            let child_from = join(from, &name);
            let child_to = join(to, &name);
            if ft.is_dir() {
                copy_sftp_dir(sftp, &child_from, &child_to).await?;
            } else {
                copy_sftp_file(sftp, &child_from, &child_to).await?;
            }
        }
        Ok(())
    })
}

/// 复制 / 移动远端文件或目录到目标目录（重名自动编号）。
pub async fn paste(
    sftp: &SftpSession,
    sources: Vec<String>,
    dest_dir: &str,
    move_it: bool,
) -> Result<Vec<String>> {
    if sources.is_empty() {
        return Ok(Vec::new());
    }
    let dest = norm_path(dest_dir);
    let dest_meta = sftp
        .metadata(dest.clone())
        .await
        .with_context(|| format!("目标目录不存在：{dest_dir}"))?;
    if !dest_meta.file_type().is_dir() {
        bail!("目标不是目录：{dest_dir}");
    }
    let mut out = Vec::new();
    for source in sources {
        let src = norm_path(&source);
        let meta = sftp
            .symlink_metadata(src.clone())
            .await
            .with_context(|| format!("源文件不存在：{src}"))?;
        let ft = meta.file_type();
        let is_dir = ft.is_dir() && !ft.is_symlink();
        if is_dir {
            let prefix = format!("{}/", src.trim_end_matches('/'));
            if dest == src || dest.starts_with(&prefix) {
                bail!(
                    "不能把文件夹{}到它自身内部：{src}",
                    if move_it { "移动" } else { "复制" }
                );
            }
        }
        let name = basename(&src);
        let parent = norm_path(&parent_of(&src));
        if move_it && parent == dest {
            continue;
        }
        let target = unique_remote(sftp, &dest, &name).await?;
        if target == src {
            bail!("源文件和目标位置相同：{src}");
        }
        if move_it {
            match sftp.rename(src.clone(), target.clone()).await {
                Ok(_) => {}
                Err(_) => {
                    if is_dir {
                        copy_sftp_dir(sftp, &src, &target).await?;
                    } else {
                        copy_sftp_file(sftp, &src, &target).await?;
                    }
                    Box::pin(remove_recursive(sftp, &src)).await?;
                }
            }
        } else if is_dir {
            copy_sftp_dir(sftp, &src, &target).await?;
        } else {
            copy_sftp_file(sftp, &src, &target).await?;
        }
        out.push(target);
    }
    Ok(out)
}

// ---------- 权限与所有者 ----------

/// 读取远端路径的权限与所有者信息（uid / gid 为数字，名字由命令层按需补全）。
pub async fn stat(sftp: &SftpSession, remote: &str) -> Result<FileMeta> {
    let clean = norm_path(remote);
    let meta = sftp
        .metadata(clean.clone())
        .await
        .with_context(|| format!("无法访问远端路径：{clean}"))?;
    let ft = meta.file_type();
    let mode = meta.permissions.unwrap_or(0) & 0o7777;
    let uid = meta.uid;
    let gid = meta.gid;
    let owner = meta
        .user
        .clone()
        .unwrap_or_else(|| uid.map(|v| v.to_string()).unwrap_or_default());
    let group = meta
        .group
        .clone()
        .unwrap_or_else(|| gid.map(|v| v.to_string()).unwrap_or_default());
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Ok(FileMeta {
        mode,
        uid,
        gid,
        owner,
        group,
        size: if ft.is_dir() { 0 } else { meta.len() },
        modified,
        is_dir: ft.is_dir(),
        is_link: ft.is_symlink(),
        unix: true,
    })
}

/// 先收集完整路径列表再修改，避免先去掉目录的执行权限后无法继续遍历子项。
async fn collect_paths(sftp: &SftpSession, root: &str, recursive: bool) -> Result<Vec<String>> {
    let meta = sftp
        .symlink_metadata(root.to_string())
        .await
        .with_context(|| format!("远端路径不存在：{root}"))?;
    let ft = meta.file_type();
    let mut out = vec![root.to_string()];
    if !recursive || !ft.is_dir() || ft.is_symlink() {
        return Ok(out);
    }
    let mut stack = vec![root.to_string()];
    while let Some(dir) = stack.pop() {
        let entries = sftp
            .read_dir(dir.clone())
            .await
            .with_context(|| format!("无法读取远端目录：{dir}"))?;
        for entry in entries {
            let name = entry.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let ft = entry.metadata().file_type();
            // 递归时跳过符号链接，避免 setstat 跟随链接改到目标
            if ft.is_symlink() {
                continue;
            }
            let child = join(&dir, &name);
            out.push(child.clone());
            if ft.is_dir() {
                stack.push(child);
            }
        }
    }
    Ok(out)
}

fn sftp_perm_err(action: &str, path: &str, msg: &str) -> anyhow::Error {
    if msg.to_ascii_lowercase().contains("permission denied") {
        anyhow::anyhow!("{action}失败：{path}（远端权限不足，通常需要 root 权限或文件所有者身份）")
    } else {
        anyhow::anyhow!("{action}失败：{path}（{msg}）")
    }
}

/// 修改远端文件 / 目录权限（chmod，SFTP setstat permissions）。
pub async fn set_perms(sftp: &SftpSession, remote: &str, mode: u32, recursive: bool) -> Result<()> {
    if mode > 0o7777 {
        bail!("无效的权限值：{:o}（应为 0–7777 的八进制权限）", mode);
    }
    let clean = norm_path(remote);
    let paths = collect_paths(sftp, &clean, recursive).await?;
    for p in paths.into_iter().rev() {
        let mut attrs = FileAttributes::default();
        attrs.permissions = Some(mode);
        if let Err(e) = sftp.set_metadata(p.clone(), attrs).await {
            return Err(sftp_perm_err("修改权限", &p, &e.to_string()));
        }
    }
    Ok(())
}

/// 修改远端文件 / 目录所有者和所属组（chown，SFTP setstat uid/gid）。
/// 只改其中一项时会读取并保留另一项的当前值。
pub async fn set_owner(
    sftp: &SftpSession,
    remote: &str,
    uid: Option<u32>,
    gid: Option<u32>,
    recursive: bool,
) -> Result<()> {
    if uid.is_none() && gid.is_none() {
        bail!("没有指定要修改的所有者或所属组");
    }
    let clean = norm_path(remote);
    let paths = collect_paths(sftp, &clean, recursive).await?;
    for p in paths.into_iter().rev() {
        let cur = sftp
            .metadata(p.clone())
            .await
            .with_context(|| format!("无法读取远端属性：{p}"))?;
        let next_uid = match (uid, cur.uid) {
            (Some(u), _) => u,
            (None, Some(c)) => c,
            (None, None) => bail!("无法读取 {p} 的当前所有者，不能安全地只修改所属组"),
        };
        let next_gid = match (gid, cur.gid) {
            (Some(g), _) => g,
            (None, Some(c)) => c,
            (None, None) => bail!("无法读取 {p} 的当前所属组，不能安全地只修改所有者"),
        };
        let mut attrs = FileAttributes::default();
        attrs.uid = Some(next_uid);
        attrs.gid = Some(next_gid);
        if let Err(e) = sftp.set_metadata(p.clone(), attrs).await {
            return Err(sftp_perm_err("修改所有者", &p, &e.to_string()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn join_keeps_posix_paths() {
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("", "etc"), "/etc");
        assert_eq!(join("/home/user", "a.txt"), "/home/user/a.txt");
        assert_eq!(join("/home/user/", "a.txt"), "/home/user/a.txt");
    }

    #[test]
    fn basename_handles_both_separators() {
        assert_eq!(basename("/home/user/file.txt"), "file.txt");
        assert_eq!(basename("/home/user/dir/"), "dir");
        assert_eq!(basename("C:\\Users\\demo\\Desktop\\folder\\"), "folder");
        assert_eq!(basename("plain"), "plain");
    }

    #[test]
    fn parent_of_strips_last_segment() {
        assert_eq!(parent_of("/home/user/file"), "/home/user");
        assert_eq!(parent_of("/a"), "/");
        assert_eq!(parent_of("/"), "/");
        assert_eq!(parent_of("foo"), ".");
        assert_eq!(parent_of("dir/foo"), "dir");
    }

    #[test]
    fn local_dir_total_skips_symlinks_and_sums_files() {
        let base = std::env::temp_dir().join(format!(
            "acshell-sftp-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let sub = base.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(base.join("a.txt"), b"12345").unwrap();
        std::fs::write(sub.join("b.txt"), b"1234567").unwrap();
        assert_eq!(local_dir_total(&base), 12);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn transfer_chunks_cover_whole_file() {
        assert_eq!(chunk_count(0, PART_CHUNK), 0);
        assert_eq!(chunk_count(PART_CHUNK, PART_CHUNK), 1);
        assert_eq!(chunk_count(PART_CHUNK + 1, PART_CHUNK), 2);
        assert_eq!(chunk_len(PART_CHUNK + 1, PART_CHUNK, 0), PART_CHUNK);
        assert_eq!(chunk_len(PART_CHUNK + 1, PART_CHUNK, 1), 1);
        assert_eq!(chunk_len(PART_CHUNK + 1, PART_CHUNK, 2), 0);
    }

    #[test]
    fn journal_dedups_and_drops_invalid_chunks() {
        let size = PART_CHUNK * 2 + 10;
        let j = PartJournal {
            v: 1,
            chunk: PART_CHUNK,
            size,
            sig: "size:1024".into(),
            done: vec![2, 0, 2, 99],
            partial: Vec::new(),
        };
        assert!(j.valid(size, "size:1024"));
        assert!(!j.valid(size, "size:2048"));
        assert!(!j.valid(size + 1, "size:1024"));
        assert_eq!(load_done_chunks(&j, size), vec![0, 2]);
    }

    #[test]
    fn journal_keeps_partial_chunk_progress() {
        let size = PART_CHUNK * 2 + 100;
        let j = PartJournal {
            v: 1,
            chunk: PART_CHUNK,
            size,
            sig: "size:1024".into(),
            done: vec![0],
            partial: vec![
                PartialChunk { idx: 1, bytes: 100 },
                PartialChunk { idx: 1, bytes: 300 },
                PartialChunk { idx: 0, bytes: 50 },
                PartialChunk { idx: 2, bytes: 10 },
                PartialChunk { idx: 2, bytes: 0 },
                PartialChunk { idx: 3, bytes: 10 },
            ],
        };
        let done: HashSet<u64> = load_done_chunks(&j, size).into_iter().collect();
        assert_eq!(load_partial_chunks(&j, &done, size), vec![(1, 300), (2, 10)]);

        let mut next = j.clone();
        mark_done_in_journal(&mut next, 1);
        assert!(next.partial.iter().all(|p| p.idx != 1));
        assert!(next.done.contains(&1));

        let mut fresh = PartJournal::fresh(size, "size:1024".into());
        mark_partial_in_journal(&mut fresh, 2, 5, chunk_len(size, PART_CHUNK, 2));
        assert_eq!(fresh.partial.len(), 1);
        mark_partial_in_journal(&mut fresh, 2, chunk_len(size, PART_CHUNK, 2), chunk_len(size, PART_CHUNK, 2));
        assert!(fresh.partial.is_empty());
    }

    #[test]
    fn part_and_journal_paths_are_hidden_sidecars() {
        assert_eq!(
            local_part_path(Path::new("/tmp/a.bin")),
            PathBuf::from("/tmp/.a.bin.acshell-part")
        );
        assert_eq!(
            local_journal_path(Path::new("/tmp/a.bin")),
            PathBuf::from("/tmp/.a.bin.acshell-part.json")
        );
        assert_eq!(remote_part_path("/home/u/a.bin"), "/home/u/.a.bin.acshell-part");
        assert_eq!(
            remote_journal_path("/home/u/a.bin"),
            "/home/u/.a.bin.acshell-part.json"
        );
    }
}
