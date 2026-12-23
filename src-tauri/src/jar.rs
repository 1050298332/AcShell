//! JAR 浏览、YAML 配置编辑保存与按需反编译。
//!
//! - 浏览：列出标准 JAR 与 Spring Boot `BOOT-INF/classes` 条目并分类；
//! - 预览：读取 UTF-8 文本（保留 BOM 与原始换行风格）；
//! - 保存：仅允许 `yml` / `yaml`，覆盖前按设置生成同目录备份，
//!   其余条目通过 `raw_copy_file` 原样保留顺序、压缩方式与元数据；
//! - 反编译：调用随包内置的精简 JRE + Vineflower，按需反编译单个类并缓存。

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use chrono::Local;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Manager;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::localfs;

pub const DEFAULT_BACKUP_TEMPLATE: &str = "{name}.bak.{date}";
const VINEFLOWER_VERSION: &str = "1.12.0";
const VINEFLOWER_SHA256: &str =
    "753fd20d0b33ebf20c327d076e437557da0d8b42f121e1983b9cbe2b5b3e0219";
const BACKUP_VARS: &[&str] = &["name", "date", "time", "datetime", "seq"];
const EXPORT_LIMIT: usize = 16 * 1024 * 1024;
const MAX_CLASS_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SUBSET_BYTES: u64 = 256 * 1024 * 1024;
const MAX_SUBSET_ENTRIES: usize = 4096;
const MAX_JVM_STDERR: usize = 64 * 1024;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JarEntryInfo {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub compressed_size: u64,
    /// class | yaml | text | nestedJar | binary
    pub kind: String,
    pub editable: bool,
    pub decompilable: bool,
    pub note: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JarInfo {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified: i64,
    pub entries: Vec<JarEntryInfo>,
    pub spring_boot: bool,
    pub signed: bool,
    pub nested_jars: usize,
    pub warnings: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JarText {
    pub path: String,
    pub entry: String,
    pub content: String,
    pub size: u64,
    pub bom: bool,
    /// lf | crlf
    pub line_ending: String,
    pub editable: bool,
    pub kind: String,
}

fn default_true() -> bool {
    true
}

fn default_backup_template() -> String {
    DEFAULT_BACKUP_TEMPLATE.to_string()
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JarSaveOptions {
    #[serde(default = "default_true")]
    pub backup_enabled: bool,
    #[serde(default = "default_backup_template")]
    pub backup_template: String,
}

impl Default for JarSaveOptions {
    fn default() -> Self {
        Self {
            backup_enabled: true,
            backup_template: default_backup_template(),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JarSaveResult {
    pub path: String,
    pub entry: String,
    pub size: u64,
    pub modified: i64,
    pub backup_path: Option<String>,
    pub signed: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JarDecompileResult {
    pub path: String,
    pub entry: String,
    pub class_name: String,
    pub source: String,
    pub cached: bool,
    pub decompiler: String,
}

fn modified_secs(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn extension_of(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn is_text_extension(ext: &str) -> bool {
    matches!(
        ext,
        "properties"
            | "xml"
            | "json"
            | "txt"
            | "md"
            | "markdown"
            | "conf"
            | "cfg"
            | "ini"
            | "toml"
            | "sql"
            | "sh"
            | "bash"
            | "zsh"
            | "bat"
            | "cmd"
            | "ps1"
            | "html"
            | "htm"
            | "css"
            | "scss"
            | "less"
            | "js"
            | "mjs"
            | "cjs"
            | "ts"
            | "tsx"
            | "jsx"
            | "vue"
            | "svelte"
            | "csv"
            | "tsv"
            | "log"
            | "env"
            | "mf"
            | "gradle"
            | "kt"
            | "kts"
            | "factories"
            | "imports"
            | "list"
            | "gitignore"
            | "gitattributes"
            | "editorconfig"
            | "dockerfile"
            | "license"
            | "notice"
            | "readme"
            | "changelog"
            | "version"
    )
}

fn is_text_special(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.starts_with("meta-inf/services/")
        || lower.starts_with("meta-inf/spring/")
        || lower == "meta-inf/manifest.mf"
        || lower.ends_with("/manifest.mf")
}

/// 返回 (kind, editable, decompilable, note)。
fn classify_entry(path: &str) -> (&'static str, bool, bool, Option<&'static str>) {
    let ext = extension_of(path);
    if ext == "class" {
        return ("class", false, true, None);
    }
    if ext == "jar" || ext == "war" || ext == "ear" || ext == "zip" {
        let note = if ext == "jar" {
            "暂不支持浏览嵌套 JAR"
        } else {
            "暂不支持浏览嵌套压缩包"
        };
        return ("nestedJar", false, false, Some(note));
    }
    if ext == "yml" || ext == "yaml" {
        return ("yaml", true, false, Some("可编辑"));
    }
    if is_text_extension(&ext) || is_text_special(path) {
        return ("text", false, false, Some("只读预览"));
    }
    // 无扩展名但位于类路径下的 LICENSE / NOTICE 等常见文本文件
    let base = path.rsplit('/').next().unwrap_or(path);
    if !base.is_empty() && !base.contains('.') {
        return ("text", false, false, Some("只读预览"));
    }
    ("binary", false, false, Some("二进制文件，无法预览"))
}

fn has_signature_name(lower: &str) -> bool {
    lower.starts_with("meta-inf/")
        && (lower.ends_with(".sf")
            || lower.ends_with(".rsa")
            || lower.ends_with(".dsa")
            || lower.ends_with(".ec"))
}

pub fn open(path: &str) -> Result<JarInfo> {
    let p = localfs::expand(path);
    let meta = fs::metadata(&p).with_context(|| format!("无法访问：{}", p.display()))?;
    if meta.is_dir() {
        bail!("这是文件夹，请选择 JAR 文件：{}", p.display());
    }
    let file = File::open(&p).with_context(|| format!("无法读取：{}", p.display()))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| anyhow!("无法作为 JAR 打开（{}）：{e}", p.display()))?;
    let len = archive.len();
    let mut entries = Vec::new();
    let mut spring_boot = false;
    let mut signed = false;
    let mut nested_jars = 0usize;
    let mut manifest = String::new();

    for i in 0..len {
        let mut file = archive
            .by_index(i)
            .map_err(|e| anyhow!("读取 JAR 条目失败：{e}"))?;
        let name = file.name().to_string();
        if file.is_dir() || name.ends_with('/') {
            continue;
        }
        let size = file.size();
        let compressed_size = file.compressed_size();
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("boot-inf/classes/") || lower.starts_with("boot-inf/lib/") {
            spring_boot = true;
        }
        if has_signature_name(&lower) {
            signed = true;
        }
        if lower.ends_with(".jar") || lower.ends_with(".war") {
            nested_jars += 1;
        }
        if lower == "meta-inf/manifest.mf" {
            let mut buf = Vec::new();
            let mut take = (&mut file).take(64 * 1024);
            let _ = take.read_to_end(&mut buf);
            manifest = String::from_utf8_lossy(&buf).to_string();
        }
        let (kind, editable, decompilable, note) = classify_entry(&name);
        let base = name.rsplit('/').next().unwrap_or(&name).to_string();
        entries.push(JarEntryInfo {
            path: name,
            name: base,
            size,
            compressed_size,
            kind: kind.to_string(),
            editable,
            decompilable,
            note: note.map(|s| s.to_string()),
        });
    }

    if manifest.contains("Spring-Boot-")
        || manifest.contains("org.springframework.boot.loader")
        || manifest.contains("BOOT-INF/")
    {
        spring_boot = true;
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));

    let mut warnings = Vec::new();
    if signed {
        warnings.push("该 JAR 带有数字签名，修改并保存后签名将失效".to_string());
    }
    if nested_jars > 0 {
        warnings.push(format!(
            "包含 {nested_jars} 个嵌套 JAR，暂不支持浏览或反编译"
        ));
    }

    Ok(JarInfo {
        path: p.to_string_lossy().to_string(),
        name: p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "app.jar".to_string()),
        size: meta.len(),
        modified: modified_secs(&meta),
        entries,
        spring_boot,
        signed,
        nested_jars,
        warnings,
    })
}

fn decode_text(bytes: &[u8]) -> Result<(String, bool)> {
    if bytes.iter().take(8192).any(|b| *b == 0) {
        bail!("这看起来是二进制文件，无法用文本编辑器打开");
    }
    let (bom, slice) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (true, &bytes[3..])
    } else {
        (false, bytes)
    };
    let text = std::str::from_utf8(slice)
        .map_err(|_| anyhow!("不是 UTF-8 编码的文本文件，无法预览"))?;
    Ok((text.to_string(), bom))
}

fn detect_line_ending(text: &str) -> &'static str {
    if text.contains("\r\n") {
        "crlf"
    } else {
        "lf"
    }
}

fn read_entry_limited(file: &mut zip::read::ZipFile<'_, File>, entry: &str) -> Result<Vec<u8>> {
    if file.is_dir() {
        bail!("不能读取目录条目：{entry}");
    }
    let size = file.size();
    if size > localfs::TEXT_LIMIT {
        bail!(
            "文件过大（{:.1} MB），内置编辑器仅支持 2 MB 以内的文本文件",
            size as f64 / 1_048_576.0
        );
    }
    // 不信任 ZIP 声明的大小，限制实际读取字节数，避免伪造大小导致 OOM
    let mut bytes = Vec::with_capacity(size.min(64 * 1024) as usize);
    let limit = localfs::TEXT_LIMIT + 1;
    file.take(limit)
        .read_to_end(&mut bytes)
        .with_context(|| format!("读取条目失败：{entry}"))?;
    if bytes.len() as u64 > localfs::TEXT_LIMIT {
        bail!(
            "文件过大（{:.1} MB），内置编辑器仅支持 2 MB 以内的文本文件",
            bytes.len() as f64 / 1_048_576.0
        );
    }
    Ok(bytes)
}

pub fn read_text(path: &str, entry: &str) -> Result<JarText> {
    let p = localfs::expand(path);
    let file = File::open(&p).with_context(|| format!("无法读取：{}", p.display()))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| anyhow!("无法作为 JAR 打开（{}）：{e}", p.display()))?;
    let mut file = archive
        .by_name(entry)
        .map_err(|_| anyhow!("JAR 中不存在条目：{entry}"))?;
    let bytes = read_entry_limited(&mut file, entry)?;
    let (content, bom) = decode_text(&bytes)?;
    let line_ending = detect_line_ending(&content).to_string();
    let (kind, editable, _, _) = classify_entry(entry);
    Ok(JarText {
        path: p.to_string_lossy().to_string(),
        entry: entry.to_string(),
        content,
        size: bytes.len() as u64,
        bom,
        line_ending,
        editable,
        kind: kind.to_string(),
    })
}

pub fn validate_backup_template(template: &str, jar_name: &str) -> Result<()> {
    let t = template.trim();
    if t.is_empty() {
        bail!("备份文件名模板不能为空");
    }
    if t.chars().count() > 180 {
        bail!("备份文件名模板过长（最多 180 个字符）");
    }
    if t.contains('/') || t.contains('\\') {
        bail!("备份文件名模板不能包含路径分隔符 / 或 \\");
    }
    for ch in t.chars() {
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
            bail!("备份文件名模板包含不允许的字符：{ch}");
        }
    }
    let mut in_var = false;
    let mut var = String::new();
    for ch in t.chars() {
        if ch == '{' {
            if in_var {
                bail!("备份文件名模板中的花括号不匹配");
            }
            in_var = true;
            var.clear();
        } else if ch == '}' {
            if !in_var {
                bail!("备份文件名模板中的花括号不匹配");
            }
            if !BACKUP_VARS.contains(&var.as_str()) {
                bail!(
                    "备份文件名模板包含未知变量：{{{var}}}（支持 {{name}}、{{date}}、{{time}}、{{datetime}}、{{seq}}）"
                );
            }
            in_var = false;
        } else if in_var {
            var.push(ch);
        }
    }
    if in_var {
        bail!("备份文件名模板中的花括号不匹配");
    }
    let rendered = render_template(t, jar_name, "20260101", "000000", "20260101-000000", 1);
    validate_backup_name(&rendered, jar_name)?;
    Ok(())
}

fn render_template(
    template: &str,
    name: &str,
    date: &str,
    time: &str,
    datetime: &str,
    seq: u32,
) -> String {
    template
        .replace("{name}", name)
        .replace("{date}", date)
        .replace("{time}", time)
        .replace("{datetime}", datetime)
        .replace("{seq}", &seq.to_string())
}

fn validate_backup_name(name: &str, jar_name: &str) -> Result<()> {
    if name.is_empty() || name == "." || name == ".." {
        bail!("备份文件名无效");
    }
    if name.chars().count() > 240 {
        bail!("备份文件名过长");
    }
    if name.ends_with('.') || name.ends_with(' ') {
        bail!("备份文件名不能以点或空格结尾");
    }
    if name.eq_ignore_ascii_case(jar_name) {
        bail!("备份文件名不能与目标 JAR 相同");
    }
    Ok(())
}

fn create_backup(jar_path: &Path, template: &str) -> Result<PathBuf> {
    let jar_name = jar_path
        .file_name()
        .and_then(|n| n.to_str())
        .context("无法确定 JAR 文件名")?
        .to_string();
    let dir = jar_path.parent().unwrap_or_else(|| Path::new("."));
    let now = Local::now();
    let date = now.format("%Y%m%d").to_string();
    let time = now.format("%H%M%S").to_string();
    let datetime = now.format("%Y%m%d-%H%M%S").to_string();
    let has_seq = template.contains("{seq}");
    let mut seq: u32 = 1;

    loop {
        let rendered = render_template(template, &jar_name, &date, &time, &datetime, seq);
        let file_name = if has_seq || seq == 1 {
            rendered
        } else {
            format!("{rendered}.{}", seq - 1)
        };
        validate_backup_name(&file_name, &jar_name)?;
        let candidate = dir.join(&file_name);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut dst) => {
                let mut src = File::open(jar_path)
                    .with_context(|| format!("无法读取原 JAR：{}", jar_path.display()))?;
                if let Err(e) = io::copy(&mut src, &mut dst) {
                    let _ = fs::remove_file(&candidate);
                    return Err(e).with_context(|| format!("写入备份失败：{}", candidate.display()));
                }
                #[cfg(unix)]
                {
                    if let Ok(perm) = fs::metadata(jar_path).map(|m| m.permissions()) {
                        let _ = fs::set_permissions(&candidate, perm);
                    }
                }
                return Ok(candidate);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                seq = seq.saturating_add(1);
                if seq > 100_000 {
                    bail!("无法生成唯一的备份文件名");
                }
            }
            Err(e) => {
                return Err(e).with_context(|| format!("无法创建备份文件：{}", candidate.display()));
            }
        }
    }
}

