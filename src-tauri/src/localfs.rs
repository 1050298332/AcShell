//! 本机终端使用的本地文件系统操作：目录浏览、新建、重命名、删除、导入 / 另存为。
//! 所有路径都只在本机处理，不经过任何网络。

use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[cfg(unix)]
use std::ffi::{CStr, CString};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};

use anyhow::{bail, Context, Result};
use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::model::{Account, AccountLists, FileEntry, FileMeta};

/// 内置文本编辑器允许打开的最大文件大小（2 MB）。
pub const TEXT_LIMIT: u64 = 2 * 1024 * 1024;

/// 压缩包类型（本地解压 / 远端解压共用判定）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArchiveKind {
    Zip,
    Tar,
    TarGz,
    Gz,
}

pub fn archive_kind(name: &str) -> Option<ArchiveKind> {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        Some(ArchiveKind::TarGz)
    } else if lower.ends_with(".zip") {
        Some(ArchiveKind::Zip)
    } else if lower.ends_with(".tar") {
        Some(ArchiveKind::Tar)
    } else if lower.ends_with(".gz") {
        Some(ArchiveKind::Gz)
    } else {
        None
    }
}

/// 去掉压缩扩展名：`a.tar.gz` -> `a`，`b.zip` -> `b`。
pub fn archive_stem(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    for ext in [".tar.gz", ".tgz", ".tar", ".zip", ".gz"] {
        if lower.ends_with(ext) {
            return name[..name.len() - ext.len()].to_string();
        }
    }
    name.to_string()
}

/// 判断文件大小是否在内置编辑器允许范围内，并检测二进制内容。
pub fn check_text_size(len: u64) -> Result<()> {
    if len > TEXT_LIMIT {
        bail!(
            "文件过大（{:.1} MB），内置编辑器仅支持 2 MB 以内的文本文件",
            len as f64 / 1_048_576.0
        );
    }
    Ok(())
}

pub fn decode_text_bytes(bytes: Vec<u8>) -> Result<String> {
    if bytes.iter().take(8192).any(|b| *b == 0) {
        bail!("这看起来是二进制文件，无法用文本编辑器打开");
    }
    String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("不是 UTF-8 编码的文本文件"))
}

pub fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(s, "{:02x}", b);
    }
    s
}

/// 解析用户输入的路径：空或 `~` 指向家目录，并支持 `~/xxx`。
pub fn expand(path: &str) -> PathBuf {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return dirs::home_dir()
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| PathBuf::from("."));
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn home_string() -> String {
    dirs::home_dir()
        .or_else(|| std::env::current_dir().ok())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "/".to_string())
}

/// 列目录。路径不存在、无权限或不是目录时返回清晰的中文错误。
pub async fn list(path: &str) -> Result<Vec<FileEntry>> {
    let raw = expand(path);
    let base = tokio::fs::canonicalize(&raw)
        .await
        .with_context(|| format!("无法访问目录：{}", raw.display()))?;
    let mut rd = tokio::fs::read_dir(&base)
        .await
        .with_context(|| format!("无法读取目录：{}", base.display()))?;
    let mut out = Vec::new();
    while let Some(entry) = rd.next_entry().await? {
        let p = entry.path();
        let sym = tokio::fs::symlink_metadata(&p).await.ok();
        let is_link = sym
            .as_ref()
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        // 符号链接尽量跟随目标；悬空链接退回链接自身的信息，便于用户看到并删除
        let meta = match tokio::fs::metadata(&p).await {
            Ok(m) => m,
            Err(_) => match sym {
                Some(m) => m,
                None => continue,
            },
        };
        let is_dir = meta.is_dir();
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        out.push(FileEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            path: p.to_string_lossy().to_string(),
            is_dir,
            is_link,
            size: if is_dir { 0 } else { meta.len() },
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

pub fn home() -> String {
    home_string()
}

pub async fn mkdir(path: &str) -> Result<()> {
    let p = expand(path);
    tokio::fs::create_dir(&p)
        .await
        .with_context(|| format!("无法创建目录：{}", p.display()))?;
    Ok(())
}

pub async fn rename(from: &str, to: &str) -> Result<()> {
    let src = expand(from);
    let dst = expand(to);
    if !src.exists() && tokio::fs::symlink_metadata(&src).await.is_err() {
        bail!("路径不存在：{}", src.display());
    }
    if tokio::fs::symlink_metadata(&dst).await.is_ok() {
        bail!("目标名称已存在：{}", dst.display());
    }
    tokio::fs::rename(&src, &dst)
        .await
        .with_context(|| format!("重命名失败：{}", src.display()))?;
    Ok(())
}

async fn remove_path(p: &Path) -> Result<()> {
    let meta = tokio::fs::symlink_metadata(p)
        .await
        .with_context(|| format!("路径不存在：{}", p.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        tokio::fs::remove_file(p)
            .await
            .with_context(|| format!("无法删除：{}", p.display()))?;
    } else {
        tokio::fs::remove_dir_all(p)
            .await
            .with_context(|| format!("无法删除目录：{}", p.display()))?;
    }
    Ok(())
}

/// 删除文件或目录（目录会连同其中内容一起删除，前端会先弹出危险确认）。
pub async fn remove(path: &str) -> Result<()> {
    let p = expand(path);
    remove_path(&p).await
}

/// 新建空文本文件（不允许覆盖已存在的文件）。
pub async fn create_file(path: &str) -> Result<()> {
    let p = expand(path);
    tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&p)
        .await
        .with_context(|| format!("无法创建文件（同名文件可能已存在）：{}", p.display()))?;
    Ok(())
}

/// 原子替换目标文件：Unix 使用同目录 rename，Windows 使用 MoveFileExW 覆盖。
pub fn atomic_replace(tmp: &Path, dest: &Path) -> Result<()> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        extern "system" {
            fn MoveFileExW(
                lpExistingFileName: *const u16,
                lpNewFileName: *const u16,
                dwFlags: u32,
            ) -> i32;
        }
        const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
        const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
        let from: Vec<u16> = tmp
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let to: Vec<u16> = dest
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error())
                .with_context(|| format!("无法替换文件：{}", dest.display()));
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::fs::rename(tmp, dest)
            .with_context(|| format!("无法替换文件：{}", dest.display()))
    }
}

#[cfg(target_os = "windows")]
fn shell_open(target: &std::ffi::OsStr) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lpOperation: *const u16,
            lpFile: *const u16,
            lpParameters: *const u16,
            lpDirectory: *const u16,
            nShowCmd: i32,
        ) -> isize;
    }
    const SW_SHOWNORMAL: i32 = 1;
    let file: Vec<u16> = target
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let op: Vec<u16> = "open"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let rc = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if rc <= 32 {
        bail!("无法打开：{}", target.to_string_lossy());
    }
    Ok(())
}

