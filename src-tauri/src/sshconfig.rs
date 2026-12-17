//! `~/.ssh/config` 的最小可用解析器。
//!
//! 只处理日常真正会用到的指令：`Host` / `HostName` / `User` / `Port` /
//! `IdentityFile` / `ProxyJump`。`Include`、`Match`、`ControlMaster` 等
//! 一一实现成本很高且收益有限，遇到时跳过而不是报错。

use std::path::{Path, PathBuf};

use crate::model::Session;

#[derive(Debug, Default, Clone)]
pub struct SshHost {
    pub alias: String,
    pub hostname: Option<String>,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub identity: Option<String>,
    pub proxy_jump: Option<String>,
}

impl SshHost {
    /// 通配符条目（`Host *`）只作为默认值，不单独导入。
    fn is_pattern(&self) -> bool {
        self.alias.contains('*') || self.alias.contains('?')
    }
}

fn strip_comment(line: &str) -> &str {
    match line.find('#') {
        Some(i) => &line[..i],
        None => line,
    }
}

fn expand_home(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    path.to_string()
}

/// 解析配置文本。条目按出现顺序返回，重复的 Host 会合并（先出现的值优先）。
pub fn parse(text: &str) -> Vec<SshHost> {
    let mut out: Vec<SshHost> = Vec::new();
    let mut defaults = SshHost::default();
    let mut patterns: Vec<String> = Vec::new();
    let mut current = SshHost::default();
    // `Match` 块里的指令我们无法理解，直接跳过直到下一个 Host
    let mut in_match = false;

    fn flush(patterns: &[String], current: &SshHost, defaults: &SshHost, out: &mut Vec<SshHost>) {
        for pat in patterns {
            let mut h = current.clone();
            h.alias = pat.clone();
            if h.hostname.is_none() {
                h.hostname = defaults.hostname.clone();
            }
            if h.port.is_none() {
                h.port = defaults.port;
            }
            if h.user.is_none() {
                h.user = defaults.user.clone();
            }
            if h.identity.is_none() {
                h.identity = defaults.identity.clone();
            }
            if h.proxy_jump.is_none() {
                h.proxy_jump = defaults.proxy_jump.clone();
            }
            match out.iter_mut().find(|e| e.alias == h.alias) {
                Some(existing) => {
                    if existing.hostname.is_none() {
                        existing.hostname = h.hostname;
                    }
                    if existing.port.is_none() {
                        existing.port = h.port;
                    }
                    if existing.user.is_none() {
                        existing.user = h.user;
                    }
                    if existing.identity.is_none() {
                        existing.identity = h.identity;
                    }
                    if existing.proxy_jump.is_none() {
                        existing.proxy_jump = h.proxy_jump;
                    }
                }
                None => out.push(h),
            }
        }
    }

    for raw in text.lines() {
        let line = strip_comment(raw).trim();
        if line.is_empty() {
            continue;
        }
        // `Host` / `Match` 写成 `Key=value` 也算合法
        let (key, value) = match line.split_once('=') {
            Some((k, v)) if !k.contains(char::is_whitespace) => (k.trim(), v.trim()),
            _ => match line.split_once(char::is_whitespace) {
                Some((k, v)) => (k.trim(), v.trim()),
                None => (line, ""),
            },
        };
        let key = key.to_ascii_lowercase();

        match key.as_str() {
            "host" => {
                flush(&patterns, &current, &defaults, &mut out);
                patterns = value.split_whitespace().map(str::to_string).collect();
                current = SshHost::default();
                in_match = false;
            }
            "match" => {
                flush(&patterns, &current, &defaults, &mut out);
                patterns.clear();
                current = SshHost::default();
                in_match = true;
            }
            _ if in_match => {}
            "hostname" => {
                if !value.is_empty() {
                    if patterns == ["*"] {
                        defaults.hostname = Some(value.to_string());
                    } else {
                        current.hostname = Some(value.to_string());
                    }
                }
            }
            "port" => {
                if let Ok(p) = value.parse::<u16>() {
                    if patterns == ["*"] {
                        defaults.port = Some(p);
                    } else {
                        current.port = Some(p);
                    }
                }
            }
            "user" => {
                if !value.is_empty() {
                    if patterns == ["*"] {
                        defaults.user = Some(value.to_string());
                    } else {
                        current.user = Some(value.to_string());
                    }
                }
            }
            "identityfile" => {
                if !value.is_empty() {
                    let path = expand_home(value);
                    if patterns == ["*"] {
                        defaults.identity = Some(path);
                    } else {
                        current.identity = Some(path);
                    }
                }
            }
            "proxyjump" => {
                if !value.is_empty() && value != "none" {
                    if patterns == ["*"] {
                        defaults.proxy_jump = Some(value.to_string());
                    } else {
                        current.proxy_jump = Some(value.to_string());
                    }
                }
            }
            _ => {}
        }
    }
    flush(&patterns, &current, &defaults, &mut out);
    out.retain(|h| !h.is_pattern());
    out
}

pub fn default_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".ssh").join("config"))
}