fn replace_file(tmp: &Path, dest: &Path) -> Result<()> {
    localfs::atomic_replace(tmp, dest)
        .with_context(|| format!("无法替换 JAR：{}", dest.display()))
}

pub fn save_entry(
    path: &str,
    entry: &str,
    content: &str,
    options: &JarSaveOptions,
) -> Result<JarSaveResult> {
    let p = localfs::expand(path);
    let meta = fs::metadata(&p).with_context(|| format!("无法访问：{}", p.display()))?;
    if meta.is_dir() {
        bail!("目标不是 JAR 文件：{}", p.display());
    }
    let (kind, editable, _, _) = classify_entry(entry);
    if kind != "yaml" || !editable {
        bail!("仅支持保存 JAR 内的 .yml / .yaml 配置文件");
    }
    if content.len() as u64 > localfs::TEXT_LIMIT {
        bail!("内容超过 2 MB，内置编辑器无法保存");
    }
    let jar_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .context("无法确定 JAR 文件名")?
        .to_string();
    let template = options.backup_template.trim();
    if options.backup_enabled {
        validate_backup_template(template, &jar_name)?;
    }

    // 读取原条目内容以保留 BOM 与换行风格，并确认条目存在
    let (orig_bom, orig_line_ending) = {
        let file = File::open(&p).with_context(|| format!("无法读取：{}", p.display()))?;
        let mut archive = ZipArchive::new(file)
            .map_err(|e| anyhow!("无法作为 JAR 打开（{}）：{e}", p.display()))?;
        let mut target = archive
            .by_name(entry)
            .map_err(|_| anyhow!("JAR 中不存在条目：{entry}"))?;
        let bytes = read_entry_limited(&mut target, entry)?;
        let (text, bom) = decode_text(&bytes)?;
        (bom, detect_line_ending(&text).to_string())
    };

    let mut new_text = content.to_string();
    if orig_line_ending == "crlf" {
        if new_text.contains("\r\n") || new_text.contains('\r') {
            new_text = new_text.replace("\r\n", "\n").replace('\r', "\n");
        }
        new_text = new_text.replace('\n', "\r\n");
    } else if new_text.contains('\r') {
        new_text = new_text.replace("\r\n", "\n").replace('\r', "\n");
    }
    let mut out_bytes = Vec::with_capacity(new_text.len() + usize::from(orig_bom) * 3);
    if orig_bom {
        out_bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    out_bytes.extend_from_slice(new_text.as_bytes());

    let dir = p.parent().unwrap_or_else(|| Path::new("."));
    let tmp_path = dir.join(format!(
        ".{}.acshell-{}.tmp",
        jar_name,
        uuid::Uuid::new_v4()
    ));
    let mut signed = false;
    let write_result = (|| -> Result<()> {
        let src = File::open(&p).with_context(|| format!("无法读取：{}", p.display()))?;
        let mut archive = ZipArchive::new(src)
            .map_err(|e| anyhow!("无法作为 JAR 打开（{}）：{e}", p.display()))?;
        let dst = OpenOptions::new()
            .create_new(true)
            .write(true)
            .read(true)
            .open(&tmp_path)
            .with_context(|| format!("无法创建临时文件：{}", tmp_path.display()))?;
        let mut writer = ZipWriter::new(dst);
        let comment = archive.comment().to_vec();
        if !comment.is_empty() {
            writer.set_raw_comment(comment.into_boxed_slice());
        }
        let len = archive.len();
        let mut found = false;
        for i in 0..len {
            let file = archive
                .by_index(i)
                .map_err(|e| anyhow!("读取 JAR 条目失败：{e}"))?;
            let name = file.name().to_string();
            let lower = name.to_ascii_lowercase();
            if has_signature_name(&lower) {
                signed = true;
            }
            if name == entry {
                let opts = file.options();
                writer
                    .start_file(name, opts)
                    .with_context(|| format!("写入条目失败：{entry}"))?;
                writer
                    .write_all(&out_bytes)
                    .with_context(|| format!("写入条目失败：{entry}"))?;
                found = true;
            } else {
                writer
                    .raw_copy_file(file)
                    .with_context(|| format!("复制条目失败：{name}"))?;
            }
        }
        if !found {
            bail!("JAR 中不存在条目：{entry}");
        }
        let out = writer.finish().map_err(|e| anyhow!("写入 JAR 失败：{e}"))?;
        let _ = out.sync_all();
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    #[cfg(unix)]
    {
        if let Ok(perm) = fs::metadata(&p).map(|m| m.permissions()) {
            let _ = fs::set_permissions(&tmp_path, perm);
        }
    }

    let backup_path = if options.backup_enabled {
        match create_backup(&p, template) {
            Ok(b) => Some(b.to_string_lossy().to_string()),
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(e);
            }
        }
    } else {
        None
    };

    if let Err(e) = replace_file(&tmp_path, &p) {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    let meta = fs::metadata(&p).with_context(|| format!("无法访问：{}", p.display()))?;
    Ok(JarSaveResult {
        path: p.to_string_lossy().to_string(),
        entry: entry.to_string(),
        size: meta.len(),
        modified: modified_secs(&meta),
        backup_path,
        signed,
    })
}

pub fn export_text(path: &str, content: &str) -> Result<()> {
    if content.len() > EXPORT_LIMIT {
        bail!("内容超过 16 MB，无法导出");
    }
    let p = localfs::expand(path);
    fs::write(&p, content.as_bytes())
        .with_context(|| format!("无法导出源码：{}", p.display()))?;
    Ok(())
}

pub fn internal_class_name(entry: &str) -> Option<String> {
    let path = entry.trim_start_matches('/');
    if !path.ends_with(".class") {
        return None;
    }
    let mut base = path;
    for prefix in ["BOOT-INF/classes/", "WEB-INF/classes/"] {
        if let Some(rest) = base.strip_prefix(prefix) {
            base = rest;
            break;
        }
    }
    if let Some(rest) = base.strip_prefix("META-INF/versions/") {
        if let Some((_, rest2)) = rest.split_once('/') {
            base = rest2;
        }
    }
    let name = base.trim_end_matches(".class");
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

fn expected_source_paths(entry: &str, internal: &str) -> Vec<String> {
    let mut out = Vec::new();
    let suffix = format!("{internal}.class");
    if let Some(prefix) = entry.trim_start_matches('/').strip_suffix(&suffix) {
        if !prefix.is_empty() {
            out.push(format!("{prefix}{internal}.java"));
        }
    }
    out.push(format!("{internal}.java"));
    out
}

fn extract_source_from_jar(out_jar: &Path, entry: &str, internal: &str) -> Result<String> {
    let file = File::open(out_jar).with_context(|| format!("无法读取反编译输出：{}", out_jar.display()))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| anyhow!("无法解析反编译输出（{}）：{e}", out_jar.display()))?;
    let candidates = expected_source_paths(entry, internal);
    for candidate in &candidates {
        if let Ok(mut f) = archive.by_name(candidate) {
            let mut text = String::new();
            f.read_to_string(&mut text)
                .with_context(|| format!("读取反编译源码失败：{candidate}"))?;
            return Ok(text.trim_start_matches('\u{feff}').to_string());
        }
    }
    // 内部类的源码通常合并输出在外部类文件中
    let outer = internal.split('$').next().unwrap_or(internal);
    if outer != internal {
        let prefix = entry_prefix(entry, internal);
        let outer_candidate = format!("{prefix}{outer}.java");
        if let Ok(mut f) = archive.by_name(&outer_candidate) {
            let mut text = String::new();
            f.read_to_string(&mut text)
                .with_context(|| format!("读取反编译源码失败：{outer_candidate}"))?;
            return Ok(text.trim_start_matches('\u{feff}').to_string());
        }
    }
    // 兜底：Vineflower 对内部类或版本化目录的输出路径可能略有差异。
    // 仅在唯一匹配时采用，避免同名不同包的类返回错误源码。
    let simple = internal.rsplit('/').next().unwrap_or(internal);
    let base_name = format!("{}.java", simple.split('$').next().unwrap_or(simple));
    let mut matched: Option<(String, String)> = None;
    for i in 0..archive.len() {
        let mut f = archive
            .by_index(i)
            .map_err(|e| anyhow!("读取反编译输出失败：{e}"))?;
        if f.is_dir() {
            continue;
        }
        let name = f.name().to_string();
        if name == base_name || name.ends_with(&format!("/{base_name}")) {
            if matched.is_some() {
                bail!("反编译输出了多个同名源码文件，无法确定目标：{base_name}");
            }
            let mut text = String::new();
            f.read_to_string(&mut text)
                .with_context(|| format!("读取反编译源码失败：{name}"))?;
            matched = Some((name, text));
        }
    }
    if let Some((_, text)) = matched {
        return Ok(text.trim_start_matches('\u{feff}').to_string());
    }
    bail!("反编译完成但未找到源码条目（{internal}.java），该类可能包含无法还原的结构");
}

struct CleanupDir(PathBuf);

impl Drop for CleanupDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn entry_prefix(entry: &str, internal: &str) -> String {
    let suffix = format!("{internal}.class");
    entry
        .trim_start_matches('/')
        .strip_suffix(&suffix)
        .unwrap_or("")
        .to_string()
}

/// 判断某个 JAR 条目是否属于目标类（本身、内部类、匿名类，或内部类对应的外部类）。
fn is_related_class(entry: &str, prefix: &str, internal: &str) -> bool {
    let path = entry.trim_start_matches('/');
    let Some(rest) = path.strip_prefix(prefix) else {
        return false;
    };
    let Some(stem) = rest.strip_suffix(".class") else {
        return false;
    };
    if stem == internal {
        return true;
    }
    let top = internal.split('$').next().unwrap_or(internal);
    stem == top || stem.starts_with(&format!("{top}$"))
}

/// 把目标类及其内部类/外部类单独打包成临时 JAR，交给 Vineflower 反编译。
/// 这样不依赖 Vineflower `--only` 对包路径匹配的不确定行为，也避免同名类冲突。
fn write_class_subset_jar(src_jar: &Path, target_entry: &str, internal: &str, out_jar: &Path) -> Result<usize> {
    let prefix = entry_prefix(target_entry, internal);
    let file = File::open(src_jar).with_context(|| format!("无法读取：{}", src_jar.display()))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| anyhow!("无法作为 JAR 打开（{}）：{e}", src_jar.display()))?;
    let out = File::create(out_jar)
        .with_context(|| format!("无法创建临时 JAR：{}", out_jar.display()))?;
    let mut writer = ZipWriter::new(out);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut count = 0usize;
    let mut total_bytes = 0u64;
    let mut found_target = false;
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| anyhow!("读取 JAR 条目失败：{e}"))?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_string();
        if name.trim_start_matches('/') == target_entry.trim_start_matches('/') {
            found_target = true;
        }
        if !is_related_class(&name, &prefix, internal) {
            continue;
        }
        if count >= MAX_SUBSET_ENTRIES {
            bail!("相关类文件数量过多（超过 {MAX_SUBSET_ENTRIES} 个）");
        }
        let mut data = Vec::with_capacity(entry.size().min(1024 * 1024) as usize);
        entry
            .take(MAX_CLASS_BYTES + 1)
            .read_to_end(&mut data)
            .with_context(|| format!("读取类文件失败：{name}"))?;
        if data.len() as u64 > MAX_CLASS_BYTES {
            bail!("类文件过大（超过 64 MB 安全上限）：{name}");
        }
        total_bytes = total_bytes.saturating_add(data.len() as u64);
        if total_bytes > MAX_SUBSET_BYTES {
            bail!("相关类文件总大小超过 256 MB 安全上限");
        }
        writer
            .start_file(name, options)
            .map_err(|e| anyhow!("写入临时 JAR 失败：{e}"))?;
        writer
            .write_all(&data)
            .map_err(|e| anyhow!("写入临时 JAR 失败：{e}"))?;
        count += 1;
    }
    writer
        .finish()
        .map_err(|e| anyhow!("完成临时 JAR 失败：{e}"))?;
    if !found_target {
        bail!("JAR 中不存在条目：{target_entry}");
    }
    if count == 0 {
        bail!("未找到可反编译的类文件：{target_entry}");
    }
    Ok(count)
}

