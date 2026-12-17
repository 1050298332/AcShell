/** 常用命令速查与中文提示数据：Linux/macOS、Windows CMD、PowerShell 三套。 */

export type CommandCategory =
  | "文件与目录"
  | "查看与编辑"
  | "权限与用户"
  | "系统与进程"
  | "网络与端口"
  | "SSH 与传输"
  | "压缩与软件包"
  | "批处理与变量"
  | "对象与管道";

/** 终端命令风格：SSH / macOS / Linux 用 posix，Windows 分 cmd 与 powershell。 */
export type ShellFlavor = "posix" | "cmd" | "powershell";

export interface CommandInfo {
  name: string;
  desc: string;
  category: CommandCategory;
  /** 常见参数提示（输入命令并加空格后显示） */
  tip?: string;
  /** 可直接使用的示例 */
  example: string;
  /** 别名 / 短命令（PowerShell 的 ls、dir 等；输入别名同样给出提示） */
  aliases?: string[];
}

export interface CommandSet {
  flavor: ShellFlavor;
  /** 切换按钮上的名字 */
  label: string;
  /** 适用的 shell，用于副标题说明 */
  shells: string;
  categories: CommandCategory[];
  commands: CommandInfo[];
}

const POSIX_CATEGORIES: CommandCategory[] = [
  "文件与目录",
  "查看与编辑",
  "权限与用户",
  "系统与进程",
  "网络与端口",
  "SSH 与传输",
  "压缩与软件包",
  "批处理与变量",
];

const CMD_CATEGORIES: CommandCategory[] = [
  "文件与目录",
  "查看与编辑",
  "权限与用户",
  "系统与进程",
  "网络与端口",
  "SSH 与传输",
  "压缩与软件包",
  "批处理与变量",
];

const POWERSHELL_CATEGORIES: CommandCategory[] = [
  "文件与目录",
  "查看与编辑",
  "系统与进程",
  "网络与端口",
  "SSH 与传输",
  "压缩与软件包",
  "对象与管道",
];