/// `ProxyJump` 常见写法：`host`、`user@host`、`user@host:port`、`ssh://user@host:port`
fn jump_target(raw: &str) -> Option<(Option<String>, String, Option<u16>)> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    // 多级跳板 `a,b` 只取第一跳
    let first = raw.split(',').next()?.trim();
    let first = first.strip_prefix("ssh://").unwrap_or(first);
    let (user, rest) = match first.split_once('@') {
        Some((u, r)) => (Some(u.to_string()), r),
        None => (None, first),
    };
    // IPv6 形如 [::1]:22
    let (host, port) = if let Some(stripped) = rest.strip_prefix('[') {
        match stripped.split_once(']') {
            Some((h, after)) => (
                h.to_string(),
                after.strip_prefix(':').and_then(|p| p.parse().ok()),
            ),
            None => (rest.to_string(), None),
        }
    } else {
        match rest.rsplit_once(':') {
            Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) => {
                (h.to_string(), p.parse().ok())
            }
            _ => (rest.to_string(), None),
        }
    };
    if host.is_empty() {
        return None;
    }
    Some((user, host, port))
}

/// 读取并转换成可导入的会话。第二遍会把 `ProxyJump` 关联到同批次导入的跳板机。
pub fn import(path: &Path) -> anyhow::Result<Vec<Session>> {
    let text = std::fs::read_to_string(path)?;
    let hosts = parse(&text);
    let default_user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default();

    let mut sessions: Vec<Session> = hosts
        .iter()
        .map(|h| {
            let user = h.user.clone().unwrap_or_else(|| default_user.clone());
            let key = h.identity.clone().unwrap_or_default();
            Session {
                id: uuid::Uuid::new_v4().to_string(),
                name: h.alias.clone(),
                kind: "ssh".into(),
                host: h.hostname.clone().unwrap_or_else(|| h.alias.clone()),
                port: h.port.unwrap_or(22),
                user,
                auth: if key.is_empty() { "agent".into() } else { "key".into() },
                key_path: key,
                group: "ssh config".into(),
                color: String::new(),
                ..Default::default()
            }
        })
        .collect();

    // 关联跳板机
    let jumps: Vec<(usize, String)> = hosts
        .iter()
        .enumerate()
        .filter_map(|(i, h)| h.proxy_jump.clone().map(|j| (i, j)))
        .collect();
    for (idx, raw) in jumps {
        let Some((_user, host, _port)) = jump_target(&raw) else {
            continue;
        };
        // 优先按别名匹配，其次按真实主机名
        let found = sessions
            .iter()
            .position(|s| s.name == host)
            .or_else(|| sessions.iter().position(|s| s.host == host));
        if let Some(j) = found {
            if j != idx {
                sessions[idx].jump_id = sessions[j].id.clone();
            }
        }
    }

    Ok(sessions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_basic_hosts_and_defaults() {
        let text = r#"
# 全局默认
Host *
    User deploy
    Port 2222

Host web
    HostName 192.0.2.10
    IdentityFile ~/.ssh/id_ed25519

Host db
    HostName 192.0.2.11
    Port 2200
    ProxyJump web
    # 注释
"#;
        let hosts = parse(text);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "web");
        assert_eq!(hosts[0].hostname.as_deref(), Some("192.0.2.10"));
        assert_eq!(hosts[0].port, Some(2222), "应继承 Host * 的端口");
        assert_eq!(hosts[0].user.as_deref(), Some("deploy"));
        assert_eq!(hosts[1].port, Some(2200), "自己的 Port 优先");
        assert_eq!(hosts[1].proxy_jump.as_deref(), Some("web"));
    }

    #[test]
    fn skips_wildcards_and_matches() {
        let text = r#"
Host *
    User root
Match host foo
    Port 22
Host real
    HostName real.example.com
"#;
        let hosts = parse(text);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "real");
        assert_eq!(hosts[0].user.as_deref(), Some("root"));
    }

    #[test]
    fn supports_equals_syntax_and_multiple_aliases() {
        let text = "Host a b\nHostName=example.com\nPort=2022\n";
        let hosts = parse(text);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[1].alias, "b");
        assert_eq!(hosts[1].port, Some(2022));
    }

    #[test]
    fn parses_jump_targets() {
        assert_eq!(
            jump_target("root@192.0.2.1:2200"),
            Some((Some("root".into()), "192.0.2.1".into(), Some(2200)))
        );
        assert_eq!(
            jump_target("ssh://bastion"),
            Some((None, "bastion".into(), None))
        );
        assert_eq!(
            jump_target("[::1]:22"),
            Some((None, "::1".into(), Some(22)))
        );
        assert_eq!(jump_target("none"), Some((None, "none".into(), None)));
    }

    #[test]
    fn links_proxyjump_to_imported_session() {
        let dir = std::env::temp_dir().join(format!("acshell-cfg-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config");
        std::fs::write(&path, "Host bastion\n  HostName 192.0.2.2\n\nHost app\n  ProxyJump bastion\n").unwrap();
        let sessions = import(&path).unwrap();
        let app = sessions.iter().find(|s| s.name == "app").unwrap();
        let bastion = sessions.iter().find(|s| s.name == "bastion").unwrap();
        assert_eq!(app.jump_id, bastion.id);
        assert_eq!(app.auth, "agent");
        std::fs::remove_dir_all(&dir).ok();
    }
}