fn resource_root_from_candidates(candidates: Vec<PathBuf>) -> Option<PathBuf> {
    for candidate in candidates {
        if candidate.join("jre").is_dir()
            && candidate.join("vineflower").join("vineflower.jar").is_file()
        {
            return Some(candidate);
        }
        let nested = candidate.join("resources");
        if nested.join("jre").is_dir()
            && nested.join("vineflower").join("vineflower.jar").is_file()
        {
            return Some(nested);
        }
    }
    None
}

fn resource_root(app: &tauri::AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir);
    }
    // 环境变量与源码目录回退仅用于开发调试，发布包只信任安装目录内的资源
    #[cfg(debug_assertions)]
    {
        if let Ok(dir) = std::env::var("ACSHELL_RESOURCE_DIR") {
            if !dir.trim().is_empty() {
                candidates.push(PathBuf::from(dir));
            }
        }
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources"));
    }
    resource_root_from_candidates(candidates)
}

fn file_sha256(path: &Path) -> Result<String> {
    let mut file = File::open(path)
        .with_context(|| format!("无法读取：{}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(localfs::hex(&hasher.finalize()))
}

#[cfg(windows)]
fn ascii_short_path(path: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    extern "system" {
        fn GetShortPathNameW(
            lpszLongPath: *const u16,
            lpszShortPath: *mut u16,
            cchBuffer: u32,
        ) -> u32;
    }
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut buf = vec![0u16; 32768];
    let len = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    if len == 0 || len as usize >= buf.len() {
        return None;
    }
    buf.truncate(len as usize);
    let short = std::ffi::OsString::from_wide(&buf);
    let p = PathBuf::from(short);
    if p.to_string_lossy().is_ascii() {
        Some(p)
    } else {
        None
    }
}

fn ascii_work_base(cache_dir: &Path) -> PathBuf {
    if cfg!(windows) && !cache_dir.to_string_lossy().is_ascii() {
        #[cfg(windows)]
        if let Some(short) = ascii_short_path(cache_dir) {
            return short;
        }
    }
    cache_dir.to_path_buf()
}

async fn decompile_with_resources(
    path: &str,
    entry: &str,
    resource_root: PathBuf,
    cache_dir: PathBuf,
) -> Result<JarDecompileResult> {
    let p = localfs::expand(path);
    let meta = tokio::fs::metadata(&p)
        .await
        .with_context(|| format!("无法访问：{}", p.display()))?;
    if meta.is_dir() {
        bail!("目标不是 JAR 文件：{}", p.display());
    }
    let internal = internal_class_name(entry)
        .ok_or_else(|| anyhow!("只能反编译 .class 文件：{entry}"))?;

    // 缓存键使用规范路径 + 条目路径 + 条目内容 SHA-256 + 反编译组件版本；
    // 保存 YAML 只改变 JAR 修改时间，不应导致未改动的类缓存失效。
    let key = {
        let p2 = p.clone();
        let entry2 = entry.to_string();
        tokio::task::spawn_blocking(move || -> Result<String> {
            let file = File::open(&p2).with_context(|| format!("无法读取：{}", p2.display()))?;
            let mut archive = ZipArchive::new(file)
                .map_err(|e| anyhow!("无法作为 JAR 打开（{}）：{e}", p2.display()))?;
            let mut target = archive
                .by_name(&entry2)
                .map_err(|_| anyhow!("JAR 中不存在条目：{entry2}"))?;
            if target.is_dir() {
                bail!("不能反编译目录条目：{entry2}");
            }
            let canonical = fs::canonicalize(&p2).unwrap_or_else(|_| p2.clone());
            let mut hasher = Sha256::new();
            hasher.update(canonical.to_string_lossy().as_bytes());
            hasher.update(b"\0");
            hasher.update(entry2.as_bytes());
            hasher.update(b"\0");
            let mut buf = [0u8; 64 * 1024];
            let mut total = 0u64;
            loop {
                let n = target
                    .read(&mut buf)
                    .with_context(|| format!("读取类文件失败：{entry2}"))?;
                if n == 0 {
                    break;
                }
                total = total.saturating_add(n as u64);
                if total > MAX_CLASS_BYTES {
                    bail!("类文件过大（超过 64 MB 安全上限）：{entry2}");
                }
                hasher.update(&buf[..n]);
            }
            hasher.update(b"\0");
            hasher.update(VINEFLOWER_VERSION.as_bytes());
            Ok(localfs::hex(&hasher.finalize()))
        })
        .await
        .map_err(|e| anyhow!("计算缓存键失败：{e}"))??
    };

    tokio::fs::create_dir_all(&cache_dir)
        .await
        .with_context(|| format!("无法创建缓存目录：{}", cache_dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(
            &cache_dir,
            std::fs::Permissions::from_mode(0o700),
        )
        .await;
    }
    let cache_file = cache_dir.join(format!("{key}.java"));
    if let Ok(source) = tokio::fs::read_to_string(&cache_file).await {
        return Ok(JarDecompileResult {
            path: p.to_string_lossy().to_string(),
            entry: entry.to_string(),
            class_name: internal.replace('/', "."),
            source,
            cached: true,
            decompiler: format!("Vineflower {VINEFLOWER_VERSION}"),
        });
    }

    let java_name = if cfg!(target_os = "windows") {
        "java.exe"
    } else {
        "java"
    };
    let java = resource_root.join("jre").join("bin").join(java_name);
    let vineflower = resource_root
        .join("vineflower")
        .join("vineflower.jar");
    if !java.is_file() {
        bail!("内置 Java 运行时不完整：缺少 {}", java.display());
    }
    if !vineflower.is_file() {
        bail!("内置反编译组件不完整：缺少 {}", vineflower.display());
    }
    let actual_vf = file_sha256(&vineflower)?;
    if !actual_vf.eq_ignore_ascii_case(VINEFLOWER_SHA256) {
        bail!("内置反编译组件校验失败，请重新安装 AcShell");
    }

    // 每次反编译使用独立的 ASCII 工作目录，并将 Vineflower 复制到工作目录内，
    // 以相对路径启动，规避 Windows 下安装路径/用户名含非 ASCII 字符时 `-jar` / 类路径的兼容问题。
    let work_base = ascii_work_base(&cache_dir);
    let work_dir = work_base.join(format!("vf-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&work_dir)
        .await
        .with_context(|| format!("无法创建临时目录：{}", work_dir.display()))?;
    let _cleanup = CleanupDir(work_dir.clone());
    let work_vf = work_dir.join("vineflower.jar");
    tokio::fs::copy(&vineflower, &work_vf)
        .await
        .with_context(|| format!("无法准备反编译组件：{}", vineflower.display()))?;
    let input_jar = work_dir.join("input.jar");
    let out_jar = work_dir.join("out.jar");
    {
        let src = p.clone();
        let target = entry.to_string();
        let internal2 = internal.clone();
        let input = input_jar.clone();
        tokio::task::spawn_blocking(move || {
            write_class_subset_jar(&src, &target, &internal2, &input)
        })
        .await
        .map_err(|e| anyhow!("准备类文件失败：{e}"))??;
    }

    let mut cmd = tokio::process::Command::new(&java);
    cmd.current_dir(&work_dir)
        .arg("-Xmx256m")
        .arg("-XX:MaxMetaspaceSize=128m")
        .arg("-Dfile.encoding=UTF-8")
        .arg("-Dstdout.encoding=UTF-8")
        .arg("-Dstderr.encoding=UTF-8")
        .arg("-Duser.language=en")
        .arg("-Duser.country=US")
        .arg("-cp")
        .arg("vineflower.jar")
        .arg("org.jetbrains.java.decompiler.main.decompiler.ConsoleDecompiler")
        .arg("-s")
        .arg("input.jar")
        .arg("out.jar")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    let mut child = cmd
        .spawn()
        .with_context(|| format!("无法启动内置 Java 运行时：{}", java.display()))?;
    let stderr_task = child.stderr.take().map(|mut pipe| {
        tokio::spawn(async move {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                match tokio::io::AsyncReadExt::read(&mut pipe, &mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if buf.len() < MAX_JVM_STDERR {
                            let take = (MAX_JVM_STDERR - buf.len()).min(n);
                            buf.extend_from_slice(&chunk[..take]);
                        }
                    }
                }
            }
            buf
        })
    });
    let status = match tokio::time::timeout(Duration::from_secs(90), child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(e)) => {
            let _ = child.kill().await;
            if let Some(t) = stderr_task {
                t.abort();
            }
            bail!("反编译进程执行失败：{e}");
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            if let Some(t) = stderr_task {
                t.abort();
            }
            bail!("反编译超时（超过 90 秒），该类可能过于复杂");
        }
    };
    let stderr_bytes = match stderr_task {
        Some(t) => t.await.unwrap_or_default(),
        None => Vec::new(),
    };
    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        let trimmed = stderr.trim();
        if trimmed.is_empty() {
            bail!("反编译失败（Vineflower 退出码 {:?}）", status.code());
        }
        let tail: String = trimmed
            .chars()
            .rev()
            .take(1200)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        bail!("反编译失败：{tail}");
    }
    let source = extract_source_from_jar(&out_jar, entry, &internal)?;
    let cache_tmp = cache_dir.join(format!(
        ".{key}.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    if tokio::fs::write(&cache_tmp, source.as_bytes()).await.is_ok() {
        let tmp_for_replace = cache_tmp.clone();
        let target_for_replace = cache_file.clone();
        let _ = tokio::task::spawn_blocking(move || {
            localfs::atomic_replace(&tmp_for_replace, &target_for_replace)
        })
        .await;
        let _ = tokio::fs::remove_file(&cache_tmp).await;
    }
    Ok(JarDecompileResult {
        path: p.to_string_lossy().to_string(),
        entry: entry.to_string(),
        class_name: internal.replace('/', "."),
        source,
        cached: false,
        decompiler: format!("Vineflower {VINEFLOWER_VERSION}"),
    })
}

fn jar_err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

#[tauri::command]
pub async fn jar_open(path: String) -> Result<JarInfo, String> {
    tokio::task::spawn_blocking(move || open(&path))
        .await
        .map_err(|e| format!("读取 JAR 失败：{e}"))?
        .map_err(jar_err)
}

#[tauri::command]
pub async fn jar_read_entry(path: String, entry: String) -> Result<JarText, String> {
    tokio::task::spawn_blocking(move || read_text(&path, &entry))
        .await
        .map_err(|e| format!("读取条目失败：{e}"))?
        .map_err(jar_err)
}

#[tauri::command]
pub async fn jar_save_entry(
    path: String,
    entry: String,
    content: String,
    options: Option<JarSaveOptions>,
) -> Result<JarSaveResult, String> {
    let options = options.unwrap_or_default();
    tokio::task::spawn_blocking(move || save_entry(&path, &entry, &content, &options))
        .await
        .map_err(|e| format!("保存 JAR 失败：{e}"))?
        .map_err(jar_err)
}

#[tauri::command]
pub async fn jar_export_text(path: String, content: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || export_text(&path, &content))
        .await
        .map_err(|e| format!("导出源码失败：{e}"))?
        .map_err(jar_err)
}

#[tauri::command]
pub async fn jar_decompile_class(
    app: tauri::AppHandle,
    path: String,
    entry: String,
) -> Result<JarDecompileResult, String> {
    let resource = resource_root(&app).ok_or_else(|| {
        "未找到内置反编译组件（JRE / Vineflower），请重新安装 AcShell 或运行 npm run prepare:jre".to_string()
    })?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map(|d| d.join("jar-decompile"))
        .unwrap_or_else(|_| std::env::temp_dir().join("acshell-jar-decompile"));
    decompile_with_resources(&path, &entry, resource, cache_dir)
        .await
        .map_err(jar_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;
    use zip::CompressionMethod;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "acshell-jar-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_jar(path: &Path, comment: &str) {
        let file = File::create(path).unwrap();
        let mut writer = ZipWriter::new(file);
        if !comment.is_empty() {
            writer.set_raw_comment(comment.as_bytes().to_vec().into_boxed_slice());
        }
        let deflate = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        writer
            .start_file("META-INF/MANIFEST.MF", deflate)
            .unwrap();
        writer
            .write_all(b"Manifest-Version: 1.0\r\nMain-Class: org.springframework.boot.loader.launch.JarLauncher\r\n\r\n")
            .unwrap();
        writer
            .start_file("BOOT-INF/classes/application.yml", deflate)
            .unwrap();
        writer
            .write_all(&[0xEF, 0xBB, 0xBF, b's', b'e', b'r', b'v', b'e', b'r', b':', b'\r', b'\n'])
            .unwrap();
        writer
            .start_file("BOOT-INF/classes/application.properties", stored)
            .unwrap();
        writer.write_all(b"server.port=8080\n").unwrap();
        writer
            .start_file("BOOT-INF/classes/demo/Hello.class", deflate)
            .unwrap();
        writer.write_all(b"\xCA\xFE\xBA\xBEnot-a-real-class").unwrap();
        writer
            .start_file("BOOT-INF/lib/spring-core-6.1.0.jar", stored)
            .unwrap();
        writer.write_all(b"PK\x03\x04nested").unwrap();
        writer.finish().unwrap();
    }

    #[test]
    fn validates_backup_templates() {
        assert!(validate_backup_template("{name}.bak.{date}", "app.jar").is_ok());
        assert!(validate_backup_template("{name}.{datetime}-{seq}", "app.jar").is_ok());
        assert!(validate_backup_template("", "app.jar").is_err());
        assert!(validate_backup_template("../{name}", "app.jar").is_err());
        assert!(validate_backup_template("{name}/{date}", "app.jar").is_err());
        assert!(validate_backup_template("{name}:{date}", "app.jar").is_err());
        assert!(validate_backup_template("{name}.{unknown}", "app.jar").is_err());
        assert!(validate_backup_template("{name}.{date", "app.jar").is_err());
        assert!(validate_backup_template("{name}", "app.jar").is_err());
    }

    #[test]
    fn renders_template_variables() {
        assert_eq!(
            render_template("{name}.bak.{date}", "app.jar", "20261221", "093000", "20261221-093000", 1),
            "app.jar.bak.20261221"
        );
        assert_eq!(
            render_template("{name}-{date}-{seq}", "app.jar", "20261221", "093000", "20261221-093000", 3),
            "app.jar-20261221-3"
        );
    }

    #[test]
    fn classifies_entries_and_internal_names() {
        assert_eq!(classify_entry("BOOT-INF/classes/application.yml").0, "yaml");
        assert!(classify_entry("BOOT-INF/classes/application.yaml").1);
        assert_eq!(classify_entry("BOOT-INF/classes/demo/Hello.class").0, "class");
        assert_eq!(classify_entry("BOOT-INF/lib/a.jar").0, "nestedJar");
        assert_eq!(classify_entry("META-INF/MANIFEST.MF").0, "text");
        assert_eq!(classify_entry("META-INF/services/x").0, "text");
        assert_eq!(classify_entry("static/logo.png").0, "binary");

        assert_eq!(
            internal_class_name("demo/Hello.class").as_deref(),
            Some("demo/Hello")
        );
        assert_eq!(
            internal_class_name("BOOT-INF/classes/demo/Hello.class").as_deref(),
            Some("demo/Hello")
        );
        assert_eq!(
            internal_class_name("BOOT-INF/classes/demo/Outer$Inner.class").as_deref(),
            Some("demo/Outer$Inner")
        );
        assert_eq!(internal_class_name("application.yml"), None);
    }

    #[test]
    fn opens_reads_and_saves_jar_with_backup() {
        let dir = temp_dir("save");
        let jar = dir.join("app.jar");
        make_jar(&jar, "archive comment");

        let info = open(jar.to_str().unwrap()).unwrap();
        assert!(info.spring_boot);
        assert!(!info.signed);
        assert_eq!(info.nested_jars, 1);
        assert!(info.entries.iter().any(|e| e.path == "BOOT-INF/classes/application.yml" && e.editable));
        assert!(info.entries.iter().any(|e| e.path == "BOOT-INF/classes/demo/Hello.class" && e.decompilable));

        let text = read_text(jar.to_str().unwrap(), "BOOT-INF/classes/application.yml").unwrap();
        assert!(text.bom);
        assert_eq!(text.line_ending, "crlf");
        assert!(text.content.contains("server:"));

        let original_jar = fs::read(&jar).unwrap();
        let res = save_entry(
            jar.to_str().unwrap(),
            "BOOT-INF/classes/application.yml",
            "server:\n  port: 9090\n",
            &JarSaveOptions::default(),
        )
        .unwrap();
        let backup = res.backup_path.clone().unwrap();
        let date = Local::now().format("%Y%m%d").to_string();
        assert_eq!(
            Path::new(&backup).file_name().unwrap().to_str().unwrap(),
            format!("app.jar.bak.{date}")
        );
        assert_eq!(fs::read(&backup).unwrap(), original_jar);

        // BOM 与 CRLF 保留
        let saved = read_text(jar.to_str().unwrap(), "BOOT-INF/classes/application.yml").unwrap();
        assert!(saved.bom);
        assert_eq!(saved.line_ending, "crlf");
        assert_eq!(saved.content, "server:\r\n  port: 9090\r\n");

        // 其他条目内容、顺序、压缩方式与归档注释保留
        let file = File::open(&jar).unwrap();
        let mut archive = ZipArchive::new(file).unwrap();
        assert_eq!(archive.comment(), b"archive comment");
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        assert_eq!(
            names,
            vec![
                "META-INF/MANIFEST.MF",
                "BOOT-INF/classes/application.yml",
                "BOOT-INF/classes/application.properties",
                "BOOT-INF/classes/demo/Hello.class",
                "BOOT-INF/lib/spring-core-6.1.0.jar",
            ]
        );
        {
            let mut props = archive.by_name("BOOT-INF/classes/application.properties").unwrap();
            assert_eq!(props.compression(), CompressionMethod::Stored);
            let mut buf = Vec::new();
            props.read_to_end(&mut buf).unwrap();
            assert_eq!(buf, b"server.port=8080\n");
        }
        let class = archive.by_name("BOOT-INF/classes/demo/Hello.class").unwrap();
        assert_eq!(class.compression(), CompressionMethod::Deflated);

        // 第二次保存生成 .1
        let res2 = save_entry(
            jar.to_str().unwrap(),
            "BOOT-INF/classes/application.yml",
            "server:\n  port: 9091\n",
            &JarSaveOptions::default(),
        )
        .unwrap();
        assert_eq!(
            Path::new(&res2.backup_path.unwrap()).file_name().unwrap().to_str().unwrap(),
            format!("app.jar.bak.{date}.1")
        );

        // 使用 {seq} 模板，序号从 1 开始
        let seq_template = JarSaveOptions {
            backup_enabled: true,
            backup_template: "{name}.bak.{seq}".to_string(),
        };
        let res3 = save_entry(
            jar.to_str().unwrap(),
            "BOOT-INF/classes/application.yml",
            "server:\n  port: 9092\n",
            &seq_template,
        )
        .unwrap();
        assert_eq!(
            Path::new(&res3.backup_path.unwrap()).file_name().unwrap().to_str().unwrap(),
            "app.jar.bak.1"
        );

        // 关闭备份时不生成新备份
        let no_backup = JarSaveOptions {
            backup_enabled: false,
            backup_template: String::new(),
        };
        let res4 = save_entry(
            jar.to_str().unwrap(),
            "BOOT-INF/classes/application.yml",
            "server:\n  port: 9093\n",
            &no_backup,
        )
        .unwrap();
        assert!(res4.backup_path.is_none());

        // 非 YAML 条目拒绝保存
        assert!(save_entry(
            jar.to_str().unwrap(),
            "BOOT-INF/classes/application.properties",
            "x=1\n",
            &JarSaveOptions::default(),
        )
        .is_err());

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn builds_class_subset_jar_for_decompile() {
        let dir = temp_dir("subset");
        let jar = dir.join("app.jar");
        {
            let file = File::create(&jar).unwrap();
            let mut writer = ZipWriter::new(file);
            let deflate =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for name in [
                "BOOT-INF/classes/demo/Hello.class",
                "BOOT-INF/classes/demo/Hello$Inner.class",
                "BOOT-INF/classes/demo/Other.class",
                "BOOT-INF/lib/a.jar",
            ] {
                writer.start_file(name, deflate).unwrap();
                writer.write_all(name.as_bytes()).unwrap();
            }
            writer.finish().unwrap();
        }
        let subset = dir.join("subset.jar");
        let count = write_class_subset_jar(
            &jar,
            "BOOT-INF/classes/demo/Hello.class",
            "demo/Hello",
            &subset,
        )
        .unwrap();
        assert_eq!(count, 2);
        let file = File::open(&subset).unwrap();
        let mut archive = ZipArchive::new(file).unwrap();
        let mut names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec![
                "BOOT-INF/classes/demo/Hello$Inner.class",
                "BOOT-INF/classes/demo/Hello.class",
            ]
        );

        // 选中内部类时也带上外部类，且不包含无关类
        let count2 = write_class_subset_jar(
            &jar,
            "BOOT-INF/classes/demo/Hello$Inner.class",
            "demo/Hello$Inner",
            &subset,
        )
        .unwrap();
        assert_eq!(count2, 2);

        assert!(write_class_subset_jar(
            &jar,
            "BOOT-INF/classes/demo/Missing.class",
            "demo/Missing",
            &subset,
        )
        .is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn decompiles_class_from_spring_boot_jar() {
        let Some(root) = resource_root_from_candidates(vec![
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources"),
        ]) else {
            return;
        };
        use base64::Engine as _;
        const HELLO_CLASS: &str = "yv66vgAAADQAIAoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClWBwAIAQAXamF2YS9sYW5nL1N0cmluZ0J1aWxkZXIKAAcAAwgACwEABmhlbGxvIAoABwANDAAOAA8BAAZhcHBlbmQBAC0oTGphdmEvbGFuZy9TdHJpbmc7KUxqYXZhL2xhbmcvU3RyaW5nQnVpbGRlcjsKAAcAEQwAEgATAQAIdG9TdHJpbmcBABQoKUxqYXZhL2xhbmcvU3RyaW5nOwcAFQEACmRlbW8vSGVsbG8BAARDb2RlAQAPTGluZU51bWJlclRhYmxlAQAFZ3JlZXQBACYoTGphdmEvbGFuZy9TdHJpbmc7KUxqYXZhL2xhbmcvU3RyaW5nOwEAClNvdXJjZUZpbGUBAApIZWxsby5qYXZhAQAMSW5uZXJDbGFzc2VzBwAeAQAQZGVtby9IZWxsbyRJbm5lcgEABUlubmVyACEAFAACAAAAAAACAAEABQAGAAEAFgAAAB0AAQABAAAABSq3AAGxAAAAAQAXAAAABgABAAAAAgABABgAGQABABYAAAAsAAIAAgAAABS7AAdZtwAJEgq2AAwrtgAMtgAQsAAAAAEAFwAAAAYAAQAAAAQAAgAaAAAAAgAbABwAAAAKAAEAHQAUAB8ACQ==";
        const INNER_CLASS: &str = "yv66vgAAADQAFAoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClWCAAIAQACaGkHAAoBABBkZW1vL0hlbGxvJElubmVyAQAEQ29kZQEAD0xpbmVOdW1iZXJUYWJsZQEAFCgpTGphdmEvbGFuZy9TdHJpbmc7AQAKU291cmNlRmlsZQEACkhlbGxvLmphdmEBAAxJbm5lckNsYXNzZXMHABIBAApkZW1vL0hlbGxvAQAFSW5uZXIAIQAJAAIAAAAAAAIAAQAFAAYAAQALAAAAHQABAAEAAAAFKrcAAbEAAAABAAwAAAAGAAEAAAADAAEACAANAAEACwAAABsAAQABAAAAAxIHsAAAAAEADAAAAAYAAQAAAAMAAgAOAAAAAgAPABAAAAAKAAEACQARABMACQ==";
        let dir = temp_dir("decompile");
        let jar = dir.join("spring.jar");
        {
            let file = File::create(&jar).unwrap();
            let mut writer = ZipWriter::new(file);
            let deflate =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, data) in [
                ("BOOT-INF/classes/demo/Hello.class", HELLO_CLASS),
                ("BOOT-INF/classes/demo/Hello$Inner.class", INNER_CLASS),
            ] {
                writer.start_file(name, deflate).unwrap();
                writer
                    .write_all(&base64::engine::general_purpose::STANDARD.decode(data).unwrap())
                    .unwrap();
            }
            writer.finish().unwrap();
        }
        let cache = dir.join("cache");
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let res = rt
            .block_on(decompile_with_resources(
                jar.to_str().unwrap(),
                "BOOT-INF/classes/demo/Hello.class",
                root.clone(),
                cache.clone(),
            ))
            .unwrap();
        assert!(!res.cached);
        assert_eq!(res.class_name, "demo.Hello");
        assert!(res.source.contains("class Hello"));
        assert!(res.source.contains("greet"));
        assert!(res.source.contains("class Inner"));

        let cached = rt
            .block_on(decompile_with_resources(
                jar.to_str().unwrap(),
                "BOOT-INF/classes/demo/Hello.class",
                root.clone(),
                cache.clone(),
            ))
            .unwrap();
        assert!(cached.cached);
        assert_eq!(cached.source, res.source);

        // 内部类源码合并输出在外部类中
        let inner = rt
            .block_on(decompile_with_resources(
                jar.to_str().unwrap(),
                "BOOT-INF/classes/demo/Hello$Inner.class",
                root,
                cache,
            ))
            .unwrap();
        assert!(inner.source.contains("class Inner"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_backup_template_matching_original() {
        let dir = temp_dir("collision");
        let jar = dir.join("app.jar");
        make_jar(&jar, "");
        let options = JarSaveOptions {
            backup_enabled: true,
            backup_template: "{name}".to_string(),
        };
        assert!(save_entry(
            jar.to_str().unwrap(),
            "BOOT-INF/classes/application.yml",
            "server:\n  port: 1\n",
            &options,
        )
        .is_err());
        let _ = fs::remove_dir_all(dir);
    }
}
