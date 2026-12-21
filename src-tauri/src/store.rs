use std::path::{Path, PathBuf};

use serde::{de::DeserializeOwned, Serialize};

/// 读取 JSON；文件不存在或损坏时返回默认值，保证应用总能启动。
pub fn read_json<T: DeserializeOwned + Default>(path: &Path) -> T {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return T::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

/// 原子写入：先写临时文件再 rename，避免掉电写坏配置。
pub fn write_json<T: Serialize>(path: &Path, value: &T) -> anyhow::Result<()> {
    let raw = serde_json::to_string_pretty(value)?;
    write_text(path, &raw)
}

/// 原子写入文本文件，供配置备份等直接输出 JSON 字符串。
pub fn write_text(path: &Path, raw: &str) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, raw)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}