const POSIX_COMMANDS: CommandInfo[] = [
  // ---------------- 文件与目录 ----------------
  {
    name: "ls",
    desc: "列出目录内容",
    category: "文件与目录",
    tip: "-l 详细信息 · -a 含隐藏文件 · -h 易读大小",
    example: "ls -lah /var/log",
  },
  {
    name: "cd",
    desc: "切换当前目录",
    category: "文件与目录",
    tip: ".. 上级目录 · ~ 家目录 · - 上次所在目录",
    example: "cd /etc/nginx",
  },
  {
    name: "pwd",
    desc: "显示当前所在路径",
    category: "文件与目录",
    tip: "无参数，输出当前绝对路径",
    example: "pwd",
  },
  {
    name: "mkdir",
    desc: "创建新目录",
    category: "文件与目录",
    tip: "-p 递归创建多级目录",
    example: "mkdir -p /opt/app/logs",
  },
  {
    name: "rmdir",
    desc: "删除空目录",
    category: "文件与目录",
    tip: "只能删除空目录，非空请用 rm -r",
    example: "rmdir /tmp/empty",
  },
  {
    name: "rm",
    desc: "删除文件或目录",
    category: "文件与目录",
    tip: "-r 递归目录 · -f 强制不询问 · -i 逐个确认",
    example: "rm -rf /tmp/cache",
  },
  {
    name: "cp",
    desc: "复制文件或目录",
    category: "文件与目录",
    tip: "-r 递归目录 · -a 保留权限属性 · -v 显示过程",
    example: "cp -r ./dist /var/www/app",
  },
  {
    name: "mv",
    desc: "移动或重命名文件",
    category: "文件与目录",
    tip: "同目录内移动等同于重命名",
    example: "mv old.log new.log",
  },
  {
    name: "touch",
    desc: "创建空文件或更新时间戳",
    category: "文件与目录",
    tip: "文件不存在时创建空文件",
    example: "touch app.log",
  },
  {
    name: "find",
    desc: "按条件查找文件",
    category: "文件与目录",
    tip: '-name 按名称 · -type f/d 类型 · -size 大小 · -mtime 修改天数',
    example: 'find /var/log -name "*.log" -mtime +7',
  },
  {
    name: "ln",
    desc: "创建链接",
    category: "文件与目录",
    tip: "-s 创建软链接（符号链接）· -f 覆盖已有链接",
    example: "ln -s /opt/app/current /var/www/app",
  },
  {
    name: "stat",
    desc: "查看文件详细属性",
    category: "文件与目录",
    tip: "显示大小、权限、inode 与修改时间",
    example: "stat /etc/passwd",
  },
  {
    name: "tree",
    desc: "树状显示目录结构",
    category: "文件与目录",
    tip: "-L 限制层级 · -a 含隐藏文件（可能需自行安装）",
    example: "tree -L 2 /etc",
  },

  // ---------------- 查看与编辑 ----------------
  {
    name: "cat",
    desc: "查看文件内容",
    category: "查看与编辑",
    tip: "-n 显示行号",
    example: "cat -n /etc/hosts",
  },
  {
    name: "less",
    desc: "分页查看大文件",
    category: "查看与编辑",
    tip: "空格翻页 · /关键词 搜索 · q 退出",
    example: "less /var/log/syslog",
  },
  {
    name: "head",
    desc: "查看文件开头几行",
    category: "查看与编辑",
    tip: "-n 指定行数，默认 10 行",
    example: "head -n 30 access.log",
  },
  {
    name: "tail",
    desc: "查看文件末尾内容",
    category: "查看与编辑",
    tip: "-f 实时跟踪新增内容 · -n 指定行数",
    example: "tail -f /var/log/nginx/error.log",
  },
  {
    name: "grep",
    desc: "搜索文本内容",
    category: "查看与编辑",
    tip: "-i 忽略大小写 · -r 递归目录 · -n 显示行号 · -v 反向匹配",
    example: 'grep -rn "error" /var/log',
  },
  {
    name: "sed",
    desc: "文本替换 / 流式编辑",
    category: "查看与编辑",
    tip: "-i 直接改文件 · s/旧/新/g 全局替换",
    example: "sed -i 's/8080/80/g' config.conf",
  },
  {
    name: "awk",
    desc: "按列处理文本",
    category: "查看与编辑",
    tip: "-F 指定分隔符 · '{print $1}' 输出第一列",
    example: "awk -F: '{print $1}' /etc/passwd",
  },
  {
    name: "wc",
    desc: "统计行数 / 词数 / 字节数",
    category: "查看与编辑",
    tip: "-l 行数 · -w 词数 · -c 字节数",
    example: "wc -l access.log",
  },
  {
    name: "sort",
    desc: "对文本行排序",
    category: "查看与编辑",
    tip: "-n 按数值 · -r 倒序 · -k 指定排序列",
    example: "sort -nr -k2 data.txt",
  },
  {
    name: "uniq",
    desc: "去除相邻重复行",
    category: "查看与编辑",
    tip: "-c 统计重复次数，通常先 sort 再 uniq",
    example: "sort access.log | uniq -c",
  },
  {
    name: "diff",
    desc: "比较文件差异",
    category: "查看与编辑",
    tip: "-u 输出统一 diff 格式",
    example: "diff -u old.conf new.conf",
  },
  {
    name: "vim",
    desc: "终端文本编辑器",
    category: "查看与编辑",
    tip: "i 插入 · Esc 退出插入 · :wq 保存退出 · :q! 放弃修改",
    example: "vim /etc/nginx/nginx.conf",
  },
  {
    name: "nano",
    desc: "简单易用的文本编辑器",
    category: "查看与编辑",
    tip: "Ctrl+O 保存 · Ctrl+X 退出",
    example: "nano app.conf",
  },

  // ---------------- 权限与用户 ----------------
  {
    name: "chmod",
    desc: "修改文件权限",
    category: "权限与用户",
    tip: "755 可读写执行 · 644 普通文件 · +x 增加执行权限",
    example: "chmod +x deploy.sh",
  },
  {
    name: "chown",
    desc: "修改文件所有者",
    category: "权限与用户",
    tip: "-R 递归处理子目录",
    example: "chown -R www-data:www-data /var/www",
  },
  {
    name: "chgrp",
    desc: "修改文件所属组",
    category: "权限与用户",
    tip: "-R 递归处理子目录",
    example: "chgrp -R developers /opt/app",
  },
  {
    name: "sudo",
    desc: "以管理员权限执行命令",
    category: "权限与用户",
    tip: "-i 切换为 root 登录 shell · -u 指定用户",
    example: "sudo systemctl restart nginx",
  },
  {
    name: "su",
    desc: "切换用户身份",
    category: "权限与用户",
    tip: "- 同时加载目标用户环境变量",
    example: "su - deploy",
  },
  {
    name: "whoami",
    desc: "显示当前用户名",
    category: "权限与用户",
    tip: "无参数",
    example: "whoami",
  },
  {
    name: "id",
    desc: "查看用户 UID / GID / 所属组",
    category: "权限与用户",
    tip: "可接用户名查询指定用户",
    example: "id deploy",
  },
  {
    name: "passwd",
    desc: "修改用户密码",
    category: "权限与用户",
    tip: "可接用户名修改指定用户（需 root）",
    example: "passwd",
  },
  {
    name: "useradd",
    desc: "创建新用户",
    category: "权限与用户",
    tip: "-m 创建家目录 · -s 指定 Shell",
    example: "useradd -m -s /bin/bash alice",
  },
  {
    name: "usermod",
    desc: "修改用户属性",
    category: "权限与用户",
    tip: "-aG 追加附加组（常用）· -L 锁定账号",
    example: "usermod -aG sudo alice",
  },
  {
    name: "groups",
    desc: "查看用户所属组",
    category: "权限与用户",
    tip: "后面接用户名",
    example: "groups alice",
  },
  {
    name: "umask",
    desc: "查看 / 设置默认权限掩码",
    category: "权限与用户",
    tip: "常用 022（新目录 755 / 新文件 644）",
    example: "umask 022",
  },

  // ---------------- 系统与进程 ----------------
  {
    name: "ps",
    desc: "查看进程快照",
    category: "系统与进程",
    tip: "aux 查看全部进程 · -ef 全格式 · 常配合 grep 过滤",
    example: "ps aux | grep nginx",
  },
  {
    name: "top",
    desc: "实时查看系统资源与进程",
    category: "系统与进程",
    tip: "P 按 CPU 排序 · M 按内存排序 · q 退出",
    example: "top",
  },
  {
    name: "htop",
    desc: "交互式进程查看器",
    category: "系统与进程",
    tip: "比 top 更直观，部分系统需单独安装",
    example: "htop",
  },
  {
    name: "kill",
    desc: "结束指定进程",
    category: "系统与进程",
    tip: "-15 优雅退出（默认）· -9 强制结束",
    example: "kill -9 12345",
  },
  {
    name: "pkill",
    desc: "按名称结束进程",
    category: "系统与进程",
    tip: "-f 匹配完整命令行",
    example: 'pkill -f "java -jar app.jar"',
  },
  {
    name: "df",
    desc: "查看磁盘空间使用情况",
    category: "系统与进程",
    tip: "-h 易读单位 · -T 显示文件系统类型",
    example: "df -h",
  },
  {
    name: "du",
    desc: "统计目录 / 文件占用空间",
    category: "系统与进程",
    tip: "-sh 汇总当前目录总大小 · -h 易读单位",
    example: "du -sh /var/log",
  },
  {
    name: "free",
    desc: "查看内存使用情况",
    category: "系统与进程",
    tip: "-h 易读单位 · -m 以 MB 显示",
    example: "free -h",
  },
  {
    name: "uname",
    desc: "查看内核与系统架构",
    category: "系统与进程",
    tip: "-a 全部信息 · -m 架构（x86_64 / aarch64）",
    example: "uname -a",
  },
  {
    name: "uptime",
    desc: "查看运行时间与系统负载",
    category: "系统与进程",
    tip: "显示 1 / 5 / 15 分钟平均负载",
    example: "uptime",
  },
  {
    name: "systemctl",
    desc: "systemd 服务管理",
    category: "系统与进程",
    tip: "start / stop / restart / status / enable / disable",
    example: "sudo systemctl restart nginx",
  },
  {
    name: "journalctl",
    desc: "查看 systemd 服务日志",
    category: "系统与进程",
    tip: "-u 指定服务 · -f 实时跟踪 · --since 起始时间",
    example: "journalctl -u nginx -f",
  },
  {
    name: "dmesg",
    desc: "查看内核环形日志",
    category: "系统与进程",
    tip: "-T 显示可读时间戳 · -w 实时跟踪",
    example: "dmesg -T | tail -n 50",
  },
  {
    name: "crontab",
    desc: "定时任务管理",
    category: "系统与进程",
    tip: "-e 编辑 · -l 查看 · -r 删除全部",
    example: "crontab -e",
  },
  {
    name: "w",
    desc: "查看在线用户与活动",
    category: "系统与进程",
    tip: "无参数，显示登录来源与当前命令",
    example: "w",
  },
  {
    name: "last",
    desc: "查看最近登录记录",
    category: "系统与进程",
    tip: "-n 指定显示条数",
    example: "last -n 20",
  },
  {
    name: "history",
    desc: "查看本会话历史输入过的命令",
    category: "系统与进程",
    tip: "!n 再次执行第 n 条 · !! 执行上一条 · Ctrl+R 反向搜索 · -c 清空当前会话历史",
    example: "history | tail -n 20",
  },

  // ---------------- 网络与端口 ----------------
  {
    name: "ip",
    desc: "查看 / 配置网络（现代替代 ifconfig）",
    category: "网络与端口",
    tip: "addr 查看 IP · route 查看路由 · link 查看网卡",
    example: "ip addr show",
  },
  {
    name: "ping",
    desc: "测试网络连通性",
    category: "网络与端口",
    tip: "-c 指定次数 · -i 间隔秒数 · -I 指定网卡",
    example: "ping -c 4 8.8.8.8",
  },
  {
    name: "curl",
    desc: "发送 HTTP 请求 / 测试接口",
    category: "网络与端口",
    tip: "-I 只看响应头 · -L 跟随跳转 · -o 保存文件 · -X 指定方法",
    example: "curl -I http://127.0.0.1:8080",
  },
  {
    name: "wget",
    desc: "命令行下载文件",
    category: "网络与端口",
    tip: "-O 指定保存文件名 · -c 断点续传",
    example: "wget -O app.tar.gz https://example.com/app.tar.gz",
  },
  {
    name: "ss",
    desc: "查看端口与连接（现代替代 netstat）",
    category: "网络与端口",
    tip: "-tulnp 查看所有 TCP/UDP 监听端口及进程",
    example: "ss -tulnp",
  },
  {
    name: "netstat",
    desc: "查看网络连接与监听端口",
    category: "网络与端口",
    tip: "-tulnp 监听端口 · -an 全部连接",
    example: "netstat -tulnp",
  },
  {
    name: "nc",
    desc: "netcat，端口探测与调试",
    category: "网络与端口",
    tip: "-zv 探测端口 · -l 监听模式",
    example: "nc -zv 192.168.1.10 22",
  },
  {
    name: "dig",
    desc: "DNS 查询",
    category: "网络与端口",
    tip: "+short 仅输出结果 · @8.8.8.8 指定 DNS 服务器",
    example: "dig example.com +short",
  },
  {
    name: "nslookup",
    desc: "DNS 解析查询",
    category: "网络与端口",
    tip: "接域名查询 A 记录",
    example: "nslookup example.com",
  },
  {
    name: "traceroute",
    desc: "跟踪网络路由路径",
    category: "网络与端口",
    tip: "-n 不解析主机名 · -T 使用 TCP 探测",
    example: "traceroute -n example.com",
  },
  {
    name: "telnet",
    desc: "测试远程端口连通性",
    category: "网络与端口",
    tip: "连通后按 Ctrl+] 再输入 quit 退出",
    example: "telnet 192.168.1.10 3306",
  },
  {
    name: "firewall-cmd",
    desc: "firewalld 防火墙管理",
    category: "网络与端口",
    tip: "--list-all 查看规则 · --add-port=80/tcp --permanent 开放端口",
    example: "sudo firewall-cmd --add-port=8080/tcp --permanent",
  },
  {
    name: "ufw",
    desc: "Ubuntu 防火墙管理",
    category: "网络与端口",
    tip: "status 查看 · allow 80/tcp 放行 · enable 启用",
    example: "sudo ufw allow 22/tcp",
  },

  // ---------------- SSH 与传输 ----------------
  {
    name: "ssh",
    desc: "登录远程主机",
    category: "SSH 与传输",
    tip: "-p 端口 · -i 私钥 · -L/-R/-D 端口转发 · -v 调试",
    example: "ssh -p 2222 deploy@192.168.1.10",
  },
  {
    name: "scp",
    desc: "通过 SSH 复制文件",
    category: "SSH 与传输",
    tip: "-r 递归目录 · -P 指定端口（大写）· -i 私钥",
    example: "scp -P 2222 app.tar.gz deploy@192.168.1.10:/tmp/",
  },
  {
    name: "rsync",
    desc: "增量同步文件（推荐）",
    category: "SSH 与传输",
    tip: "-avz 归档压缩 · --delete 删除目标多余文件 · -e ssh 走 SSH",
    example: "rsync -avz ./dist/ deploy@192.168.1.10:/var/www/app/",
  },
  {
    name: "sftp",
    desc: "交互式 SFTP 文件传输",
    category: "SSH 与传输",
    tip: "put 上传 · get 下载 · ls/cd 浏览 · bye 退出",
    example: "sftp -P 2222 deploy@192.168.1.10",
  },
  {
    name: "ssh-keygen",
    desc: "生成 SSH 密钥对",
    category: "SSH 与传输",
    tip: "-t 类型（ed25519 / rsa）· -C 注释 · -f 输出文件",
    example: 'ssh-keygen -t ed25519 -C "me@example.com"',
  },
  {
    name: "ssh-copy-id",
    desc: "把公钥上传到远程主机",
    category: "SSH 与传输",
    tip: "-p 端口 · -i 指定公钥文件",
    example: "ssh-copy-id -i ~/.ssh/id_ed25519.pub deploy@192.168.1.10",
  },
  {
    name: "ssh-add",
    desc: "把私钥加入 ssh-agent",
    category: "SSH 与传输",
    tip: "-l 查看已加载 · -d 移除 · -D 全部清除",
    example: "ssh-add ~/.ssh/id_ed25519",
  },
  {
    name: "ssh-agent",
    desc: "管理 SSH 密钥代理",
    category: "SSH 与传输",
    tip: 'eval "$(ssh-agent -s)" 启动代理',
    example: 'eval "$(ssh-agent -s)"',
  },
  {
    name: "ssh-keyscan",
    desc: "获取远程 SSH 主机公钥",
    category: "SSH 与传输",
    tip: "-p 端口 · -t 类型；结果可写入 known_hosts",
    example: "ssh-keyscan -p 2222 192.168.1.10",
  },
  {
    name: "sshpass",
    desc: "非交互式 SSH 密码登录（谨慎使用）",
    category: "SSH 与传输",
    tip: "-p 密码；生产环境建议改用密钥认证",
    example: "sshpass -p 'password' ssh deploy@192.168.1.10",
  },
  {
    name: "tmux",
    desc: "终端复用器，防止断线丢失任务",
    category: "SSH 与传输",
    tip: "new -s 新建会话 · attach -t 恢复 · Ctrl+B D 脱离",
    example: "tmux new -s ops",
  },
  {
    name: "screen",
    desc: "老牌终端复用器",
    category: "SSH 与传输",
    tip: "screen -S 新建 · -r 恢复 · Ctrl+A D 脱离",
    example: "screen -S ops",
  },
  {
    name: "exit",
    desc: "退出当前 Shell / SSH 会话",
    category: "SSH 与传输",
    tip: "等同于 logout，可带退出码",
    example: "exit",
  },

  // ---------------- 压缩与软件包 ----------------
  {
    name: "tar",
    desc: "打包 / 解压 tar 归档",
    category: "压缩与软件包",
    tip: "-czf 打包 gzip · -xzf 解压 · -tzf 查看内容",
    example: "tar -czf app.tar.gz ./dist",
  },
  {
    name: "zip",
    desc: "创建 ZIP 压缩包",
    category: "压缩与软件包",
    tip: "-r 递归目录",
    example: "zip -r app.zip ./dist",
  },
  {
    name: "unzip",
    desc: "解压 ZIP 压缩包",
    category: "压缩与软件包",
    tip: "-d 指定解压目录 · -l 查看内容",
    example: "unzip app.zip -d /opt/app",
  },
  {
    name: "gzip",
    desc: "压缩文件（默认替换原文件）",
    category: "压缩与软件包",
    tip: "-d 解压 · -k 保留源文件",
    example: "gzip -k access.log",
  },
  {
    name: "gunzip",
    desc: "解压 .gz 文件",
    category: "压缩与软件包",
    tip: "-k 保留压缩包",
    example: "gunzip backup.sql.gz",
  },
  {
    name: "apt",
    desc: "Debian / Ubuntu 软件包管理",
    category: "压缩与软件包",
    tip: "update 更新索引 · install 安装 · remove 卸载",
    example: "sudo apt update && sudo apt install -y nginx",
  },
  {
    name: "yum",
    desc: "CentOS / RHEL 软件包管理",
    category: "压缩与软件包",
    tip: "install / remove / update / search",
    example: "sudo yum install -y nginx",
  },
  {
    name: "dnf",
    desc: "新版 Fedora / RHEL 软件包管理",
    category: "压缩与软件包",
    tip: "install / remove / upgrade / search",
    example: "sudo dnf install -y nginx",
  },
  {
    name: "rpm",
    desc: "RPM 包查询 / 安装",
    category: "压缩与软件包",
    tip: "-qa 查询已安装 · -ivh 安装包 · -ql 查看文件列表",
    example: "rpm -qa | grep nginx",
  },
  {
    name: "dpkg",
    desc: "Debian 包查询 / 安装",
    category: "压缩与软件包",
    tip: "-l 查询已安装 · -i 安装 .deb",
    example: "dpkg -l | grep nginx",
  },
  {
    name: "docker",
    desc: "容器管理（已安装时可用）",
    category: "压缩与软件包",
    tip: "ps 查看容器 · logs -f 看日志 · exec -it 进容器 · compose up -d",
    example: "docker ps -a",
  },
  {
    name: "docker-compose",
    desc: "编排多容器应用",
    category: "压缩与软件包",
    tip: "up -d 后台启动 · down 停止删除 · logs -f 查看日志",
    example: "docker-compose up -d",
  },

  // ---------------- 补充：日常运维高频 ----------------
  {
    name: "which",
    desc: "查找命令实际使用的可执行文件",
    category: "系统与进程",
    tip: "-a 列出 PATH 中全部同名命令",
    example: "which python3",
  },
  {
    name: "env",
    desc: "查看环境变量，或以指定变量运行命令",
    category: "批处理与变量",
    tip: "直接执行列出全部变量 · `env VAR=1 cmd` 临时注入变量",
    example: "env | grep PATH",
  },
  {
    name: "export",
    desc: "设置当前会话的环境变量",
    category: "批处理与变量",
    tip: "只对当前 shell 及子进程生效，写入 ~/.bashrc 可持久化",
    example: "export JAVA_HOME=/usr/lib/jvm/java-21",
  },
  {
    name: "alias",
    desc: "给命令起别名",
    category: "批处理与变量",
    tip: "直接执行可查看已有别名；写入 ~/.bashrc 可持久化",
    example: "alias ll='ls -lah'",
  },
  {
    name: "source",
    desc: "在当前 shell 中执行脚本（不新起进程）",
    category: "批处理与变量",
    tip: "等价于 `. 文件名`，常用于让配置立即生效",
    example: "source ~/.bashrc",
  },
  {
    name: "tee",
    desc: "输出到屏幕的同时写入文件",
    category: "查看与编辑",
    tip: "-a 追加写入 · 常配合 sudo 写受保护文件",
    example: "echo '127.0.0.1 app.local' | sudo tee -a /etc/hosts",
  },
  {
    name: "xargs",
    desc: "把标准输入拼成命令参数",
    category: "查看与编辑",
    tip: "-n 每次传几个参数 · -I{} 占位替换 · -0 配合 find -print0",
    example: "find . -name '*.log' -print0 | xargs -0 rm -f",
  },
  {
    name: "nohup",
    desc: "退出终端后命令继续运行",
    category: "系统与进程",
    tip: "常配合 `> out.log 2>&1 &` 后台运行",
    example: "nohup ./server.sh > server.log 2>&1 &",
  },
  {
    name: "lsof",
    desc: "查看进程打开的文件与端口占用",
    category: "网络与端口",
    tip: "-i:端口 查占用 · -u 用户名 查用户 · -p PID 查进程",
    example: "sudo lsof -i:8080",
  },
  {
    name: "mount",
    desc: "挂载磁盘 / 网络文件系统",
    category: "系统与进程",
    tip: "不带参数查看已挂载 · -o 指定选项 · umount 卸载",
    example: "sudo mount /dev/sdb1 /mnt/data",
  },
  {
    name: "lsblk",
    desc: "查看磁盘与分区结构",
    category: "系统与进程",
    tip: "-f 显示文件系统与 UUID",
    example: "lsblk -f",
  },
  {
    name: "shutdown",
    desc: "关机 / 重启 / 定时关机",
    category: "系统与进程",
    tip: "-r 重启 · -h 关机 · now 立即 · +10 十分钟后",
    example: "sudo shutdown -r now",
  },
  {
    name: "git",
    desc: "版本控制常用操作",
    category: "压缩与软件包",
    tip: "status 状态 · pull/push 同步 · log --oneline 历史 · checkout -b 新分支",
    example: "git pull --rebase && git status",
  },
  {
    name: "pip",
    desc: "Python 包管理",
    category: "压缩与软件包",
    tip: "install 安装 · -r requirements.txt 批量 · list --outdated 查可升级",
    example: "pip install -r requirements.txt",
  },
  {
    name: "open",
    desc: "用图形程序打开文件 / 目录（仅 macOS）",
    category: "文件与目录",
    tip: "-a 指定应用 · -R 在 Finder 中定位",
    example: "open -R ~/Downloads",
  },
];


