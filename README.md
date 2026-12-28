# AcShell · 艾壳终端

AcShell 是一个免费开源的跨平台终端工作台，支持 SSH、SFTP、VNC、RDP、本机终端和文件管理。

[Gitee](https://gitee.com/zhao_yunmeng/ac-shell) · [GitHub](https://github.com/1050298332/AcShell) · [MIT License](LICENSE)

![AcShell 主界面](docs/screenshots/main.jpg)

## 功能

### 连接与终端

- 支持 SSH / SFTP、RDP、VNC 和本机终端。连接可以分组、标记颜色和搜索，SSH 还支持跳板机、端口转发和 X11。X11 转发自带跨平台 X Server：Windows 随包内置 yserver（多窗口、剪贴板同步和随机 Cookie 认证），macOS 随包附带官方签名/公证的 XQuartz 安装包，可在界面中一键安装（需要管理员授权）后自动管理本机 XQuartz，Linux 复用桌面会话的 X11 / XWayland；未检测到 X 服务器时会给出提示。可在「设置 → X 服务」中独立测试启动并复制失败诊断；启用 X11 的终端标签会显示 X 服务标识，点击可查看配置与状态，并手动开启或关闭 X Server。
- 终端支持多标签、查找和行时间戳。时间戳在命令回车后记录实际执行时间，正在输入的行不显示。
- 输入命令时会显示中文说明和常用命令速查，可用 ↑↓ 选择候选项、Tab 补全选中项。速查内置 Linux / macOS、Windows CMD、PowerShell 三套命令，也会读取当前 Shell 中可用的命令。支持收藏命令、自定义快捷片段，以及 `nohup java -jar`、`tail -f`、端口占用排查等示例。片段里的 `{host}`、`{user}`、`{port}` 会按当前会话替换，点击后只插入终端，不自动执行。
- 高风险命令发送前会弹窗确认。默认对 `rm`、`sh`、`bash` 等命令进行二次确认，可在「设置 → 安全确认」中增删命令或关闭功能。确认框里显示的命令与实际执行的命令一致，Tab 补全、历史命令、光标编辑、多行粘贴和速查插入都会经过检查；如果终端回显超时、无法确认命令内容，也会先弹确认而不是直接执行。这个检查只是辅助提醒，不能代替自己的判断。

### 文件管理

- SFTP 和本机文件面板支持左右停靠，也可以设为自动隐藏。默认连接列表固定在左侧，文件管理固定在右侧，两者都可以在设置中改到另一侧或改成自动隐藏。固定显示时边缘窄轨一直保留，点击可收起；自动隐藏时点击边缘标签展开，再次点击收起，按 Esc 也能收起。展开后会占用布局空间，终端自动让位，点击终端或切换焦点不会自动收起。同一侧的两个管理器会合并为一列窄轨，展开一个时另一个自动收起。
- 支持右键菜单、上传队列与进度、断点续传、压缩 / 解压、SHA-256 校验和文本编辑。传输列表会标出上传或下载方向，并显示文件加入、开始、完成和结束时间。
- 上传或粘贴遇到重名时可以选择跳过、覆盖或保留两者（自动编号），确认框只在文件管理区域内显示。删除文件或目录前会显示类型、路径和风险原因，涉及敏感路径时需要额外勾选确认。解压非空目录时可以新建文件夹。修改权限或所有者前会提示递归、全局可写、setuid 等风险。

### 多窗口与分屏

- 标签栏支持拖动排序、单行滚动和多行换行，同名窗口会自动编号。
- 支持左右 / 上下嵌套分屏，最多同时显示 4 个连接窗口。点击分屏按钮或把标签拖到终端区域的上 / 下 / 左 / 右边缘即可创建；拖动分屏标题栏可以调整位置，拖动分隔线可以调整宽高，双击分隔线恢复均分。
- 窗口下拉列表支持搜索，`Ctrl+Tab` 循环切换，`Alt+1–9`（macOS 使用 `⌘1–9`）直达指定窗口。

### JAR 工作区

- 内置精简 JRE 和 Vineflower 反编译引擎，不需要本机安装 Java。可以从侧边栏、空状态或本机文件面板右键 `.jar` 进入。
- 支持标准 JAR 和 Spring Boot `BOOT-INF/classes` 结构。点击 `.class` 时按需反编译并缓存源码，支持复制和导出当前源码。暂不支持浏览或反编译嵌套的 `BOOT-INF/lib/*.jar`。
- `yml` / `yaml` 可以直接编辑保存，`properties` / `xml` / `json` 等文本只读预览。覆盖保存前会默认在原 JAR 同目录生成带当日日期的备份，同一天多次保存会追加序号；备份开关和命名模板可在设置中修改，也会随配置一起导入导出。

### 设置与安全

- 设置中心统一管理界面、终端、X 服务、安全确认、JAR 备份和快捷键，内置深海青绿、明亮日间等预设主题，也可以逐项自定义配色。鼠标所在区域可按 `Ctrl + = / - / 0`（macOS 使用 `⌘`）单独缩放文字。
- 凭据使用 AES-256-GCM 加密保存，并支持主机指纹校验。配置导入 / 导出包含连接、主题、偏好、快捷片段、JAR 备份和安全确认设置，不包含密码与密钥。

## 下载

安装包和 SHA-256 校验文件在 Releases 页面提供，不提交到仓库。当前版本 `0.2.3`，提供 macOS（Apple Silicon）`dmg` 和 Windows `x64` 安装包。

- [Gitee Releases](https://gitee.com/zhao_yunmeng/ac-shell/releases)
- [GitHub Releases](https://github.com/1050298332/AcShell/releases)

## 许可

[MIT License](LICENSE)

## 演示动图

以下动图使用界面预览模式（mock 数据）录制，展示真实交互。

### 多窗口切换与搜索

![多窗口切换演示](docs/gifs/windows.gif)

### 新建连接与高级选项

![新建连接演示](docs/gifs/connection.gif)

### 终端命令提示与常用命令速查

![终端命令提示、常用命令速查与插入演示](docs/gifs/commands.gif)

### 文件管理、上传队列与左右停靠

![文件管理演示](docs/gifs/files.gif)

### 设置中心与区域缩放

![设置中心演示](docs/gifs/settings.gif)

## 界面截图

| 新建连接 | 常用命令速查 |
| :---: | :---: |
| [![新建连接](docs/screenshots/new-connection.jpg)](docs/screenshots/new-connection.jpg) | [![常用命令速查](docs/screenshots/commands.jpg)](docs/screenshots/commands.jpg) |
| **设置中心** | **快捷键** |
| [![设置中心](docs/screenshots/settings.jpg)](docs/screenshots/settings.jpg) | [![快捷键](docs/screenshots/shortcuts.jpg)](docs/screenshots/shortcuts.jpg) |
| **多窗口列表** | **文件管理停靠在左侧** |
| [![多窗口列表](docs/screenshots/windows.jpg)](docs/screenshots/windows.jpg) | [![文件管理停靠在左侧](docs/screenshots/file-dock-left.jpg)](docs/screenshots/file-dock-left.jpg) |
