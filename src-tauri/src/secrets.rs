//! 本地加密凭据库。
//!
//! 用户选择「记住密码」时，密码用 AES-256-GCM 加密后写入应用数据目录的
//! `credentials.enc`；32 字节主密钥保存在同目录的 `credentials.key`，Unix 上
//! 两个文件的权限都是 0600（仅当前用户可读写）。没有记住任何密码时不会创建
//! 这两个文件；删除会话或取消记住密码时会同步清掉对应条目。
//!
//! 这是「本机静态加密」而不是系统钥匙串方案：它能防止配置文件、备份或同步盘
//! 泄露明文密码，但无法防御已经以当前用户身份运行的恶意程序。

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, OsRng, rand_core::RngCore};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use anyhow::{anyhow, Context, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};

const KEY_FILE: &str = "credentials.key";
const VAULT_FILE: &str = "credentials.enc";
const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredSecret {
    pub password: String,
    /// VNC / RDP 保存的用户名（可能为空，空时用会话配置里的用户名）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct VaultFile {
    version: u8,
    nonce: String,
    data: String,
}

pub struct SecretVault {
    dir: PathBuf,
    entries: BTreeMap<String, StoredSecret>,
    key: Option<[u8; KEY_LEN]>,
}

impl SecretVault {
    /// 启动时加载。文件不存在或损坏时按空库处理，保证应用能正常启动。
    pub fn load(dir: PathBuf) -> Self {
        let mut vault = Self {
            dir,
            entries: BTreeMap::new(),
            key: None,
        };
        if let Ok(key) = read_key(&vault.dir) {
            vault.key = Some(key);
            if let Ok(entries) = decrypt_vault(&vault.dir, &key) {
                vault.entries = entries;
            }
        }
        vault
    }

    pub fn get(&self, session_id: &str) -> Option<StoredSecret> {
        self.entries.get(session_id).cloned()
    }

    pub fn set(&mut self, session_id: &str, secret: StoredSecret) -> Result<()> {
        self.ensure_key()?;
        self.entries.insert(session_id.to_string(), secret);
        self.save()
    }

    pub fn remove(&mut self, session_id: &str) -> Result<()> {
        if self.entries.remove(session_id).is_none() {
            return Ok(());
        }
        self.save()
    }

    fn ensure_key(&mut self) -> Result<&[u8; KEY_LEN]> {
        if self.key.is_none() {
            let key = read_key(&self.dir).unwrap_or_else(|_| generate_key(&self.dir));
            self.key = Some(key);
        }
        Ok(self.key.as_ref().expect("key 刚被填入"))
    }

    fn save(&self) -> Result<()> {
        let key = self.key.as_ref().ok_or_else(|| anyhow!("凭据密钥尚未初始化"))?;
        let plain = serde_json::to_vec(&self.entries)?;
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
        let mut nonce_bytes = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let encrypted = cipher
            .encrypt(nonce, plain.as_slice())
            .map_err(|_| anyhow!("加密凭据失败"))?;
        let file = VaultFile {
            version: 1,
            nonce: base64::engine::general_purpose::STANDARD.encode(nonce_bytes),
            data: base64::engine::general_purpose::STANDARD.encode(encrypted),
        };
        write_private(&self.dir.join(VAULT_FILE), serde_json::to_string_pretty(&file)?.as_bytes())
    }
}

fn generate_key(dir: &Path) -> [u8; KEY_LEN] {
    let mut key = [0u8; KEY_LEN];
    OsRng.fill_bytes(&mut key);
    // 写入失败时仍返回内存密钥，后续 save() 会报错提示用户
    let _ = write_private(&dir.join(KEY_FILE), &key);
    key
}

fn read_key(dir: &Path) -> Result<[u8; KEY_LEN]> {
    let raw = std::fs::read(dir.join(KEY_FILE)).context("读取凭据密钥失败")?;
    if raw.len() != KEY_LEN {
        return Err(anyhow!("凭据密钥长度不正确"));
    }
    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&raw);
    Ok(key)
}

fn decrypt_vault(dir: &Path, key: &[u8; KEY_LEN]) -> Result<BTreeMap<String, StoredSecret>> {
    let raw = std::fs::read_to_string(dir.join(VAULT_FILE)).context("读取凭据库失败")?;
    let file: VaultFile = serde_json::from_str(&raw).context("凭据库格式错误")?;
    let nonce = base64::engine::general_purpose::STANDARD
        .decode(&file.nonce)
        .context("凭据库 nonce 损坏")?;
    if nonce.len() != NONCE_LEN {
        return Err(anyhow!("凭据库 nonce 长度错误"));
    }
    let data = base64::engine::general_purpose::STANDARD
        .decode(&file.data)
        .context("凭据库密文损坏")?;
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let plain = cipher
        .decrypt(Nonce::from_slice(&nonce), data.as_slice())
        .map_err(|_| anyhow!("凭据库解密失败"))?;
    let entries = serde_json::from_slice(&plain).context("凭据库内容解析失败")?;
    Ok(entries)
}

/// 原子写入，且 Unix 上文件权限收紧到 0600。
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    let mut tmp_os = path.as_os_str().to_owned();
    tmp_os.push(format!(".tmp-{}", uuid::Uuid::new_v4().simple()));
    let tmp = PathBuf::from(tmp_os);
    let result = (|| -> Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts
            .open(&tmp)
            .with_context(|| format!("无法创建临时文件：{}", tmp.display()))?;
        f.write_all(bytes)?;
        f.flush()?;
        f.sync_all()?;
        drop(f);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        crate::localfs::atomic_replace(&tmp, path)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "acshell-secrets-test-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn saves_and_loads_encrypted() {
        let dir = temp_dir("roundtrip");
        let mut vault = SecretVault::load(dir.clone());
        assert!(vault.get("s1").is_none());
        vault
            .set(
                "s1",
                StoredSecret {
                    password: "p@ssw0rd-中文".into(),
                    username: Some("CORP\\alice".into()),
                },
            )
            .unwrap();

        // 磁盘上不应出现明文密码
        let raw = std::fs::read_to_string(dir.join(VAULT_FILE)).unwrap();
        assert!(!raw.contains("p@ssw0rd"));
        assert!(!raw.contains("alice"));

        let reloaded = SecretVault::load(dir.clone());
        assert_eq!(
            reloaded.get("s1"),
            Some(StoredSecret {
                password: "p@ssw0rd-中文".into(),
                username: Some("CORP\\alice".into()),
            })
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(VAULT_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
            let key_mode = std::fs::metadata(dir.join(KEY_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(key_mode, 0o600);
        }

        let mut vault = SecretVault::load(dir.clone());
        vault.remove("s1").unwrap();
        assert!(SecretVault::load(dir.clone()).get("s1").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupted_vault_loads_empty() {
        let dir = temp_dir("corrupt");
        let mut vault = SecretVault::load(dir.clone());
        vault
            .set(
                "s1",
                StoredSecret {
                    password: "secret".into(),
                    username: None,
                },
            )
            .unwrap();
        std::fs::write(dir.join(VAULT_FILE), "not json").unwrap();
        let vault = SecretVault::load(dir.clone());
        assert!(vault.get("s1").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