// ================= Windows 命令提示符（cmd.exe） =================

const CMD_COMMANDS: CommandInfo[] = [
  // ---------------- 文件与目录 ----------------
  {
    name: "dir",
    desc: "列出目录内容",
    category: "文件与目录",
    tip: "/a 含隐藏文件 · /s 递归子目录 · /b 简洁格式 · /o 排序",
    example: "dir /a C:\\Windows",
  },
  {
    name: "cd",
    desc: "切换当前目录",
    category: "文件与目录",
    tip: "/d 跨盘符切换 · cd.. 上级目录 · cd\\ 回到盘符根目录",
    example: "cd /d D:\\projects",
  },
  {
    name: "md",
    desc: "创建目录（可一次建多级）",
    category: "文件与目录",
    aliases: ["mkdir"],
    tip: "路径不存在时会自动创建中间目录",
    example: "md D:\\app\\logs",
  },
  {
    name: "rd",
    desc: "删除目录",
    category: "文件与目录",
    aliases: ["rmdir"],
    tip: "/s 连同内容一起删除 · /q 不再确认",
    example: "rd /s /q C:\\temp\\cache",
  },
  {
    name: "del",
    desc: "删除文件",
    category: "文件与目录",
    aliases: ["erase"],
    tip: "/f 强制删除只读 · /q 静默 · /s 递归目录",
    example: "del /f /q *.log",
  },
  {
    name: "copy",
    desc: "复制文件",
    category: "文件与目录",
    tip: "/y 覆盖不询问 · /b 二进制复制",
    example: "copy config.ini D:\\backup\\",
  },
  {
    name: "xcopy",
    desc: "复制目录树（老式）",
    category: "文件与目录",
    tip: "/e 含空目录 · /i 目标视为目录 · /y 覆盖不询问 · /h 含隐藏文件",
    example: "xcopy src D:\\backup /e /i /y",
  },
  {
    name: "robocopy",
    desc: "稳健的文件 / 目录镜像复制",
    category: "文件与目录",
    tip: "/mir 镜像同步 · /e 递归 · /mt:8 多线程 · /xo 跳过旧文件",
    example: "robocopy D:\\data E:\\backup /mir /mt:8",
  },
  {
    name: "move",
    desc: "移动文件 / 目录",
    category: "文件与目录",
    tip: "/y 覆盖不询问；同目录移动等同于重命名",
    example: "move old.log logs\\",
  },
  {
    name: "ren",
    desc: "重命名文件 / 目录",
    category: "文件与目录",
    aliases: ["rename"],
    tip: "只改名字，不能指定新路径",
    example: "ren report.txt report-2026.txt",
  },
  {
    name: "attrib",
    desc: "查看 / 修改文件属性",
    category: "文件与目录",
    tip: "+h 隐藏 · -r 取消只读 · /s 递归 · /d 含目录",
    example: "attrib +h secret.txt",
  },
  {
    name: "mklink",
    desc: "创建符号链接 / 硬链接",
    category: "文件与目录",
    tip: "/d 目录链接 · /h 硬链接 · /j 目录联接（需管理员）",
    example: "mklink /d C:\\app D:\\projects\\app",
  },
  {
    name: "tree",
    desc: "树状显示目录结构",
    category: "文件与目录",
    tip: "/f 显示文件 · /a 使用 ASCII 字符",
    example: "tree /f D:\\projects",
  },

  // ---------------- 查看与编辑 ----------------
  {
    name: "type",
    desc: "查看文本文件内容",
    category: "查看与编辑",
    tip: "类似 Linux 的 cat；大文件建议配合 more",
    example: "type C:\\Windows\\System32\\drivers\\etc\\hosts",
  },
  {
    name: "find",
    desc: "在文件中搜索文本",
    category: "查看与编辑",
    tip: "/i 忽略大小写 · /v 反向匹配 · /n 显示行号 · /c 只统计条数",
    example: "find /i \"error\" app.log",
  },
  {
    name: "findstr",
    desc: "支持正则的文件内容搜索",
    category: "查看与编辑",
    tip: "/s 递归目录 · /i 忽略大小写 · /n 行号 · /r 正则 · /v 反向",
    example: "findstr /s /i /n \"timeout\" *.log",
  },
  {
    name: "notepad",
    desc: "用记事本打开 / 编辑文件",
    category: "查看与编辑",
    tip: "直接跟文件名；文件不存在时会提示新建",
    example: "notepad app.ini",
  },

  // ---------------- 权限与用户 ----------------
  {
    name: "icacls",
    desc: "查看 / 修改文件访问权限（ACL）",
    category: "权限与用户",
    tip: "/grant 授权 · /remove 移除 · /t 递归 · (OI)(CI) 继承给子项",
    example: "icacls D:\\app /grant Users:(OI)(CI)RX /t",
  },
  {
    name: "takeown",
    desc: "取得文件 / 目录所有权",
    category: "权限与用户",
    tip: "/r 递归 · /d y 自动确认 · 需管理员权限",
    example: "takeown /f D:\\app /r /d y",
  },
  {
    name: "runas",
    desc: "以其他用户身份运行程序",
    category: "权限与用户",
    tip: "/user: 指定账号；不会有 UAC 提权提示",
    example: "runas /user:Administrator cmd",
  },
  {
    name: "whoami",
    desc: "查看当前用户与权限",
    category: "权限与用户",
    tip: "/priv 查看特权 · /groups 查看用户组 · /all 全部信息",
    example: "whoami /priv",
  },

  // ---------------- 系统与进程 ----------------
  {
    name: "tasklist",
    desc: "查看正在运行的进程",
    category: "系统与进程",
    tip: "/v 详细信息 · /svc 含服务 · /fi 过滤条件",
    example: "tasklist /fi \"imagename eq chrome.exe\"",
  },
  {
    name: "taskkill",
    desc: "结束指定进程",
    category: "系统与进程",
    tip: "/im 按映像名 · /pid 按 PID · /f 强制 · /t 连同子进程",
    example: "taskkill /im notepad.exe /f",
  },
  {
    name: "sc",
    desc: "Windows 服务管理",
    category: "系统与进程",
    tip: "query 查询 · start/stop 启停 · qc 查看配置 · config 修改启动类型",
    example: "sc query state= all",
  },
  {
    name: "net",
    desc: "服务 / 用户 / 共享管理",
    category: "系统与进程",
    tip: "start/stop 服务 · user 账号 · localgroup 组 · use 映射共享盘",
    example: "net start",
  },
  {
    name: "systeminfo",
    desc: "查看系统版本、内存与补丁信息",
    category: "系统与进程",
    tip: "输出较长，常配合 findstr 过滤",
    example: "systeminfo | findstr /i \"OS 内存\"",
  },
  {
    name: "hostname",
    desc: "显示计算机名",
    category: "系统与进程",
    tip: "无参数；改名请用 Rename-Computer 或系统设置",
    example: "hostname",
  },
  {
    name: "ver",
    desc: "显示 Windows 版本号",
    category: "系统与进程",
    tip: "cmd 内置命令，无参数",
    example: "ver",
  },
  {
    name: "shutdown",
    desc: "关机 / 重启 / 注销",
    category: "系统与进程",
    tip: "/s 关机 · /r 重启 · /t 延时秒数 · /a 取消 · /l 注销",
    example: "shutdown /r /t 0",
  },
  {
    name: "timeout",
    desc: "脚本中延时等待",
    category: "系统与进程",
    tip: "/t 秒数 · /nobreak 忽略按键",
    example: "timeout /t 5 /nobreak",
  },

  // ---------------- 网络与端口 ----------------
  {
    name: "ipconfig",
    desc: "查看网络配置",
    category: "网络与端口",
    tip: "/all 全部详情 · /flushdns 清 DNS 缓存 · /release /renew 重取 IP",
    example: "ipconfig /all",
  },
  {
    name: "ping",
    desc: "测试网络连通性",
    category: "网络与端口",
    tip: "-n 次数 · -t 持续 ping（Ctrl+C 停止）· -4/-6 指定协议",
    example: "ping -n 4 8.8.8.8",
  },
  {
    name: "tracert",
    desc: "跟踪路由路径",
    category: "网络与端口",
    tip: "-d 不解析主机名 · -4/-6 指定协议",
    example: "tracert -d example.com",
  },
  {
    name: "nslookup",
    desc: "DNS 解析查询",
    category: "网络与端口",
    tip: "可直接查 A 记录，或进入交互模式后 set type=mx",
    example: "nslookup example.com",
  },
  {
    name: "netstat",
    desc: "查看端口监听与连接",
    category: "网络与端口",
    tip: "-ano 显示 PID · -r 路由表 · 常配合 findstr :端口",
    example: "netstat -ano | findstr :443",
  },
  {
    name: "route",
    desc: "查看 / 修改路由表",
    category: "网络与端口",
    tip: "print 查看 · add 添加 · delete 删除（需管理员）",
    example: "route print",
  },
  {
    name: "arp",
    desc: "查看 ARP 缓存",
    category: "网络与端口",
    tip: "-a 查看 · -d 清除（需管理员）",
    example: "arp -a",
  },
  {
    name: "netsh",
    desc: "网络配置（防火墙 / WiFi / 代理）",
    category: "网络与端口",
    tip: "wlan show profiles 查 WiFi · advfirewall 防火墙 · winhttp 代理",
    example: "netsh wlan show profiles",
  },
  {
    name: "curl",
    desc: "发送 HTTP 请求（Win10 1803+ 自带）",
    category: "网络与端口",
    tip: "-I 只看响应头 · -L 跟随跳转 · -o 保存文件 · -X 指定方法",
    example: "curl -I https://example.com",
  },
  {
    name: "certutil",
    desc: "证书管理 / 文件哈希 / 下载文件",
    category: "网络与端口",
    tip: "-hashfile 计算哈希 · -urlcache -split -f 下载文件",
    example: "certutil -hashfile setup.exe SHA256",
  },

  // ---------------- SSH 与传输 ----------------
  {
    name: "ssh",
    desc: "远程登录 Linux（Windows 可选组件）",
    category: "SSH 与传输",
    tip: "-p 端口 · -i 私钥 · -L/-R 端口转发；需在「可选功能」中安装 OpenSSH 客户端",
    example: "ssh -p 2222 deploy@192.168.1.10",
  },
  {
    name: "scp",
    desc: "通过 SSH 复制文件",
    category: "SSH 与传输",
    tip: "-r 递归目录 · -P 端口（大写）· -i 私钥",
    example: "scp -P 22 app.zip deploy@192.168.1.10:/tmp/",
  },
  {
    name: "sftp",
    desc: "交互式 SFTP 传输",
    category: "SSH 与传输",
    tip: "put 上传 · get 下载 · ls/cd 浏览 · bye 退出",
    example: "sftp deploy@192.168.1.10",
  },

  // ---------------- 压缩与软件包 ----------------
  {
    name: "tar",
    desc: "打包 / 解压 tar.gz（Win10 1803+ 自带）",
    category: "压缩与软件包",
    tip: "-czf 打包 gzip · -xzf 解压 · -tzf 查看内容",
    example: "tar -czf app.tar.gz dist",
  },
  {
    name: "compact",
    desc: "NTFS 压缩 / 解压目录",
    category: "压缩与软件包",
    tip: "/c 压缩 · /u 解压 · /s:目录 递归",
    example: "compact /c /s:D:\\logs",
  },
  {
    name: "expand",
    desc: "解压 CAB 归档",
    category: "压缩与软件包",
    tip: "-F:* 解压全部文件",
    example: "expand app.cab -F:* D:\\app",
  },
  {
    name: "winget",
    desc: "Windows 软件包管理器",
    category: "压缩与软件包",
    tip: "search 搜索 · install 安装 · upgrade 升级 · list 已安装 · source update",
    example: "winget install Microsoft.PowerShell",
  },

  // ---------------- 批处理与变量 ----------------
  {
    name: "echo",
    desc: "输出文本，或回显变量",
    category: "批处理与变量",
    tip: "echo. 输出空行 · %变量% 取值 · @echo off 关闭脚本回显",
    example: "echo %USERPROFILE%",
  },
  {
    name: "set",
    desc: "查看 / 临时设置环境变量",
    category: "批处理与变量",
    tip: "只对当前窗口生效；set 变量名= 可清空变量",
    example: "set PATH",
  },
  {
    name: "setx",
    desc: "永久写入环境变量",
    category: "批处理与变量",
    tip: "/m 系统级（需管理员）；新开窗口才生效",
    example: "setx JAVA_HOME \"C:\\Program Files\\Java\\jdk-21\"",
  },
  {
    name: "where",
    desc: "查找命令所在位置",
    category: "批处理与变量",
    tip: "/r 目录 递归查找 · /q 只输出结果",
    example: "where python",
  },
  {
    name: "start",
    desc: "新窗口启动程序 / 打开文件",
    category: "批处理与变量",
    tip: "\"\" 空标题占位 · /b 不新开窗口 · /wait 等待结束 · 可用 start . 打开当前目录",
    example: "start \"\" notepad.exe",
  },
  {
    name: "cls",
    desc: "清屏",
    category: "批处理与变量",
    tip: "等价于 Ctrl+L 之外的命令式清屏",
    example: "cls",
  },
  {
    name: "chcp",
    desc: "切换控制台代码页",
    category: "批处理与变量",
    tip: "65001 = UTF-8 · 936 = GBK；乱码时先执行 chcp 65001",
    example: "chcp 65001",
  },
  {
    name: "for",
    desc: "批处理循环",
    category: "批处理与变量",
    tip: "for %i in (*.txt) do echo %i · /r 递归 · /l 数字范围 · /f 读文件",
    example: "for %f in (*.log) do echo %f",
  },
  {
    name: "if",
    desc: "批处理条件判断",
    category: "批处理与变量",
    tip: "if exist 文件 · if errorlevel 1 · if defined 变量 · not 取反",
    example: "if exist app.exe start app.exe",
  },
  {
    name: "call",
    desc: "调用另一个批处理并返回",
    category: "批处理与变量",
    tip: "不加 call 直接运行 .bat 会移交控制权不返回",
    example: "call build.bat release",
  },
  {
    name: "exit",
    desc: "退出当前 cmd 窗口",
    category: "批处理与变量",
    tip: "exit /b 只退出脚本，回到调用处",
    example: "exit",
  },
  {
    name: "powershell",
    desc: "从 cmd 启动 PowerShell",
    category: "批处理与变量",
    tip: "-NoLogo 不显示版权 · -File 执行脚本 · -Command 执行命令",
    example: "powershell -NoLogo",
  },
  {
    name: "wsl",
    desc: "进入 WSL 中的 Linux",
    category: "批处理与变量",
    tip: "-l -v 列出发行版 · -d 指定发行版 · --shutdown 关闭全部",
    example: "wsl -l -v",
  },
];