/// 用系统默认浏览器打开外部链接，仅允许 http / https。
pub fn open_url(url: &str) -> Result<()> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        bail!("不支持的链接：{url}");
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("链接包含不允许的字符：{url}");
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .spawn()
            .with_context(|| format!("无法打开链接：{url}"))?;
    }
    #[cfg(target_os = "windows")]
    {
        shell_open(std::ffi::OsStr::new(url))
            .with_context(|| format!("无法打开链接：{url}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .with_context(|| format!("无法打开链接（请确认已安装 xdg-open）：{url}"))?;
    }
    Ok(())
}

/// 用系统默认程序打开文件或目录。
pub fn open_with_default(path: &str) -> Result<()> {
    let p = expand(path);
    if std::fs::symlink_metadata(&p).is_err() {
        bail!("路径不存在：{}", p.display());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&p)
            .spawn()
            .with_context(|| format!("无法打开：{}", p.display()))?;
    }
    #[cfg(target_os = "windows")]
    {
        shell_open(p.as_os_str()).with_context(|| format!("无法打开：{}", p.display()))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&p)
            .spawn()
            .with_context(|| format!("无法打开（请确认已安装 xdg-open）：{}", p.display()))?;
    }
    Ok(())
}

/// 在系统文件管理器中显示该文件 / 文件夹。
pub fn reveal(path: &str) -> Result<()> {
    let p = expand(path);
    if std::fs::symlink_metadata(&p).is_err() {
        bail!("路径不存在：{}", p.display());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&p)
            .spawn()
            .context("无法打开访达")?;
    }
    #[cfg(target_os = "windows")]
    {
        let mut arg = std::ffi::OsString::from("/select,");
        arg.push(&p);
        std::process::Command::new("explorer")
            .arg(arg)
            .spawn()
            .context("无法打开资源管理器")?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = p.parent().unwrap_or(&p);
        std::process::Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .context("无法打开文件管理器")?;
    }
    Ok(())
}

/// 读取文本文件（最多 2 MB，检测二进制与 UTF-8）。
pub async fn read_text(path: &str) -> Result<String> {
    let p = expand(path);
    let meta = tokio::fs::metadata(&p)
        .await
        .with_context(|| format!("无法访问：{}", p.display()))?;
    if meta.is_dir() {
        bail!("目录不能作为文本编辑");
    }
    check_text_size(meta.len())?;
    let bytes = tokio::fs::read(&p)
        .await
        .with_context(|| format!("无法读取：{}", p.display()))?;
    decode_text_bytes(bytes)
}

/// 保存文本文件内容（覆盖写入）。
pub async fn write_text(path: &str, content: &str) -> Result<()> {
    if content.len() as u64 > TEXT_LIMIT {
        bail!("内容超过 2 MB，内置编辑器无法保存");
    }
    let p = expand(path);
    tokio::fs::write(&p, content.as_bytes())
        .await
        .with_context(|| format!("无法保存：{}", p.display()))?;
    Ok(())
}

/// 计算文件 SHA-256（流式读取）。
pub async fn sha256_file(path: &str) -> Result<String> {
    let p = expand(path);
    let meta = tokio::fs::metadata(&p)
        .await
        .with_context(|| format!("无法访问：{}", p.display()))?;
    if meta.is_dir() {
        bail!("目录不能计算 SHA-256");
    }
    let mut file = tokio::fs::File::open(&p)
        .await
        .with_context(|| format!("无法读取：{}", p.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(hex(&digest))
}

/// 复制 / 移动若干文件或目录到目标目录（重名自动追加 (1)、(2)）。
pub async fn paste(sources: Vec<String>, dest_dir: &str, move_it: bool) -> Result<Vec<String>> {
    if sources.is_empty() {
        return Ok(Vec::new());
    }
    let dest_raw = expand(dest_dir);
    let dest = tokio::fs::canonicalize(&dest_raw)
        .await
        .with_context(|| format!("目标目录不存在：{}", dest_raw.display()))?;
    if !tokio::fs::metadata(&dest).await?.is_dir() {
        bail!("目标不是目录：{}", dest.display());
    }
    let mut out = Vec::new();
    for source in sources {
        let src_raw = expand(&source);
        let src = tokio::fs::canonicalize(&src_raw)
            .await
            .with_context(|| format!("源文件不存在：{}", src_raw.display()))?;
        if is_inside(&src, &dest) {
            bail!(
                "不能把文件夹{}到它自身内部：{}",
                if move_it { "移动" } else { "复制" },
                src.display()
            );
        }
        let name = src.file_name().context("无法确定文件名")?.to_os_string();
        if move_it && src.parent() == Some(dest.as_path()) {
            // 剪切后粘贴回原目录：无需操作
            continue;
        }
        let target = if path_exists(&dest.join(&name)) {
            unique_target(&dest, &name, &src)?
        } else {
            dest.join(&name)
        };
        if target == src {
            bail!("源文件和目标位置相同：{}", src.display());
        }
        if move_it {
            match tokio::fs::rename(&src, &target).await {
                Ok(_) => {}
                Err(_) => {
                    Box::pin(copy_recursive(&src, &target)).await?;
                    remove_path(&src).await?;
                }
            }
        } else {
            Box::pin(copy_recursive(&src, &target)).await?;
        }
        out.push(target.to_string_lossy().to_string());
    }
    Ok(out)
}

fn push_zip_entry(
    zip: &mut ZipWriter<File>,
    abs: &Path,
    arc_name: &str,
    options: SimpleFileOptions,
) -> Result<()> {
    let meta = std::fs::symlink_metadata(abs)
        .with_context(|| format!("无法读取：{}", abs.display()))?;
    if meta.file_type().is_symlink() {
        // 跳过符号链接，避免压缩时跟随链接造成循环
        return Ok(());
    }
    if meta.is_dir() {
        let dir_name = format!("{}/", arc_name.trim_end_matches('/'));
        zip.add_directory(&dir_name, options)
            .with_context(|| format!("写入压缩包失败：{}", arc_name))?;
        let mut entries: Vec<_> = std::fs::read_dir(abs)?.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().to_string();
            let child = format!("{}{}", dir_name, name);
            push_zip_entry(zip, &entry.path(), &child, options)?;
        }
    } else {
        zip.start_file(arc_name, options)
            .with_context(|| format!("写入压缩包失败：{arc_name}"))?;
        let mut f = File::open(abs)?;
        std::io::copy(&mut f, zip)?;
    }
    Ok(())
}

fn path_exists(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

fn unique_zip_target(parent: &Path, stem: &str) -> Result<PathBuf> {
    let first = parent.join(format!("{stem}.zip"));
    if !path_exists(&first) {
        return Ok(first);
    }
    for i in 1..=999 {
        let p = parent.join(format!("{stem} ({i}).zip"));
        if !path_exists(&p) {
            return Ok(p);
        }
    }
    for i in 1000..=9999 {
        let p = parent.join(format!("{stem} ({i}).zip"));
        if !path_exists(&p) {
            return Ok(p);
        }
    }
    bail!("无法生成唯一的压缩包文件名，请清理同名文件后重试");
}

/// 把一个或多个文件 / 目录压缩为 ZIP，默认生成在同级目录（重名自动编号）。返回最终压缩包路径。
pub fn compress_zip(paths: Vec<String>, dest: Option<String>) -> Result<String> {
    if paths.is_empty() {
        bail!("没有可压缩的文件");
    }
    let first_raw = expand(&paths[0]);
    let first_meta = std::fs::symlink_metadata(&first_raw)
        .with_context(|| format!("路径不存在：{}", first_raw.display()))?;
    let parent = first_raw
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    let dest_path = match dest {
        Some(d) if !d.trim().is_empty() => {
            let d = expand(&d);
            if let Some(p) = d.parent() {
                std::fs::create_dir_all(p)?;
            }
            if d.extension().is_none() {
                d.with_extension("zip")
            } else {
                d
            }
        }
        _ => {
            let file_name = first_raw
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "archive".to_string());
            let stem = if first_meta.is_dir() {
                file_name
            } else {
                Path::new(&file_name)
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or(file_name)
            };
            unique_zip_target(&parent, &stem)?
        }
    };
    // 目标路径必须位于源路径之外，且不能与任一源文件相同
    let dest_parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let dest_parent_canon = std::fs::canonicalize(dest_parent)
        .with_context(|| format!("无法访问压缩包目录：{}", dest_parent.display()))?;
    let dest_file_name = dest_path
        .file_name()
        .context("无法确定压缩包文件名")?;
    let dest_norm = dest_parent_canon.join(dest_file_name);
    for raw in &paths {
        let src = expand(raw);
        let src_meta = std::fs::symlink_metadata(&src)
            .with_context(|| format!("路径不存在：{}", src.display()))?;
        let src_canon = std::fs::canonicalize(&src).unwrap_or_else(|_| src.clone());
        if src_canon == dest_norm {
            bail!("压缩包不能覆盖源文件：{}", dest_norm.display());
        }
        if src_meta.is_dir() && dest_norm.starts_with(&src_canon) {
            bail!(
                "压缩包不能保存在被压缩的文件夹内部：{}",
                dest_norm.display()
            );
        }
    }
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dest_path)
        .with_context(|| format!("无法创建压缩包（目标可能已存在）：{}", dest_path.display()))?;
    let write_result = (|| -> Result<()> {
        let mut zip = ZipWriter::new(file);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(0o644);
        for raw in paths {
            let src = expand(&raw);
            let meta = std::fs::symlink_metadata(&src)
                .with_context(|| format!("路径不存在：{}", src.display()))?;
            if meta.file_type().is_symlink() {
                continue;
            }
            let name = src
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "file".to_string());
            push_zip_entry(&mut zip, &src, &name, options)?;
        }
        zip.finish()
            .context("无法完成压缩包写入（请检查磁盘空间）")?;
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = std::fs::remove_file(&dest_path);
        return Err(e);
    }
    Ok(dest_path.to_string_lossy().to_string())
}

