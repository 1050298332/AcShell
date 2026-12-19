# AcShell · 艾壳终端

**免费 · 开源** 的跨平台终端工作台，支持 SSH、SFTP、VNC、RDP、本机终端与文件管理，一个窗口完成「连接 · 运维 · 传文件」。

[Gitee](https://gitee.com/zhao_yunmeng/ac-shell) · [GitHub](https://github.com/1050298332/AcShell) · [MIT License](LICENSE)

![AcShell 主界面](docs/screenshots/main.jpg)

## 功能亮点

- **多协议工作台**：SSH / SFTP、RDP、VNC 与本机终端，支持连接分组、标记色、搜索，以及跳板机、端口转发、X11 等高级选项。
- **终端与命令速查**：多窗口标签、终端查找与时间戳；输入命令时显示中文说明，常用命令速查内置 Linux / macOS、Windows CMD、PowerShell 三套命令，并动态读取当前 Shell 的可用命令。
- **文件管理**：SFTP 与本机文件面板支持左右停靠、右键菜单、上传队列与进度、断点续传、压缩 / 解压、SHA-256 校验和文本编辑。
- **多窗口切换**：标签栏支持单行滚动与多行换行，同名窗口自动编号；窗口下拉列表支持搜索，`Ctrl+Tab` 循环切换，`Alt+1–9`（macOS 为 `⌘1–9`）直达指定窗口。
- **设置与安全**：设置中心统一管理界面、终端与快捷键；鼠标所在区域可按 `Ctrl + = / - / 0`（macOS 为 `⌘`）独立缩放文字；凭据使用 AES-256-GCM 加密保存，并支持主机指纹校验。


## 下载

安装包与 SHA-256 校验文件在 Releases 页面单独提供，不提交到仓库。当前版本 `0.1.4`，提供 macOS（Apple Silicon）`dmg` 与 Windows `x64` 安装包。

- [Gitee Releases](https://gitee.com/zhao_yunmeng/ac-shell/releases)
- [GitHub Releases](https://github.com/1050298332/AcShell/releases)

## 许可

[MIT License](LICENSE)


## 演示动图

以下动图均由界面预览模式（mock 数据）实录，展示真实交互。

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