// ================= PowerShell =================

const POWERSHELL_COMMANDS: CommandInfo[] = [
  // ---------------- 文件与目录 ----------------
  {
    name: "Get-ChildItem",
    desc: "列出目录内容",
    category: "文件与目录",
    aliases: ["gci", "ls", "dir"],
    tip: "-Force 含隐藏项 · -Recurse 递归 · -Filter *.log · -File 只看文件",
    example: "Get-ChildItem C:\\Logs -Filter *.log -Recurse",
  },
  {
    name: "Set-Location",
    desc: "切换当前目录",
    category: "文件与目录",
    aliases: ["cd", "chdir", "sl"],
    tip: ".. 上级 · ~ 家目录 · D: 切盘符 · -Path 指定路径",
    example: "Set-Location D:\\projects",
  },
  {
    name: "Get-Location",
    desc: "显示当前路径",
    category: "文件与目录",
    aliases: ["pwd", "gl"],
    tip: "无参数，输出当前工作目录",
    example: "Get-Location",
  },
  {
    name: "New-Item",
    desc: "新建文件 / 目录 / 链接",
    category: "文件与目录",
    aliases: ["ni", "mkdir", "md"],
    tip: "-ItemType Directory 建目录 · -ItemType SymbolicLink 建链接 · -Force 补全中间目录",
    example: "New-Item -ItemType Directory -Path D:\\app\\logs -Force",
  },
  {
    name: "Remove-Item",
    desc: "删除文件 / 目录",
    category: "文件与目录",
    aliases: ["ri", "rm", "del", "erase", "rmdir"],
    tip: "-Recurse 递归 · -Force 含隐藏与只读 · -WhatIf 先预览",
    example: "Remove-Item D:\\temp -Recurse -Force",
  },
  {
    name: "Copy-Item",
    desc: "复制文件 / 目录",
    category: "文件与目录",
    aliases: ["cp", "copy", "cpi"],
    tip: "-Recurse 目录 · -Force 覆盖 · -Destination 目标",
    example: "Copy-Item .\\dist D:\\backup -Recurse -Force",
  },
  {
    name: "Move-Item",
    desc: "移动 / 重命名",
    category: "文件与目录",
    aliases: ["mv", "move", "mi"],
    tip: "-Force 覆盖已存在目标",
    example: "Move-Item .\\old.log .\\logs\\old.log",
  },
  {
    name: "Rename-Item",
    desc: "重命名文件 / 目录",
    category: "文件与目录",
    aliases: ["ren", "rename", "rni"],
    tip: "-NewName 新名字；批量改名可用 -PassThru 配合管道",
    example: "Rename-Item .\\report.txt -NewName report-2026.txt",
  },
  {
    name: "Get-Item",
    desc: "查看文件 / 目录对象信息",
    category: "文件与目录",
    aliases: ["gi"],
    tip: "| Format-List * 查看全部属性",
    example: "Get-Item .\\app.exe | Format-List *",
  },

  // ---------------- 查看与编辑 ----------------
  {
    name: "Get-Content",
    desc: "查看文件内容",
    category: "查看与编辑",
    aliases: ["gc", "cat", "type"],
    tip: "-Tail 50 末尾 50 行 · -Wait 实时跟踪 · -TotalCount 前 N 行 · -Raw 整文件",
    example: "Get-Content .\\app.log -Tail 50 -Wait",
  },
  {
    name: "Set-Content",
    desc: "写入文本文件（覆盖）",
    category: "查看与编辑",
    aliases: ["sc"],
    tip: "-Encoding utf8 指定编码 · -NoNewline 不追加换行",
    example: "Set-Content .\\hosts.txt '127.0.0.1 app.local' -Encoding utf8",
  },
  {
    name: "Add-Content",
    desc: "追加文本到文件",
    category: "查看与编辑",
    aliases: ["ac"],
    tip: "-Encoding utf8 避免中文乱码",
    example: "Add-Content .\\app.log \"启动于 $(Get-Date)\" -Encoding utf8",
  },
  {
    name: "Select-String",
    desc: "在文件 / 输出中搜索文本（类似 grep）",
    category: "查看与编辑",
    aliases: ["sls"],
    tip: "-Pattern 正则 · -Path *.log · -CaseSensitive 区分大小写 · -NotMatch 反向",
    example: "Select-String -Path .\\*.log -Pattern 'error' -CaseSensitive",
  },
  {
    name: "Out-File",
    desc: "把管道结果写入文件",
    category: "查看与编辑",
    aliases: [">"],
    tip: "-Append 追加 · -Encoding utf8 · -Width 避免截断长行",
    example: "Get-Process | Out-File .\\procs.txt -Encoding utf8",
  },
  {
    name: "Get-Help",
    desc: "查看命令帮助与示例",
    category: "查看与编辑",
    aliases: ["help", "man"],
    tip: "-Examples 常用示例 · -Full 完整说明 · -Online 打开网页文档",
    example: "Get-Help Get-ChildItem -Examples",
  },
  {
    name: "Get-Command",
    desc: "查找命令、别名与模块",
    category: "查看与编辑",
    aliases: ["gcm"],
    tip: "-Name 支持通配符 · -Module 指定模块 · -CommandType Alias 只查别名",
    example: "Get-Command *service*",
  },

  // ---------------- 系统与进程 ----------------
  {
    name: "Get-Process",
    desc: "查看进程",
    category: "系统与进程",
    aliases: ["ps", "gps"],
    tip: "-Name 指定名称 · -Id 指定 PID · | Sort CPU -Descending 排序",
    example: "Get-Process | Sort-Object CPU -Descending | Select-Object -First 5",
  },
  {
    name: "Stop-Process",
    desc: "结束进程",
    category: "系统与进程",
    aliases: ["kill", "spps"],
    tip: "-Name 按名称 · -Id 按 PID · -Force 强制",
    example: "Stop-Process -Name notepad -Force",
  },
  {
    name: "Get-Service",
    desc: "查看服务及运行状态",
    category: "系统与进程",
    aliases: ["gsv"],
    tip: "-Name 指定服务 · | Where-Object Status -eq Running 只看运行中",
    example: "Get-Service | Where-Object Status -eq Running",
  },
  {
    name: "Restart-Service",
    desc: "重启服务",
    category: "系统与进程",
    tip: "-Name 服务名 · -Force 忽略依赖提示；需管理员权限",
    example: "Restart-Service -Name Spooler",
  },
  {
    name: "Start-Service",
    desc: "启动服务",
    category: "系统与进程",
    aliases: ["sasv"],
    tip: "-Name 服务名；需管理员权限",
    example: "Start-Service -Name W32Time",
  },
  {
    name: "Get-CimInstance",
    desc: "查询 WMI 系统信息",
    category: "系统与进程",
    aliases: ["gcim"],
    tip: "Win32_OperatingSystem 系统 · Win32_LogicalDisk 磁盘 · Win32_ComputerSystem 硬件",
    example: "Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,FreeSpace,Size",
  },
  {
    name: "Get-ComputerInfo",
    desc: "汇总系统与硬件信息",
    category: "系统与进程",
    tip: "输出较长，可 | Select-Object OsName,OsVersion,CsProcessors",
    example: "Get-ComputerInfo | Select-Object OsName,OsVersion",
  },
  {
    name: "Get-WinEvent",
    desc: "读取事件日志",
    category: "系统与进程",
    tip: "-LogName System/Application · -MaxEvents 20 · -FilterHashtable 精确过滤",
    example: "Get-WinEvent -LogName System -MaxEvents 20",
  },
  {
    name: "Get-ScheduledTask",
    desc: "查看计划任务",
    category: "系统与进程",
    tip: "| Where-Object State -eq Ready 只看就绪 · Get-ScheduledTaskInfo 查看上次结果",
    example: "Get-ScheduledTask | Where-Object State -eq Ready",
  },
  {
    name: "Get-History",
    desc: "查看本会话历史命令",
    category: "系统与进程",
    aliases: ["h", "history", "ghy"],
    tip: "Invoke-History 12 重新执行第 12 条 · Ctrl+R 反向搜索",
    example: "Get-History | Select-Object -Last 10",
  },
  {
    name: "Get-Volume",
    desc: "查看磁盘分区与剩余空间",
    category: "系统与进程",
    tip: "| Format-Table 更紧凑 · -DriveLetter C 只看 C 盘",
    example: "Get-Volume | Format-Table DriveLetter,FileSystemLabel,SizeRemaining,Size",
  },

  // ---------------- 网络与端口 ----------------
  {
    name: "Test-NetConnection",
    desc: "测试主机连通性与端口",
    category: "网络与端口",
    aliases: ["tnc"],
    tip: "-ComputerName 目标 · -Port 端口 · -InformationLevel Detailed",
    example: "Test-NetConnection 192.168.1.10 -Port 22",
  },
  {
    name: "Test-Connection",
    desc: "ping 测试",
    category: "网络与端口",
    tip: "-Count 4 次数 · -TargetName 目标 · -Quiet 只返回成功与否",
    example: "Test-Connection 8.8.8.8 -Count 4",
  },
  {
    name: "Get-NetIPConfiguration",
    desc: "查看 IP / 网关 / DNS 配置",
    category: "网络与端口",
    aliases: ["gip"],
    tip: "| Format-List 查看全部 · 相当于 ipconfig /all 的结构化版本",
    example: "Get-NetIPConfiguration | Format-List",
  },
  {
    name: "Get-NetTCPConnection",
    desc: "查看 TCP 连接与监听端口",
    category: "网络与端口",
    tip: "-LocalPort 8080 查端口占用 · -State Listen 只看监听 · | Select OwningProcess",
    example: "Get-NetTCPConnection -LocalPort 443 -State Listen",
  },
  {
    name: "Resolve-DnsName",
    desc: "DNS 解析查询",
    category: "网络与端口",
    tip: "-Type MX/TXT 查其他记录 · -Server 指定 DNS",
    example: "Resolve-DnsName example.com",
  },
  {
    name: "Invoke-WebRequest",
    desc: "发送 HTTP 请求 / 下载文件",
    category: "网络与端口",
    aliases: ["iwr", "curl", "wget"],
    tip: "-OutFile 保存 · -Method POST · -Headers · -Body；PowerShell 7 里 curl 不再是别名",
    example: "Invoke-WebRequest https://example.com -OutFile page.html",
  },
  {
    name: "Invoke-RestMethod",
    desc: "调用 REST API 并自动解析 JSON",
    category: "网络与端口",
    aliases: ["irm"],
    tip: "-Uri 地址 · -Method · -Body (@{a=1} | ConvertTo-Json)",
    example: "Invoke-RestMethod https://api.example.com/health",
  },
  {
    name: "Get-NetFirewallRule",
    desc: "查看防火墙规则",
    category: "网络与端口",
    tip: "-Enabled True 只看启用 · -Direction Inbound 入站 · | Select DisplayName,Action",
    example: "Get-NetFirewallRule -Enabled True | Select-Object -First 10 DisplayName,Action",
  },

  // ---------------- SSH 与传输 ----------------
  {
    name: "Enter-PSSession",
    desc: "进入远程 PowerShell 会话",
    category: "SSH 与传输",
    tip: "-ComputerName 目标 · -Credential 凭据 · Exit-PSSession 退出",
    example: "Enter-PSSession -ComputerName 192.168.1.10 -Credential Administrator",
  },
  {
    name: "Invoke-Command",
    desc: "在远程主机执行命令",
    category: "SSH 与传输",
    aliases: ["icm"],
    tip: "-ComputerName 目标 · -ScriptBlock { } 脚本块 · -Credential 凭据",
    example: "Invoke-Command -ComputerName 192.168.1.10 -ScriptBlock { hostname }",
  },
  {
    name: "New-PSSession",
    desc: "建立可复用的远程会话",
    category: "SSH 与传输",
    tip: "-ComputerName · -Credential · 配合 Copy-Item -ToSession 传文件",
    example: "New-PSSession -ComputerName 192.168.1.10",
  },

  // ---------------- 压缩与软件包 ----------------
  {
    name: "Compress-Archive",
    desc: "压缩为 ZIP",
    category: "压缩与软件包",
    tip: "-Path 源 · -DestinationPath 目标 zip · -Force 覆盖 · -CompressionLevel",
    example: "Compress-Archive -Path .\\dist\\* -DestinationPath app.zip -Force",
  },
  {
    name: "Expand-Archive",
    desc: "解压 ZIP",
    category: "压缩与软件包",
    tip: "-DestinationPath 目标目录 · -Force 覆盖已有文件",
    example: "Expand-Archive .\\app.zip -DestinationPath D:\\app -Force",
  },
  {
    name: "Get-FileHash",
    desc: "计算文件哈希",
    category: "压缩与软件包",
    tip: "-Algorithm SHA256（默认）/ MD5 / SHA1",
    example: "Get-FileHash .\\setup.exe -Algorithm SHA256",
  },
  {
    name: "Get-Acl",
    desc: "查看文件 ACL 权限",
    category: "压缩与软件包",
    tip: "| Format-List 查看完整规则 · Set-Acl 可写回其他文件",
    example: "Get-Acl D:\\app | Format-List",
  },

  // ---------------- 对象与管道 ----------------
  {
    name: "Select-Object",
    desc: "选择属性 / 前 N 条",
    category: "对象与管道",
    aliases: ["select"],
    tip: "-First 5 · -Last 5 · -Property Name,CPU · -ExpandProperty 展开单值",
    example: "Get-Process | Select-Object -First 5 Name,CPU",
  },
  {
    name: "Where-Object",
    desc: "按条件过滤对象",
    category: "对象与管道",
    aliases: ["where", "?"],
    tip: "-eq/-ne/-gt/-like 比较 · 简写形式 { $_.CPU -gt 10 }",
    example: "Get-Process | Where-Object CPU -gt 10",
  },
  {
    name: "ForEach-Object",
    desc: "对每一项执行操作",
    category: "对象与管道",
    aliases: ["foreach", "%"],
    tip: "$_ 表示当前项 · -Parallel（PowerShell 7）",
    example: "Get-ChildItem *.log | ForEach-Object { $_.Name }",
  },
  {
    name: "Sort-Object",
    desc: "排序",
    category: "对象与管道",
    aliases: ["sort"],
    tip: "-Property CPU -Descending · -Unique 去重",
    example: "Get-Process | Sort-Object CPU -Descending",
  },
  {
    name: "Measure-Object",
    desc: "统计数量 / 求和 / 平均",
    category: "对象与管道",
    aliases: ["measure"],
    tip: "-Sum · -Average · -Maximum · -Minimum",
    example: "Get-ChildItem | Measure-Object -Sum Length",
  },
  {
    name: "Group-Object",
    desc: "按属性分组统计",
    category: "对象与管道",
    aliases: ["group"],
    tip: "-Property 分组字段 · | Sort Count -Descending 看最多的一组",
    example: "Get-Process | Group-Object -Property ProcessName | Sort-Object Count -Descending",
  },
  {
    name: "ConvertTo-Json",
    desc: "对象转 JSON",
    category: "对象与管道",
    tip: "-Depth 5 避免深层截断 · -Compress 紧凑输出",
    example: "Get-Process | Select-Object Name,CPU -First 3 | ConvertTo-Json",
  },
  {
    name: "ConvertFrom-Json",
    desc: "JSON 转对象",
    category: "对象与管道",
    tip: "常配合 Invoke-RestMethod 或 Get-Content -Raw 使用",
    example: "Get-Content .\\config.json -Raw | ConvertFrom-Json",
  },
  {
    name: "Get-Member",
    desc: "查看对象有哪些属性和方法",
    category: "对象与管道",
    aliases: ["gm"],
    tip: "调试管道时先 Get-Member 看结构",
    example: "Get-Process | Get-Member",
  },
  {
    name: "Start-Process",
    desc: "启动进程 / 提权运行",
    category: "对象与管道",
    aliases: ["start", "saps"],
    tip: "-Verb RunAs 以管理员运行 · -Wait 等待结束 · -WindowStyle Hidden",
    example: "Start-Process notepad -Verb RunAs",
  },
  {
    name: "Clear-Host",
    desc: "清屏",
    category: "对象与管道",
    aliases: ["cls", "clear"],
    tip: "也可用 Ctrl+L",
    example: "Clear-Host",
  },
  {
    name: "Set-ExecutionPolicy",
    desc: "设置脚本执行策略",
    category: "对象与管道",
    tip: "RemoteSigned 常用 · -Scope CurrentUser 只改当前用户 · Get-ExecutionPolicy 查看",
    example: "Set-ExecutionPolicy RemoteSigned -Scope CurrentUser",
  },
];