const MAX_ARCHIVE_ENTRIES: usize = 50_000;
const MAX_EXTRACT_FILE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_EXTRACT_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_COMPRESSION_RATIO: u64 = 200;
const RATIO_FLOOR_BYTES: u64 = 64 * 1024 * 1024;

struct ExtractBudget {
    entries: usize,
    total: u64,
    limit_total: u64,
}

impl ExtractBudget {
    fn new(compressed_len: u64) -> Self {
        let ratio_limit = compressed_len.saturating_mul(MAX_COMPRESSION_RATIO);
        let limit_total = MAX_EXTRACT_TOTAL_BYTES.min(ratio_limit.max(RATIO_FLOOR_BYTES));
        Self {
            entries: 0,
            total: 0,
            limit_total,
        }
    }

    fn add_entry(&mut self) -> Result<()> {
        self.entries = self.entries.saturating_add(1);
        if self.entries > MAX_ARCHIVE_ENTRIES {
            bail!(
                "压缩包条目过多（超过 {} 项），已中止解压",
                MAX_ARCHIVE_ENTRIES
            );
        }
        Ok(())
    }

    fn add_bytes(&mut self, n: u64) -> Result<()> {
        self.total = self.total.saturating_add(n);
        if self.total > self.limit_total {
            bail!("解压内容超过安全上限（可能为异常压缩包），已中止解压");
        }
        Ok(())
    }
}

fn copy_with_budget<R: Read, W: Write>(
    mut reader: R,
    writer: &mut W,
    budget: &mut ExtractBudget,
) -> Result<u64> {
    let mut buf = [0u8; 64 * 1024];
    let mut written = 0u64;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        written = written.saturating_add(n as u64);
        if written > MAX_EXTRACT_FILE_BYTES {
            bail!("单个解压文件超过 1 GB 安全上限，已中止解压");
        }
        budget.add_bytes(n as u64)?;
        writer.write_all(&buf[..n])?;
    }
    Ok(written)
}

fn extract_zip_file(file: File, dest: &Path, compressed_len: u64) -> Result<()> {
    let mut archive = ZipArchive::new(file).context("不是有效的 ZIP 压缩包")?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        bail!(
            "压缩包条目过多（{} 项，超过 {} 项上限）",
            archive.len(),
            MAX_ARCHIVE_ENTRIES
        );
    }
    let mut budget = ExtractBudget::new(compressed_len);
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .with_context(|| format!("读取 ZIP 第 {} 项失败", i + 1))?;
        budget.add_entry()?;
        if let Some(mode) = entry.unix_mode() {
            // 跳过符号链接条目，避免解压出指向外部路径的链接
            if mode & 0o170000 == 0o120000 {
                continue;
            }
        }
        let Some(rel) = entry.enclosed_name() else {
            continue;
        };
        let out = dest.join(&rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out)?;
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut f = File::create(&out)
            .with_context(|| format!("无法写入：{}", out.display()))?;
        copy_with_budget(&mut entry, &mut f, &mut budget)?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&out, std::fs::Permissions::from_mode(mode & 0o777));
        }
    }
    Ok(())
}

fn extract_tar_reader<R: Read>(reader: R, dest: &Path, compressed_len: u64) -> Result<()> {
    use std::path::Component;
    let mut archive = tar::Archive::new(reader);
    let mut budget = ExtractBudget::new(compressed_len);
    let entries = archive.entries().context("读取 TAR 失败")?;
    for item in entries {
        let mut entry = item.context("解压 TAR 失败")?;
        budget.add_entry()?;
        let path = entry.path().context("读取 TAR 条目路径失败")?.into_owned();
        if path.as_os_str().is_empty() {
            continue;
        }
        if path.is_absolute()
            || path.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            bail!("压缩包包含不安全的路径：{}", path.display());
        }
        let kind = entry.header().entry_type();
        if kind.is_symlink() || kind.is_hard_link() {
            // 不还原链接条目，避免链接指向解压目录之外
            continue;
        }
        let out = dest.join(&path);
        if kind.is_dir() {
            std::fs::create_dir_all(&out)?;
            continue;
        }
        if !kind.is_file() {
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut f = File::create(&out)
            .with_context(|| format!("无法写入：{}", out.display()))?;
        copy_with_budget(&mut entry, &mut f, &mut budget)?;
    }
    Ok(())
}

