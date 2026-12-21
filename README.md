# AcShell · 艾壳终端

**免费 · 开源** 的跨平台终端工作台，支持 SSH、SFTP、VNC、RDP、本机终端与文件管理，一个窗口完成「连接 · 运维 · 传文件」。

[Gitee](https://gitee.com/zhao_yunmeng/ac-shell) · [GitHub](https://github.com/1050298332/AcShell) · [MIT License](LICENSE)

![AcShell 主界面](docs/screenshots/main.jpg)

## 功能亮点

- **多协议工作台**：SSH / SFTP、RDP、VNC 与本机终端，支持连接分组、标记色、搜索，以及跳板机、端口转发、X11 等高级选项。
- **终端与命令速查**：多窗口标签、终端查找与时间戳；输入命令时显示中文说明，常用命令速查内置 Linux / macOS、Windows CMD、PowerShell 三套命令，并动态读取当前 Shell 的可用命令；支持收藏命令与自定义快捷片段，内置 `nohup java -jar`、`tail -f`、端口监听排查等常用示例，`{host}` / `{user}` / `{port}` 等变量按当前会话解析后一键插入终端（不自动执行）；高风险命令发送前弹出二次确认，确认后才执行；默认对 `rm`、`sh`、`bash` 等命令二次确认，命令清单可在「设置 → 安全确认」中自定义或关闭，确认框会明确提示该检查由工具提供、不能替代自己的风险判断；终端行时间戳记录命令实际执行时间。
- **文件管理**：SFTP 与本机文件面板支持左右停靠，连接列表与文件管理均可独立固定在左侧或右侧，或设为自动隐藏（拖动标题栏手柄到左 / 右放置区，或在设置中切换；固定显示时边缘窄轨开关仍然常驻，点击可收起为边缘标签；自动隐藏时点击边缘标签展开、再次点击收起，展开后面板参与布局占位、终端区域自动让位不被遮挡，点击终端或切换焦点不会自动收起（按 Esc 也可收起）；同一侧的两个管理器会合并为一列窄轨，展开一个时另一个自动收起；拖入或展开同侧另一管理器时不会同时展开两个侧边栏）；支持右键菜单、上传队列与进度、断点续传、压缩 / 解压、SHA-256 校验和文本编辑；传输列表为每个文件标记上传 / 下载方向并显示开始、完成时间；删除文件或目录前展示类型、路径和风险原因，敏感路径需额外勾选确认；非空目录解压可选择新建文件夹；上传重名确认仅在文件管理区域内显示，上传与粘贴遇到重名可选择跳过、覆盖或保留两者（自动编号）；修改权限 / 所有者前提示递归、全局可写、setuid 等风险。
- **多窗口与分屏**：标签栏支持拖拽排序、单行滚动与多行换行，同名窗口自动编号；支持左右 / 上下嵌套分屏，最多同时展示 4 个连接窗口（点击分屏按钮，或将标签拖到终端区域的上 / 下 / 左 / 右边缘；拖动分屏标题栏可移动窗口位置，拖动横竖分隔线可自由调整宽高，双击分隔线恢复均分）；窗口下拉列表支持搜索，`Ctrl+Tab` 循环切换，`Alt+1–9`（macOS 为 `⌘1–9`）直达指定窗口。
- **JAR 工作区**：内置精简 JRE 与 Vineflower，无需本机安装 Java；支持从侧边栏 / 空状态选择本机 JAR，也可在本机文件面板右键 `.jar` 直接打开反编译；支持浏览标准 JAR 与 Spring Boot `BOOT-INF/classes`，点击 `.class` 按需反编译并缓存源码，支持复制与导出当前源码；`yml` / `yaml` 配置可直接编辑保存，`properties` / `xml` / `json` 等文本只读预览；覆盖保存前默认在原 JAR 同目录生成带当日日期的备份（多次保存追加序号），备份开关与命名模板可在设置中自定义，并在配置导入导出中同步；嵌套 `BOOT-INF/lib/*.jar` 暂不支持浏览或反编译。
- **设置与安全**：设置中心统一管理界面、终端、安全确认、JAR 备份与快捷键；鼠标所在区域可按 `Ctrl + = / - / 0`（macOS 为 `⌘`）独立缩放文字；凭据使用 AES-256-GCM 加密保存，并支持主机指纹校验；支持导入 / 导出全部配置（连接、主题、偏好、快捷片段、JAR 备份与安全确认设置，不含密码与密钥）。


## 下载

安装包与 SHA-256 校验文件在 Releases 页面单独提供，不提交到仓库。当前版本 `0.2.0`，提供 macOS（Apple Silicon）`dmg` 与 Windows `x64` 安装包。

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