// ================= 命令集合与提示计算 =================

export const COMMAND_SETS: Record<ShellFlavor, CommandSet> = {
  posix: {
    flavor: "posix",
    label: "Linux / macOS",
    shells: "bash / zsh",
    categories: POSIX_CATEGORIES,
    commands: POSIX_COMMANDS,
  },
  cmd: {
    flavor: "cmd",
    label: "Windows CMD",
    shells: "cmd.exe",
    categories: CMD_CATEGORIES,
    commands: CMD_COMMANDS,
  },
  powershell: {
    flavor: "powershell",
    label: "PowerShell",
    shells: "Windows PowerShell / pwsh",
    categories: POWERSHELL_CATEGORIES,
    commands: POWERSHELL_COMMANDS,
  },
};

export function commandSet(flavor: ShellFlavor): CommandSet {
  return COMMAND_SETS[flavor] ?? COMMAND_SETS.posix;
}

/**
 * 根据 shell 路径判断该用哪套命令提示：
 * powershell.exe / pwsh.exe → PowerShell，cmd.exe → CMD，其余（bash、zsh、fish…）→ POSIX。
 */
export function detectShellFlavor(shell?: string | null): ShellFlavor {
  if (!shell) return "posix";
  const base = shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (base.startsWith("pwsh") || base.startsWith("powershell")) return "powershell";
  if (base === "cmd" || base.startsWith("cmd.")) return "cmd";
  if (base === "wsl.exe" || base === "wsl") return "posix";
  return "posix";
}