fn unique_dir_target(parent: &Path, stem: &str) -> Result<PathBuf> {
    let first = parent.join(stem);
    if !path_exists(&first) {
        return Ok(first);
    }
    for i in 1..=999 {
        let p = parent.join(format!("{stem} ({i})"));
        if !path_exists(&p) {
            return Ok(p);
        }
    }
    for i in 1000..=9999 {
        let p = parent.join(format!("{stem} ({i})"));
        if !path_exists(&p) {
            return Ok(p);
        }
    }
    bail!("无法生成唯一的解压目录名，请清理同名目录后重试");
}

struct CleanupPath(PathBuf);

impl Drop for CleanupPath {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn merge_staging(staging: &Path, dest: &Path) -> Result<()> {
    fn check(src: &Path, dst: &Path) -> Result<()> {
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            let from = entry.path();
            let to = dst.join(entry.file_name());
            let meta = std::fs::symlink_metadata(&from)?;
            if meta.is_dir() {
                if path_exists(&to) && !std::fs::symlink_metadata(&to)?.is_dir() {
                    bail!("解压目标中存在同名文件：{}", to.display());
                }
                check(&from, &to)?;
            } else if path_exists(&to) {
                bail!("解压目标中已存在同名文件：{}", to.display());
            }
        }
        Ok(())
    }
    fn merge(src: &Path, dst: &Path) -> Result<()> {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            let from = entry.path();
            let to = dst.join(entry.file_name());
            let meta = std::fs::symlink_metadata(&from)?;
            if meta.is_dir() {
                merge(&from, &to)?;
            } else {
                std::fs::rename(&from, &to)
                    .with_context(|| format!("无法写入解压文件：{}", to.display()))?;
            }
        }
        Ok(())
    }
    check(staging, dest)?;
    merge(staging, dest)?;
    Ok(())
}

/// 解压 zip / tar / tar.gz / tgz / gz。`dest` 为空时解压到压缩包同级的同名文件夹。
/// 返回实际解压到的目录路径。
pub fn extract_archive(archive: &str, dest: Option<String>) -> Result<String> {
    let src = expand(archive);
    let meta = std::fs::metadata(&src)
        .with_context(|| format!("压缩包不存在：{}", src.display()))?;
    if meta.is_dir() {
        bail!("只能解压文件，不能解压目录");
    }
    let compressed_len = meta.len();
    let name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let kind = archive_kind(&name)
        .with_context(|| "不支持的压缩格式（支持 zip / tar / tar.gz / tgz / gz）".to_string())?;
    let parent = src
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    let dest_dir = match dest {
        Some(d) if !d.trim().is_empty() => expand(&d),
        _ => unique_dir_target(&parent, &archive_stem(&name))?,
    };
    if path_exists(&dest_dir) && !std::fs::metadata(&dest_dir)?.is_dir() {
        bail!("解压目标不是目录：{}", dest_dir.display());
    }
    let dest_parent = dest_dir
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dest_parent)
        .with_context(|| format!("无法创建解压目录：{}", dest_parent.display()))?;
    let staging = dest_parent.join(format!(
        ".acshell-extract-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir(&staging)
        .with_context(|| format!("无法创建临时解压目录：{}", staging.display()))?;
    let cleanup = CleanupPath(staging.clone());
    let file = File::open(&src)
        .with_context(|| format!("无法读取压缩包：{}", src.display()))?;
    let extract_result = (|| -> Result<()> {
        match kind {
            ArchiveKind::Zip => extract_zip_file(file, &staging, compressed_len)?,
            ArchiveKind::Tar => extract_tar_reader(file, &staging, compressed_len)?,
            ArchiveKind::TarGz => {
                extract_tar_reader(GzDecoder::new(file), &staging, compressed_len)?
            }
            ArchiveKind::Gz => {
                let out_name = archive_stem(&name);
                let out_path = staging.join(if out_name.is_empty() {
                    "decompressed".to_string()
                } else {
                    out_name
                });
                let mut budget = ExtractBudget::new(compressed_len);
                budget.add_entry()?;
                let mut dec = GzDecoder::new(file);
                let mut out = File::create(&out_path)
                    .with_context(|| format!("无法写入：{}", out_path.display()))?;
                copy_with_budget(&mut dec, &mut out, &mut budget)?;
                out.flush()?;
            }
        }
        Ok(())
    })();
    extract_result?;
    if path_exists(&dest_dir) {
        merge_staging(&staging, &dest_dir)?;
    } else {
        std::fs::rename(&staging, &dest_dir)
            .with_context(|| format!("无法保存解压结果：{}", dest_dir.display()))?;
    }
    drop(cleanup);
    Ok(dest_dir.to_string_lossy().to_string())
}



async fn copy_file(src: &Path, dst: &Path) -> Result<()> {
    if let Some(parent) = dst.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let mut reader = tokio::fs::File::open(src)
        .await
        .with_context(|| format!("无法读取：{}", src.display()))?;
    let mut writer = tokio::fs::File::create(dst)
        .await
        .with_context(|| format!("无法写入：{}", dst.display()))?;
    // 分块拷贝，避免大文件一次性占用内存
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n]).await?;
    }
    writer.flush().await?;
    Ok(())
}

const MAX_COPY_DEPTH: usize = 64;
const MAX_COPY_ENTRIES: usize = 200_000;

/// 递归复制目录或文件。dst 为完整目标路径。
/// 不跟随符号链接（直接跳过），并限制递归深度与条目数量，避免循环或无限复制。
async fn copy_recursive_inner(
    src: &Path,
    dst: &Path,
    depth: usize,
    count: &mut usize,
) -> Result<()> {
    if depth > MAX_COPY_DEPTH {
        bail!("目录层级过深，已中止复制：{}", src.display());
    }
    *count = count.saturating_add(1);
    if *count > MAX_COPY_ENTRIES {
        bail!("文件数量过多（超过 {} 项），已中止复制", MAX_COPY_ENTRIES);
    }
    let meta = tokio::fs::symlink_metadata(src)
        .await
        .with_context(|| format!("无法读取：{}", src.display()))?;
    if meta.file_type().is_symlink() {
        // 跳过符号链接，避免跟随到目录外或形成递归环
        return Ok(());
    }
    if meta.is_dir() {
        tokio::fs::create_dir_all(dst).await?;
        let mut rd = tokio::fs::read_dir(src).await?;
        while let Some(entry) = rd.next_entry().await? {
            let child_src = entry.path();
            let child_dst = dst.join(entry.file_name());
            Box::pin(copy_recursive_inner(&child_src, &child_dst, depth + 1, count)).await?;
        }
    } else {
        copy_file(src, dst).await?;
    }
    Ok(())
}