/**
 * 会话对应的命令风格：SSH / VNC / RDP 远端默认按 Linux 处理；
 * 本机终端按实际（或配置的）shell 判断，避免在 Windows 上提示 Linux 命令。
 */
export function flavorOfSession(
  kind: string,
  resolvedShell?: string | null,
  configuredShell?: string | null,
): ShellFlavor {
  if (kind !== "local") return "posix";
  return detectShellFlavor(resolvedShell || configuredShell || "");
}

const INDEX = new Map<ShellFlavor, Map<string, CommandInfo>>();

function indexOf(flavor: ShellFlavor): Map<string, CommandInfo> {
  let map = INDEX.get(flavor);
  if (map) return map;
  map = new Map();
  for (const c of commandSet(flavor).commands) {
    map.set(c.name.toLowerCase(), c);
    for (const a of c.aliases ?? []) {
      if (!map.has(a.toLowerCase())) map.set(a.toLowerCase(), c);
    }
  }
  INDEX.set(flavor, map);
  return map;
}

export interface CommandHintMatch {
  mode: "prefix" | "usage";
  items: CommandInfo[];
  command: CommandInfo | null;
  token: string;
}

/**
 * 根据当前终端输入行计算命令提示（按 shell 风格取不同的命令表）：
 * - 正在输入命令名：按前缀（含别名）匹配并返回候选列表；
 * - 命令名后刚输入空格：返回该命令的作用、常用参数与示例。
 */