async fn copy_recursive(src: &Path, dst: &Path) -> Result<()> {
    let mut count = 0usize;
    Box::pin(copy_recursive_inner(src, dst, 0, &mut count)).await
}

/// 判断 target 是否就是 src 或位于 src 目录内部，避免递归复制自身导致无限循环。
fn is_inside(src: &Path, target: &Path) -> bool {
    target == src || target.starts_with(src)
}

fn unique_target(dir: &Path, name: &std::ffi::OsStr, src: &Path) -> Result<PathBuf> {
    let candidate = dir.join(name);
    if !path_exists(&candidate) && candidate != src {
        return Ok(candidate);
    }
    let base = Path::new(name);
    let stem = base
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let ext = base
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    for i in 1..=999 {
        let next = dir.join(format!("{stem} ({i}){ext}"));
        if !path_exists(&next) && next != src {
            return Ok(next);
        }
    }
    for i in 1000..=9999 {
        let next = dir.join(format!("{stem} ({i}){ext}"));
        if !path_exists(&next) && next != src {
            return Ok(next);
        }
    }
    bail!("无法生成唯一的目标文件名，请清理同名文件后重试");
}

/// 把若干外部文件/目录复制进目标目录（重名时自动追加 (1)、(2)）。
pub async fn import(sources: Vec<String>, dest_dir: &str) -> Result<Vec<String>> {
    if sources.is_empty() {
        return Ok(Vec::new());
    }
    let dest_raw = expand(dest_dir);
    let dest = tokio::fs::canonicalize(&dest_raw)
        .await
        .with_context(|| format!("目标目录不存在：{}", dest_raw.display()))?;
    if !tokio::fs::metadata(&dest).await?.is_dir() {
        bail!("目标不是目录：{}", dest.display());
    }
    let mut out = Vec::new();
    for source in sources {
        let src_raw = expand(&source);
        let src = tokio::fs::canonicalize(&src_raw)
            .await
            .with_context(|| format!("源文件不存在：{}", src_raw.display()))?;
        if src == dest || is_inside(&src, &dest) {
            bail!("不能把文件夹复制到它自身内部：{}", src.display());
        }
        let name = src
            .file_name()
            .context("无法确定文件名")?
            .to_os_string();
        let target = if path_exists(&dest.join(&name)) {
            unique_target(&dest, &name, &src)?
        } else {
            dest.join(&name)
        };
        if target == src {
            bail!("源文件和目标位置相同：{}", src.display());
        }
        Box::pin(copy_recursive(&src, &target)).await?;
        out.push(target.to_string_lossy().to_string());
    }
    Ok(out)
}

/// 把本机文件/目录复制到指定路径（另存为）。
pub async fn export(src: &str, dest: &str) -> Result<()> {
    let src_raw = expand(src);
    let src = tokio::fs::canonicalize(&src_raw)
        .await
        .with_context(|| format!("源文件不存在：{}", src_raw.display()))?;
    let dst_raw = expand(dest);
    let dst = if dst_raw.is_absolute() {
        dst_raw
    } else {
        std::env::current_dir()
            .with_context(|| "无法确定当前目录")?
            .join(dst_raw)
    };
    // 目标父目录可能还不存在，补建；再规范化以便比较是否复制到自身
    if let Some(parent) = dst.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let dst_norm = if dst.exists() {
        tokio::fs::canonicalize(&dst).await.unwrap_or(dst.clone())
    } else {
        dst.clone()
    };
    if is_inside(&src, &dst_norm) {
        bail!("不能复制到自身或自身内部：{}", src.display());
    }
    Box::pin(copy_recursive(&src, &dst)).await?;
    Ok(())
}

// ---------- 权限与所有者 ----------

/// 解析 `/etc/passwd` 或 `/etc/group` 内容，提取「名称 + UID / GID」列表。
pub fn parse_accounts(text: &str) -> Vec<Account> {
    let mut out: Vec<Account> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split(':');
        let Some(name) = parts.next().map(str::trim) else {
            continue;
        };
        // 跳过密码占位字段，取第三个字段（UID / GID）
        let Some(raw_id) = parts.nth(1).map(str::trim) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let Ok(id) = raw_id.parse::<u32>() else {
            continue;
        };
        if !out.iter().any(|a| a.name == name) {
            out.push(Account {
                name: name.to_string(),
                id,
            });
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.name.cmp(&b.name)));
    out
}

#[cfg(unix)]
fn lookup_user_uid(name: &str) -> Option<u32> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    if let Ok(id) = name.parse::<u32>() {
        return Some(id);
    }
    let c = CString::new(name).ok()?;
    unsafe {
        let mut pwd: libc::passwd = std::mem::zeroed();
        let mut buf = vec![0 as libc::c_char; 16384];
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = libc::getpwnam_r(
            c.as_ptr(),
            &mut pwd,
            buf.as_mut_ptr(),
            buf.len(),
            &mut result,
        );
        if rc == 0 && !result.is_null() {
            Some(pwd.pw_uid)
        } else {
            None
        }
    }
}

#[cfg(unix)]
fn lookup_group_gid(name: &str) -> Option<u32> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    if let Ok(id) = name.parse::<u32>() {
        return Some(id);
    }
    let c = CString::new(name).ok()?;
    unsafe {
        let mut grp: libc::group = std::mem::zeroed();
        let mut buf = vec![0 as libc::c_char; 16384];
        let mut result: *mut libc::group = std::ptr::null_mut();
        let rc = libc::getgrnam_r(
            c.as_ptr(),
            &mut grp,
            buf.as_mut_ptr(),
            buf.len(),
            &mut result,
        );
        if rc == 0 && !result.is_null() {
            Some(grp.gr_gid)
        } else {
            None
        }
    }
}

#[cfg(unix)]
fn user_name(uid: u32) -> Option<String> {
    unsafe {
        let mut pwd: libc::passwd = std::mem::zeroed();
        let mut buf = vec![0 as libc::c_char; 16384];
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = libc::getpwuid_r(uid, &mut pwd, buf.as_mut_ptr(), buf.len(), &mut result);
        if rc == 0 && !result.is_null() && !pwd.pw_name.is_null() {
            CStr::from_ptr(pwd.pw_name).to_str().ok().map(str::to_string)
        } else {
            None
        }
    }
}

#[cfg(unix)]
fn group_name(gid: u32) -> Option<String> {
    unsafe {
        let mut grp: libc::group = std::mem::zeroed();
        let mut buf = vec![0 as libc::c_char; 16384];
        let mut result: *mut libc::group = std::ptr::null_mut();
        let rc = libc::getgrgid_r(gid, &mut grp, buf.as_mut_ptr(), buf.len(), &mut result);
        if rc == 0 && !result.is_null() && !grp.gr_name.is_null() {
            CStr::from_ptr(grp.gr_name).to_str().ok().map(str::to_string)
        } else {
            None
        }
    }
}

#[cfg(target_os = "macos")]
fn dscl_accounts(kind: &str, attr: &str) -> Vec<Account> {
    let Ok(out) = std::process::Command::new("dscl")
        .args([".", "-list", kind, attr])
        .output()
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut list: Vec<Account> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let Some(pos) = line.rfind(|c: char| c.is_whitespace()) else {
            continue;
        };
        let name = line[..pos].trim();
        let Ok(id) = line[pos..].trim().parse::<u32>() else {
            continue;
        };
        if !name.is_empty() {
            list.push(Account {
                name: name.to_string(),
                id,
            });
        }
    }
    list
}

fn merge_accounts(dst: &mut Vec<Account>, extra: Vec<Account>) {
    for a in extra {
        if !dst.iter().any(|x| x.name == a.name) {
            dst.push(a);
        }
    }
    dst.sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.name.cmp(&b.name)));
}

/// 本机可用的用户 / 用户组候选列表（读取 /etc/passwd、/etc/group，macOS 额外补充 dscl）。
pub fn accounts() -> AccountLists {
    #[cfg(unix)]
    {
        let mut users = std::fs::read_to_string("/etc/passwd")
            .map(|s| parse_accounts(&s))
            .unwrap_or_default();
        let mut groups = std::fs::read_to_string("/etc/group")
            .map(|s| parse_accounts(&s))
            .unwrap_or_default();
        #[cfg(target_os = "macos")]
        {
            let more_users = dscl_accounts("/Users", "UniqueID");
            let more_groups = dscl_accounts("/Groups", "PrimaryGroupID");
            merge_accounts(&mut users, more_users);
            merge_accounts(&mut groups, more_groups);
        }
        AccountLists { users, groups }
    }
    #[cfg(not(unix))]
    {
        AccountLists::default()
    }
}

fn perm_err(action: &str, p: &Path, e: std::io::Error) -> anyhow::Error {
    if e.kind() == std::io::ErrorKind::PermissionDenied {
        anyhow::anyhow!(
            "{action}失败：{}（权限不足，可能需要 root / 管理员权限）",
            p.display()
        )
    } else {
        anyhow::anyhow!("{action}失败：{}（{e}）", p.display())
    }
}

/// 读取路径的权限与所有者信息（符号链接尽量跟随目标）。
pub async fn stat(path: &str) -> Result<FileMeta> {
    let p = expand(path);
    let sym = tokio::fs::symlink_metadata(&p)
        .await
        .with_context(|| format!("路径不存在：{}", p.display()))?;
    let is_link = sym.file_type().is_symlink();
    let meta = match tokio::fs::metadata(&p).await {
        Ok(m) => m,
        Err(_) => sym,
    };
    let is_dir = meta.is_dir();
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    #[cfg(unix)]
    {
        let mode = meta.permissions().mode() & 0o7777;
        let uid = meta.uid();
        let gid = meta.gid();
        Ok(FileMeta {
            mode,
            uid: Some(uid),
            gid: Some(gid),
            owner: user_name(uid).unwrap_or_else(|| uid.to_string()),
            group: group_name(gid).unwrap_or_else(|| gid.to_string()),
            size: if is_dir { 0 } else { meta.len() },
            modified,
            is_dir,
            is_link,
            unix: true,
        })
    }
    #[cfg(not(unix))]
    {
        let writable = !meta.permissions().readonly();
        let mode = if is_dir {
            if writable {
                0o777
            } else {
                0o555
            }
        } else if writable {
            0o666
        } else {
            0o444
        };
        Ok(FileMeta {
            mode,
            uid: None,
            gid: None,
            owner: String::new(),
            group: String::new(),
            size: if is_dir { 0 } else { meta.len() },
            modified,
            is_dir,
            is_link,
            unix: false,
        })
    }
}

/// 先收集全部待处理路径再修改，避免先去掉目录的执行 / 读取权限后无法遍历子项。
async fn collect_paths(root: &Path, recursive: bool) -> Result<Vec<PathBuf>> {
    let meta = tokio::fs::symlink_metadata(root)
        .await
        .with_context(|| format!("路径不存在：{}", root.display()))?;
    let mut out = vec![root.to_path_buf()];
    if !recursive || !meta.is_dir() || meta.file_type().is_symlink() {
        return Ok(out);
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let mut rd = tokio::fs::read_dir(&dir)
            .await
            .with_context(|| format!("无法读取目录：{}", dir.display()))?;
        while let Some(entry) = rd.next_entry().await? {
            let p = entry.path();
            let meta = tokio::fs::symlink_metadata(&p).await.ok();
            let is_link = meta
                .as_ref()
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false);
            // 递归时跳过符号链接，避免 chmod / chown 跟随链接改到目录外的目标
            if is_link {
                continue;
            }
            let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
            out.push(p.clone());
            if is_dir {
                stack.push(p);
            }
        }
    }
    Ok(out)
}

/// 修改文件 / 目录权限（Unix 为 chmod 权限位，Windows 映射为只读属性）。
pub async fn set_perms(path: &str, mode: u32, recursive: bool) -> Result<()> {
    if mode > 0o7777 {
        bail!("无效的权限值：{:o}（应为 0–7777 的八进制权限）", mode);
    }
    let root = expand(path);
    let paths = collect_paths(&root, recursive).await?;
    for p in paths.into_iter().rev() {
        #[cfg(unix)]
        {
            let perms = std::fs::Permissions::from_mode(mode);
            tokio::fs::set_permissions(&p, perms)
                .await
                .map_err(|e| perm_err("修改权限", &p, e))?;
        }
        #[cfg(not(unix))]
        {
            let mut perms = tokio::fs::metadata(&p)
                .await
                .with_context(|| format!("无法访问：{}", p.display()))?
                .permissions();
            perms.set_readonly(mode & 0o200 == 0);
            tokio::fs::set_permissions(&p, perms)
                .await
                .map_err(|e| perm_err("修改权限", &p, e))?;
        }
    }
    Ok(())
}