export function computeCommandHint(
  line: string,
  flavor: ShellFlavor = "posix",
): CommandHintMatch | null {
  if (!line || /^\s/.test(line)) return null;
  const trimmedStart = line.replace(/^\s+/, "");
  if (!trimmedStart) return null;

  const caseInsensitive = flavor !== "posix";
  const index = indexOf(flavor);

  const spaceIdx = trimmedStart.search(/\s/);
  if (spaceIdx > 0) {
    const token = trimmedStart.slice(0, spaceIdx);
    const rest = trimmedStart.slice(spaceIdx);
    // 只在命令名后刚打空格时给用法提示；开始输参数后隐藏，避免遮挡输出
    if (!/^\s+$/.test(rest) || rest.length > 2) return null;
    const cmd = index.get(caseInsensitive ? token.toLowerCase() : token);
    if (!cmd) return null;
    return { mode: "usage", items: [cmd], command: cmd, token };
  }

  const token = trimmedStart;
  if (!/^[a-zA-Z0-9_.-]+$/.test(token)) return null;
  const key = caseInsensitive ? token.toLowerCase() : token;
  const commands = commandSet(flavor).commands;
  const matches = commands.filter(
    (c) =>
      (caseInsensitive ? c.name.toLowerCase() : c.name).startsWith(key) ||
      (c.aliases ?? []).some((a) =>
        (caseInsensitive ? a.toLowerCase() : a).startsWith(key),
      ),
  );
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const aName = caseInsensitive ? a.name.toLowerCase() : a.name;
    const bName = caseInsensitive ? b.name.toLowerCase() : b.name;
    const aExact = aName === key ? 0 : (a.aliases ?? []).some((x) => (caseInsensitive ? x.toLowerCase() : x) === key) ? 1 : 2;
    const bExact = bName === key ? 0 : (b.aliases ?? []).some((x) => (caseInsensitive ? x.toLowerCase() : x) === key) ? 1 : 2;
    if (aExact !== bExact) return aExact - bExact;
    const lenDiff = a.name.length - b.name.length;
    if (lenDiff !== 0) return lenDiff;
    return a.name.localeCompare(b.name);
  });
  const items = matches.slice(0, 6);
  return {
    mode: "prefix",
    items,
    command: items.find((c) => c.name === matches[0].name) ?? null,
    token,
  };
}