/// 修改文件 / 目录所有者和所属组（Unix chown；名字或数字 UID / GID 均可）。
pub async fn set_owner(
    path: &str,
    owner: Option<String>,
    group: Option<String>,
    recursive: bool,
) -> Result<()> {
    #[cfg(not(unix))]
    {
        let _ = (path, owner, group, recursive);
        bail!("当前系统不支持设置文件所有者和所属组（仅 macOS / Linux 本机支持）");
    }
    #[cfg(unix)]
    {
        let uid = match owner {
            Some(raw) => {
                let name = raw.trim();
                if name.is_empty() {
                    bail!("所有者不能为空");
                }
                Some(
                    lookup_user_uid(name)
                        .ok_or_else(|| anyhow::anyhow!("找不到用户：{name}（可填写用户名或数字 UID）"))?,
                )
            }
            None => None,
        };
        let gid = match group {
            Some(raw) => {
                let name = raw.trim();
                if name.is_empty() {
                    bail!("所属组不能为空");
                }
                Some(
                    lookup_group_gid(name)
                        .ok_or_else(|| anyhow::anyhow!("找不到用户组：{name}（可填写组名或数字 GID）"))?,
                )
            }
            None => None,
        };
        if uid.is_none() && gid.is_none() {
            bail!("没有指定要修改的所有者或所属组");
        }
        let root = expand(path);
        let paths = collect_paths(&root, recursive).await?;
        for p in paths.into_iter().rev() {
            if let Err(e) = std::os::unix::fs::chown(&p, uid, gid) {
                return Err(perm_err("修改所有者", &p, e));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "acshell-localfs-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn list_sort_and_copy_and_remove() {
        let dir = temp_dir("basic");
        let src = dir.join("src");
        let dst = dir.join("dst");
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("b.txt"), b"hello").unwrap();
        fs::write(src.join("sub").join("a.txt"), b"world").unwrap();

        let list = list(dir.to_str().unwrap()).await.unwrap();
        assert_eq!(list[0].name, "dst");
        assert!(list[0].is_dir);

        let imported = import(
            vec![src.to_string_lossy().to_string()],
            dst.to_str().unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(imported.len(), 1);
        let copied = dst.join("src");
        assert_eq!(fs::read_to_string(copied.join("b.txt")).unwrap(), "hello");
        assert_eq!(
            fs::read_to_string(copied.join("sub").join("a.txt")).unwrap(),
            "world"
        );

        // 同名再导入会自动重命名
        let imported2 = import(
            vec![src.to_string_lossy().to_string()],
            dst.to_str().unwrap(),
        )
        .await
        .unwrap();
        assert!(imported2[0].contains("src (1)"));

        // 不能复制到自身内部
        let nested = import(vec![dst.to_string_lossy().to_string()], copied.to_str().unwrap()).await;
        assert!(nested.is_err());

        remove(copied.to_str().unwrap()).await.unwrap();
        assert!(!copied.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn paste_copy_move_duplicate_and_text_edit() {
        let dir = temp_dir("paste");
        let a = dir.join("a");
        let b = dir.join("b");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let file = a.join("note.txt");
        fs::write(&file, "hello 艾壳").unwrap();

        // 复制到另一目录
        let out = paste(vec![file.to_string_lossy().to_string()], b.to_str().unwrap(), false)
            .await
            .unwrap();
        assert_eq!(out.len(), 1);
        let copied = b.join("note.txt");
        assert_eq!(fs::read_to_string(&copied).unwrap(), "hello 艾壳");

        // 再复制一次自动编号
        let out2 = paste(vec![file.to_string_lossy().to_string()], b.to_str().unwrap(), false)
            .await
            .unwrap();
        assert!(out2[0].ends_with("note (1).txt"));

        // 移动到新目录
        let c = dir.join("c");
        fs::create_dir_all(&c).unwrap();
        let moved = paste(vec![copied.to_string_lossy().to_string()], c.to_str().unwrap(), true)
            .await
            .unwrap();
        assert!(moved[0].ends_with("note.txt"));
        assert!(!copied.exists());
        assert!(c.join("note.txt").exists());

        // 剪切回原目录是空操作
        let same = paste(vec![file.to_string_lossy().to_string()], a.to_str().unwrap(), true)
            .await
            .unwrap();
        assert!(same.is_empty());

        // 文本读写、新建文件与 SHA-256
        let text = read_text(file.to_str().unwrap()).await.unwrap();
        assert_eq!(text, "hello 艾壳");
        write_text(file.to_str().unwrap(), "updated").await.unwrap();
        assert_eq!(read_text(file.to_str().unwrap()).await.unwrap(), "updated");
        let hash = sha256_file(file.to_str().unwrap()).await.unwrap();
        assert_eq!(hash.len(), 64);
        assert_eq!(hash, hex(&Sha256::digest(b"updated")));

        let new_file = dir.join("new.txt");
        create_file(new_file.to_str().unwrap()).await.unwrap();
        assert_eq!(fs::read_to_string(&new_file).unwrap(), "");
        assert!(create_file(new_file.to_str().unwrap()).await.is_err());

        // 二进制检测
        let bin = dir.join("bin.dat");
        fs::write(&bin, [0u8, 1, 2, 3]).unwrap();
        assert!(read_text(bin.to_str().unwrap()).await.is_err());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn zip_compress_and_extract_roundtrip() {
        let dir = temp_dir("zip");
        let src = dir.join("project");
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::write(src.join("a.txt"), b"alpha").unwrap();
        fs::write(src.join("sub").join("b.txt"), b"bravo").unwrap();

        let zip_path = compress_zip(vec![src.to_string_lossy().to_string()], None).unwrap();
        assert!(zip_path.ends_with("project.zip"));
        assert!(std::path::Path::new(&zip_path).exists());

        // 同名再次压缩不覆盖
        let zip_path2 = compress_zip(vec![src.to_string_lossy().to_string()], None).unwrap();
        assert!(zip_path2.ends_with("project (1).zip"));

        let out_dir = dir.join("out");
        let extracted = extract_archive(&zip_path, Some(out_dir.to_string_lossy().to_string()))
            .unwrap();
        assert_eq!(extracted, out_dir.to_string_lossy());
        assert_eq!(fs::read_to_string(out_dir.join("project").join("a.txt")).unwrap(), "alpha");
        assert_eq!(
            fs::read_to_string(out_dir.join("project").join("sub").join("b.txt")).unwrap(),
            "bravo"
        );

        // 默认解压到同名文件夹；源目录 project 已存在时会自动编号
        let auto = extract_archive(&zip_path, None).unwrap();
        assert!(auto.ends_with("project (1)"), "got {auto}");
        let auto2 = extract_archive(&zip_path, None).unwrap();
        assert!(auto2.ends_with("project (2)"), "got {auto2}");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn zip_compress_rejects_self_and_overwrite() {
        let dir = temp_dir("zip-safe");
        let src = dir.join("project");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.txt"), b"alpha").unwrap();

        // 不能把压缩包写进被压缩目录内部
        let inside = src.join("out.zip");
        assert!(compress_zip(
            vec![src.to_string_lossy().to_string()],
            Some(inside.to_string_lossy().to_string())
        )
        .is_err());
        assert!(!inside.exists());

        // 目标已存在时不能覆盖
        let existing = dir.join("existing.zip");
        fs::write(&existing, b"keep").unwrap();
        assert!(compress_zip(
            vec![src.to_string_lossy().to_string()],
            Some(existing.to_string_lossy().to_string())
        )
        .is_err());
        assert_eq!(fs::read(&existing).unwrap(), b"keep");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn extract_rejects_tar_traversal_and_zip_conflicts() {
        let dir = temp_dir("extract-safe");

        // TAR 中包含 ../ 路径时必须拒绝
        let evil = dir.join("evil.tar");
        {
            let file = File::create(&evil).unwrap();
            let mut builder = tar::Builder::new(file);
            let data = b"evil";
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_entry_type(tar::EntryType::Regular);
            let name = b"../evil.txt";
            header.as_old_mut().name[..name.len()].copy_from_slice(name);
            header.set_cksum();
            builder.append(&header, &data[..]).unwrap();
            builder.finish().unwrap();
        }
        let out = dir.join("tar-out");
        assert!(extract_archive(
            &evil.to_string_lossy(),
            Some(out.to_string_lossy().to_string())
        )
        .is_err());
        assert!(!dir.join("evil.txt").exists());
        assert!(!out.exists());

        // ZIP 解压到已有目录时，遇到同名文件必须报错且不覆盖原文件
        let src = dir.join("project");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.txt"), b"new").unwrap();
        let zip_path = compress_zip(vec![src.to_string_lossy().to_string()], None).unwrap();
        let existing = dir.join("existing");
        fs::create_dir_all(existing.join("project")).unwrap();
        fs::write(existing.join("project").join("a.txt"), b"keep").unwrap();
        assert!(extract_archive(
            &zip_path,
            Some(existing.to_string_lossy().to_string())
        )
        .is_err());
        assert_eq!(
            fs::read(existing.join("project").join("a.txt")).unwrap(),
            b"keep"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn copy_recursive_skips_nested_symlinks() {
        let dir = temp_dir("symlink-copy");
        let src = dir.join("src");
        let dst = dir.join("dst");
        let outside = dir.join("outside.txt");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("real.txt"), b"ok").unwrap();
        fs::write(&outside, b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, src.join("link.txt")).unwrap();
        let out = import(
            vec![src.to_string_lossy().to_string()],
            &dst.to_string_lossy(),
        )
        .await
        .unwrap();
        assert_eq!(out.len(), 1);
        let copied = dst.join("src");
        assert_eq!(fs::read(copied.join("real.txt")).unwrap(), b"ok");
        assert!(!copied.join("link.txt").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn tar_gz_and_single_gz_extract() {
        let dir = temp_dir("tar");
        let src = dir.join("bundle");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("hello.txt"), b"tar-content").unwrap();

        // 用 tar + flate2 打包 tar.gz
        let tgz = dir.join("bundle.tar.gz");
        {
            let file = File::create(&tgz).unwrap();
            let enc = flate2::write::GzEncoder::new(file, flate2::Compression::default());
            let mut builder = tar::Builder::new(enc);
            builder.append_dir_all("bundle", &src).unwrap();
            builder.into_inner().unwrap().finish().unwrap();
        }
        let out = dir.join("unpacked");
        extract_archive(&tgz.to_string_lossy(), Some(out.to_string_lossy().to_string())).unwrap();
        assert_eq!(
            fs::read_to_string(out.join("bundle").join("hello.txt")).unwrap(),
            "tar-content"
        );

        // 单文件 .gz
        let plain = dir.join("log.txt");
        fs::write(&plain, b"gzip-me").unwrap();
        let gz = dir.join("log.txt.gz");
        {
            let file = File::create(&gz).unwrap();
            let mut enc = flate2::write::GzEncoder::new(file, flate2::Compression::default());
            enc.write_all(b"gzip-me").unwrap();
            enc.finish().unwrap();
        }
        let out2 = dir.join("gz-out");
        extract_archive(&gz.to_string_lossy(), Some(out2.to_string_lossy().to_string())).unwrap();
        assert_eq!(fs::read_to_string(out2.join("log.txt")).unwrap(), "gzip-me");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn passwd_and_group_parsing() {
        let users = parse_accounts(
            "root:x:0:0:root:/root:/bin/sh\n# comment\ndeploy:x:1000:1000::/home/deploy:/bin/bash\nbad-line\n",
        );
        assert_eq!(users.len(), 2);
        assert_eq!(users[0].name, "root");
        assert_eq!(users[0].id, 0);
        assert_eq!(users[1].name, "deploy");
        assert_eq!(users[1].id, 1000);

        let groups = parse_accounts("root:x:0:\nstaff:x:20:alice,bob\n");
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[1].name, "staff");
        assert_eq!(groups[1].id, 20);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stat_and_set_perms_recursive() {
        let dir = temp_dir("perms");
        let sub = dir.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let file = sub.join("a.txt");
        fs::write(&file, b"hi").unwrap();

        let root_meta = stat(dir.to_str().unwrap()).await.unwrap();
        assert!(root_meta.unix);
        assert!(root_meta.is_dir);
        assert!(root_meta.uid.is_some());
        assert!(!root_meta.owner.is_empty());

        // 目录外目标 + 指向它的符号链接：递归修改不应跟随链接改到目标
        let outside_dir = temp_dir("outside");
        let outside = outside_dir.join("target.txt");
        fs::write(&outside, b"out").unwrap();
        set_perms(outside.to_str().unwrap(), 0o644, false)
            .await
            .unwrap();
        std::os::unix::fs::symlink(&outside, sub.join("link")).unwrap();

        // 递归修改为 750，子文件跟随；先去掉父目录写权限也不应影响遍历
        set_perms(dir.to_str().unwrap(), 0o750, true).await.unwrap();
        assert_eq!(stat(dir.to_str().unwrap()).await.unwrap().mode & 0o777, 0o750);
        assert_eq!(stat(file.to_str().unwrap()).await.unwrap().mode & 0o777, 0o750);
        assert_eq!(stat(outside.to_str().unwrap()).await.unwrap().mode & 0o777, 0o644);

        // 单文件修改不递归
        set_perms(file.to_str().unwrap(), 0o600, false).await.unwrap();
        assert_eq!(stat(file.to_str().unwrap()).await.unwrap().mode & 0o777, 0o600);
        assert_eq!(stat(dir.to_str().unwrap()).await.unwrap().mode & 0o777, 0o750);

        // 无效权限值和无效所有者都会被拒绝
        assert!(set_perms(file.to_str().unwrap(), 0o10000, false).await.is_err());
        assert!(
            set_owner(
                file.to_str().unwrap(),
                Some("no-such-user-acshell".into()),
                None,
                false
            )
            .await
            .is_err()
        );

        // 恢复权限后清理
        set_perms(dir.to_str().unwrap(), 0o755, true).await.unwrap();
        fs::remove_dir_all(&dir).unwrap();
        fs::remove_dir_all(&outside_dir).unwrap();
    }
}
