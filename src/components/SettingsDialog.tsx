import { useEffect, useState, type CSSProperties } from "react";
import { Modal } from "./Modal";
import { api, errText } from "../lib/api";
import { writeClipboard } from "../lib/clipboard";
import { IconArchive, IconKey, IconMonitor, IconPalette, IconSettings, IconShield, IconTerminal } from "./Icons";
import type { X11Status } from "../types";
import {
  DEFAULT_THEME,
  getThemePalette,
  normalizeHexColor,
  resetThemePalette,
  setThemePalette,
  THEME_PRESETS,
  themePresetIdFor,
  type ThemeColorKey,
  type ThemePalette,
} from "../lib/theme";
import {
  DEFAULT_COMMAND_RISK_COMMANDS,
  getCommandRiskSettings,
  getJarBackupSettings,
  getTermFontScale,
  getTermTimestamps,
  isDefaultCommandRiskSettings,
  isDefaultJarBackupSettings,
  isDefaultManagerLayout,
  getTermMotdEnabled,
  setTermMotdEnabled,
  JAR_BACKUP_TEMPLATE_DEFAULT,
  renderJarBackupName,
  resetCommandRiskSettings,
  resetJarBackupSettings,
  setCommandRiskSettings,
  setJarBackupSettings,
  validateCommandRiskName,
  validateJarBackupTemplate,
  type CommandRiskSettings,
  type JarBackupSettings,
  resetTermFontScale,
  setTermFontScale,
  setTermTimestamps,
  TERM_FONT_EVENT,
  TERM_SCALE_DEFAULT,
  TERM_SCALE_MAX,
  TERM_SCALE_MIN,
  TERM_SCALE_STEP,
  TERM_STAMP_EVENT,
  UI_SCALE_DEFAULT,
  UI_SCALE_MAX,
  UI_SCALE_MIN,
  UI_SCALE_STEP,
  setUiFontScale,
  type ManagerId,
  type ManagerLayout,
  type ManagerPlacement,
  type UiFontRegion,
} from "../lib/prefs";

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const ZOOM_KEYS = IS_MAC ? "⌘ + = / - / 0" : "Ctrl + = / - / 0";

type SettingsSection =
  | "appearance"
  | "theme"
  | "terminal"
  | "x11"
  | "security"
  | "jar"
  | "shortcuts";

interface ThemeField {
  key: ThemeColorKey;
  label: string;
  hint: string;
}

const THEME_FIELD_GROUPS: {
  title: string;
  desc: string;
  fields: ThemeField[];
}[] = [
  {
    title: "全局文字颜色",
    desc: "主要文字、次要文字与语义状态色；每项都可用色盘或十六进制色值自定义",
    fields: [
      { key: "text", label: "主要文字", hint: "会话名称、标题与正文" },
      { key: "textDim", label: "次要文字", hint: "按钮、描述与列表内容" },
      { key: "muted", label: "弱化文字", hint: "标签、计数与占位提示" },
      { key: "textFaint", label: "辅助文字", hint: "表头、脚注与说明" },
      { key: "accent", label: "强调色", hint: "选中态、链接与主按钮" },
      { key: "info", label: "信息文字", hint: "目录、命令名与提示标签" },
      { key: "warn", label: "警告文字", hint: "提醒与待处理状态" },
      { key: "danger", label: "错误文字", hint: "错误信息与危险操作" },
    ],
  },
  {
    title: "模块背景颜色",
    desc: "分别控制各区域的底色；悬停、选中与浅层卡片会按主题自动派生",
    fields: [
      { key: "bg", label: "工作区与终端", hint: "终端底色与主工作区" },
      { key: "sidebarBg", label: "连接列表", hint: "左侧会话列表与折叠栏" },
      { key: "filesBg", label: "文件管理", hint: "SFTP 与本机文件面板" },
      { key: "tabbarBg", label: "标签栏", hint: "窗口标签栏底色" },
      { key: "statusBg", label: "状态栏", hint: "底部状态栏底色" },
      { key: "panelBg", label: "弹窗与浮层", hint: "弹窗、菜单与提示卡片" },
      { key: "controlBg", label: "控件与输入框", hint: "按钮、输入框与次级面板" },
      { key: "hoverBg", label: "悬停与选中", hint: "按钮、选项的悬停底色" },
    ],
  },
  {
    title: "模块边框颜色",
    desc: "调整分隔线与各模块边缘，边框悬停态会按主题自动提亮",
    fields: [
      { key: "line", label: "通用分隔线", hint: "列表、弹窗与状态栏分隔" },
      { key: "lineStrong", label: "控件边框", hint: "按钮、输入框与卡片边框" },
      { key: "sidebarLine", label: "连接列表边框", hint: "侧边栏右侧与底部分隔" },
      { key: "filesLine", label: "文件管理边框", hint: "文件面板边缘与表头分隔" },
      { key: "tabbarLine", label: "标签栏边框", hint: "标签栏底部与工具分隔" },
      { key: "panelLine", label: "弹窗与浮层边框", hint: "弹窗、菜单与提示卡片描边" },
    ],
  },
];

const THEME_PRESET_SWATCH_KEYS: ThemeColorKey[] = [
  "bg",
  "sidebarBg",
  "panelBg",
  "controlBg",
  "accent",
  "text",
];

function ThemeColorControl({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (hex: string) => void;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft((prev) => (prev.trim().toLowerCase() === value ? prev : value));
  }, [value]);

  const commitDraft = () => {
    const next = normalizeHexColor(draft);
    if (next) onChange(next);
    setDraft(next ?? value);
  };

  return (
    <div className="theme-color-item">
      <div className="theme-color-meta">
        <div className="theme-color-label">{label}</div>
        <div className="theme-color-hint">{hint}</div>
      </div>
      <div className="theme-color-actions">
        <input
          type="color"
          className="theme-color-picker"
          value={value}
          onChange={(e) => {
            const next = normalizeHexColor(e.target.value);
            if (next) onChange(next);
          }}
          aria-label={`${label}色盘`}
          title={`选择${label}颜色`}
        />
        <input
          type="text"
          className={`theme-color-hex${normalizeHexColor(draft) ? "" : " invalid"}`}
          value={draft}
          onChange={(e) => {
            const raw = e.target.value;
            setDraft(raw);
            const next = normalizeHexColor(raw);
            if (next) onChange(next);
          }}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              commitDraft();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.stopPropagation();
              setDraft(value);
              e.currentTarget.blur();
            }
          }}
          maxLength={7}
          spellCheck={false}
          aria-label={`${label}十六进制色值`}
        />
      </div>
    </div>
  );
}

const SHORTCUT_GROUPS: {
  title: string;
  items: { label: string; keys: string[] }[];
}[] = [
  {
    title: "窗口与连接",
    items: [
      { label: "新建连接", keys: [IS_MAC ? "⌘T" : "Ctrl+Shift+T"] },
      { label: "关闭当前窗口", keys: [IS_MAC ? "⌘W" : "Ctrl+Shift+W"] },
      { label: "打开 / 关闭窗口列表", keys: [IS_MAC ? "⌘⇧O" : "Ctrl+Shift+O"] },
      { label: "循环切换窗口", keys: ["Ctrl+Tab", "Ctrl+Shift+Tab"] },
      ...(IS_MAC
        ? [{ label: "向前 / 向后切换窗口", keys: ["⌘⇧[", "⌘⇧]"] }]
        : []),
      { label: "直达第 1–9 个窗口", keys: [IS_MAC ? "⌘1–9" : "Alt+1–9"] },
      { label: "展开 / 收起连接列表", keys: [IS_MAC ? "⌘B" : "Ctrl+Shift+B"] },
    ],
  },
  {
    title: "区域文字缩放",
    items: [
      { label: "放大鼠标所在区域文字", keys: [IS_MAC ? "⌘=" : "Ctrl+="] },
      { label: "缩小鼠标所在区域文字", keys: [IS_MAC ? "⌘-" : "Ctrl+-"] },
      { label: "重置鼠标所在区域文字", keys: [IS_MAC ? "⌘0" : "Ctrl+0"] },
    ],
  },
  {
    title: "终端",
    items: [
      { label: "复制选中文本", keys: [IS_MAC ? "⌘C" : "Ctrl+Shift+C"] },
      { label: "粘贴", keys: [IS_MAC ? "⌘V" : "Ctrl+Shift+V"] },
      { label: "查找", keys: [IS_MAC ? "⌘F" : "Ctrl+Shift+F"] },
      { label: "补全命令提示首项", keys: ["Tab"] },
      { label: "中断当前命令", keys: ["Ctrl+C"] },
    ],
  },
  {
    title: "编辑与弹窗",
    items: [
      { label: "保存编辑内容", keys: [IS_MAC ? "⌘S" : "Ctrl+S"] },
      { label: "关闭弹窗 / 取消", keys: ["Esc"] },
    ],
  },
];

/** 设置：按界面 / 主题 / 终端 / 快捷键分类管理本机偏好。 */
export function SettingsDialog({
  uiScales,
  onUiScaleChange,
  tabLayout,
  onTabLayoutChange,
  managerLayout,
  onManagerPlacementChange,
  onManagerLayoutReset,
  onClose,
}: {
  uiScales: Record<UiFontRegion, number>;
  onUiScaleChange: (region: UiFontRegion, scale: number) => void;
  tabLayout: "scroll" | "wrap";
  onTabLayoutChange: (layout: "scroll" | "wrap") => void;
  managerLayout: ManagerLayout;
  onManagerPlacementChange: (
    id: ManagerId,
    patch: Partial<ManagerPlacement>,
  ) => void;
  onManagerLayoutReset: () => void;
  onClose: () => void;
}) {
  const [section, setSection] = useState<SettingsSection>("appearance");
  const [termScale, setTermScale] = useState(getTermFontScale);
  const [stampsOn, setStampsOn] = useState(getTermTimestamps);
  const [motdOn, setMotdOn] = useState(getTermMotdEnabled);
  const [theme, setTheme] = useState<ThemePalette>(() => getThemePalette());
  const [jarBackup, setJarBackupState] = useState<JarBackupSettings>(() => getJarBackupSettings());
  const [jarTemplateDraft, setJarTemplateDraft] = useState(
    () => getJarBackupSettings().template,
  );
  const [riskSettings, setRiskSettings] = useState<CommandRiskSettings>(
    () => getCommandRiskSettings(),
  );
  const [riskInput, setRiskInput] = useState("");
  const [riskError, setRiskError] = useState<string | null>(null);
  const [x11Testing, setX11Testing] = useState(false);
  const [x11TestOk, setX11TestOk] = useState<boolean | null>(null);
  const [x11TestOutput, setX11TestOutput] = useState("");
  const [x11Copied, setX11Copied] = useState(false);
  const [x11Status, setX11Status] = useState<X11Status | null>(null);
  const [x11Installing, setX11Installing] = useState(false);
  const [x11InstallNotice, setX11InstallNotice] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const riskCommandsDefault =
    riskSettings.commands.length === DEFAULT_COMMAND_RISK_COMMANDS.length &&
    riskSettings.commands.every((c, i) => c === DEFAULT_COMMAND_RISK_COMMANDS[i]);
  const activeThemePreset = themePresetIdFor(theme);
  const jarTemplateError = validateJarBackupTemplate(jarTemplateDraft);
  const jarTemplateValid = !jarTemplateError;
  const jarPreviewName = jarTemplateValid
    ? renderJarBackupName(jarTemplateDraft, "app.jar")
    : "";
  const jarPreviewConflict =
    jarTemplateValid && !jarTemplateDraft.includes("{seq}")
      ? `${renderJarBackupName(jarTemplateDraft, "app.jar")}.1`
      : "";

  const changeJarBackupEnabled = (enabled: boolean) => {
    const next = setJarBackupSettings({ enabled });
    setJarBackupState(next);
  };

  const changeJarTemplate = (value: string) => {
    setJarTemplateDraft(value);
    if (!validateJarBackupTemplate(value)) {
      const next = setJarBackupSettings({ template: value });
      setJarBackupState(next);
    }
  };

  const resetJarTemplate = () => {
    setJarTemplateDraft(JAR_BACKUP_TEMPLATE_DEFAULT);
    const next = setJarBackupSettings({ template: JAR_BACKUP_TEMPLATE_DEFAULT });
    setJarBackupState(next);
  };

  const changeRiskEnabled = (enabled: boolean) => {
    setRiskSettings(setCommandRiskSettings({ enabled }));
  };

  const addRiskCommand = () => {
    const error = validateCommandRiskName(riskInput, riskSettings.commands);
    if (error) {
      setRiskError(error);
      return;
    }
    const next = setCommandRiskSettings({
      commands: [...riskSettings.commands, riskInput],
    });
    setRiskSettings(next);
    setRiskInput("");
    setRiskError(null);
  };

  const removeRiskCommand = (command: string) => {
    const next = setCommandRiskSettings({
      commands: riskSettings.commands.filter((c) => c !== command),
    });
    setRiskSettings(next);
    setRiskError(null);
  };

  const resetRiskCommands = () => {
    const next = resetCommandRiskSettings();
    setRiskSettings(next);
    setRiskInput("");
    setRiskError(null);
  };

  const runX11Test = async () => {
    if (x11Testing || x11Installing) return;
    setX11Testing(true);
    setX11TestOk(null);
    setX11TestOutput("");
    setX11Copied(false);
    try {
      const result = await api.x11Test();
      setX11TestOk(result.ok);
      setX11TestOutput(result.output);
      setX11Status(result.status);
    } catch (e) {
      setX11TestOk(false);
      setX11TestOutput(`测试调用失败：${errText(e)}`);
    } finally {
      setX11Testing(false);
    }
  };

  const installX11 = async () => {
    if (x11Installing || x11Testing) return;
    setX11Installing(true);
    setX11InstallNotice(null);
    try {
      const status = await api.x11InstallXquartz();
      setX11Status(status);
      setX11InstallNotice({
        ok: true,
        text: "官方 XQuartz 已安装完成，可点击「测试 X 服务启动」验证；若系统提示需要重新登录 macOS，请重新登录后再测试。",
      });
    } catch (e) {
      setX11InstallNotice({ ok: false, text: errText(e) });
    } finally {
      setX11Installing(false);
    }
  };

  const copyX11TestOutput = () => {
    if (!x11TestOutput) return;
    writeClipboard(x11TestOutput)
      .then(() => {
        setX11Copied(true);
        window.setTimeout(() => setX11Copied(false), 1800);
      })
      .catch(() => setX11Copied(false));
  };

  useEffect(() => {
    if (section !== "x11") return;
    let alive = true;
    api
      .x11Status()
      .then((status) => {
        if (alive) setX11Status(status);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [section]);

  useEffect(() => {
    const onFont = (ev: Event) => setTermScale((ev as CustomEvent<number>).detail);
    const onStamp = (ev: Event) => setStampsOn(Boolean((ev as CustomEvent<boolean>).detail));
    window.addEventListener(TERM_FONT_EVENT, onFont);
    window.addEventListener(TERM_STAMP_EVENT, onStamp);
    return () => {
      window.removeEventListener(TERM_FONT_EVENT, onFont);
      window.removeEventListener(TERM_STAMP_EVENT, onStamp);
    };
  }, []);

  const termPercent = Math.round(termScale * 100);

  const changeTermFont = (delta: number) => {
    setTermScale(setTermFontScale(getTermFontScale() + delta));
  };

  const changeUiScale = (region: UiFontRegion, delta: number) => {
    const next = setUiFontScale(region, uiScales[region] + delta);
    onUiScaleChange(region, next);
  };

  const applyTheme = (next: ThemePalette) => {
    setTheme(setThemePalette(next));
  };

  const changeThemeColor = (key: ThemeColorKey, hex: string) => {
    applyTheme({ ...theme, [key]: hex });
  };

  const resetUiScale = (region: UiFontRegion) => {
    const next = setUiFontScale(region, UI_SCALE_DEFAULT);
    onUiScaleChange(region, next);
  };

  const resetAll = () => {
    setTermScale(resetTermFontScale());
    setStampsOn(setTermTimestamps(true));
    setMotdOn(setTermMotdEnabled(true));
    setTheme(resetThemePalette());
    resetUiScale("sidebar");
    resetUiScale("files");
    onTabLayoutChange("scroll");
    onManagerLayoutReset();
    const nextJar = resetJarBackupSettings();
    setJarBackupState(nextJar);
    setJarTemplateDraft(nextJar.template);
    setRiskSettings(resetCommandRiskSettings());
    setRiskInput("");
    setRiskError(null);
  };

  const isDefault =
    Math.abs(termScale - TERM_SCALE_DEFAULT) < 1e-6 &&
    stampsOn &&
    motdOn &&
    activeThemePreset === "default" &&
    uiScales.sidebar === UI_SCALE_DEFAULT &&
    uiScales.files === UI_SCALE_DEFAULT &&
    tabLayout === "scroll" &&
    isDefaultManagerLayout(managerLayout) &&
    isDefaultJarBackupSettings(jarBackup) &&
    jarTemplateDraft === jarBackup.template &&
    isDefaultCommandRiskSettings(riskSettings);

  const renderManagerRow = (id: ManagerId, label: string, hint: string) => {
    const placement = managerLayout[id];
    return (
      <div className="settings-row manager-setting-row" key={id}>
        <div className="settings-row-text">
          <div className="settings-row-label">{label}</div>
          <div className="settings-row-hint">{hint}</div>
        </div>
        <div className="manager-setting-controls">
          <div
            className="segmented settings-segmented manager-side-seg"
            role="group"
            aria-label={`${label}停靠位置`}
          >
            <button
              type="button"
              className={placement.side === "left" ? "on" : ""}
              aria-pressed={placement.side === "left"}
              onClick={() => onManagerPlacementChange(id, { side: "left" })}
            >
              左侧
            </button>
            <button
              type="button"
              className={placement.side === "right" ? "on" : ""}
              aria-pressed={placement.side === "right"}
              onClick={() => onManagerPlacementChange(id, { side: "right" })}
            >
              右侧
            </button>
          </div>
          <div
            className="segmented settings-segmented manager-mode-seg"
            role="group"
            aria-label={`${label}显示方式`}
          >
            <button
              type="button"
              className={placement.mode === "pinned" ? "on" : ""}
              aria-pressed={placement.mode === "pinned"}
              onClick={() => onManagerPlacementChange(id, { mode: "pinned" })}
            >
              固定显示
            </button>
            <button
              type="button"
              className={placement.mode === "auto" ? "on" : ""}
              aria-pressed={placement.mode === "auto"}
              onClick={() => onManagerPlacementChange(id, { mode: "auto" })}
            >
              自动隐藏
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderScaleRow = (
    label: string,
    hint: string,
    region: UiFontRegion,
  ) => {
    const scale = uiScales[region];
    return (
      <div className="settings-row" key={region}>
        <div className="settings-row-text">
          <div className="settings-row-label">{label}</div>
          <div className="settings-row-hint">{hint}</div>
        </div>
        <div className="settings-stepper">
          <button
            className="btn sm settings-step"
            onClick={() => changeUiScale(region, -UI_SCALE_STEP)}
            disabled={scale <= UI_SCALE_MIN + 1e-6}
            title={`缩小${label}字号`}
            aria-label={`缩小${label}字号`}
          >
            −
          </button>
          <span className="settings-value">{Math.round(scale * 100)}%</span>
          <button
            className="btn sm settings-step"
            onClick={() => changeUiScale(region, UI_SCALE_STEP)}
            disabled={scale >= UI_SCALE_MAX - 1e-6}
            title={`放大${label}字号`}
            aria-label={`放大${label}字号`}
          >
            +
          </button>
          <button
            className="btn sm settings-row-reset"
            onClick={() => resetUiScale(region)}
            disabled={scale === UI_SCALE_DEFAULT}
            title={`重置${label}字号`}
          >
            重置
          </button>
        </div>
      </div>
    );
  };

  return (
    <Modal
      title="设置"
      subtitle="按功能分类管理终端、安全确认、界面、主题与快捷键"
      icon={<IconSettings size={16} />}
      wide
      className="settings-modal"
      onClose={onClose}
      footer={
        <>
          <button className="btn settings-reset-all" onClick={resetAll} disabled={isDefault}>
            恢复默认
          </button>
          <button className="btn primary" onClick={onClose}>
            完成
          </button>
        </>
      }
    >
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          <button
            type="button"
            className={section === "appearance" ? "on" : ""}
            onClick={() => setSection("appearance")}
          >
            <IconMonitor size={14} />
            <span>界面</span>
          </button>
          <button
            type="button"
            className={section === "theme" ? "on" : ""}
            onClick={() => setSection("theme")}
          >
            <IconPalette size={14} />
            <span>主题</span>
          </button>
          <button
            type="button"
            className={section === "terminal" ? "on" : ""}
            onClick={() => setSection("terminal")}
          >
            <IconTerminal size={14} />
            <span>终端</span>
          </button>
          <button
            type="button"
            className={section === "x11" ? "on" : ""}
            onClick={() => setSection("x11")}
          >
            <IconMonitor size={14} />
            <span>X 服务</span>
          </button>
          <button
            type="button"
            className={section === "security" ? "on" : ""}
            onClick={() => setSection("security")}
          >
            <IconShield size={14} />
            <span>安全确认</span>
          </button>
          <button
            type="button"
            className={section === "jar" ? "on" : ""}
            onClick={() => setSection("jar")}
          >
            <IconArchive size={14} />
            <span>JAR 备份</span>
          </button>
          <button
            type="button"
            className={section === "shortcuts" ? "on" : ""}
            onClick={() => setSection("shortcuts")}
          >
            <IconKey size={14} />
            <span>快捷键</span>
          </button>
        </nav>

        <div className="settings-content">
          {section === "appearance" && (
            <>
              <div className="settings-section">
                <div className="settings-section-title">界面字号</div>
                <div className="settings-section-desc">
                  缩放互不影响；鼠标移到对应区域后按 {ZOOM_KEYS} 可只调整该区域。
                </div>
                <div className="settings-card">
                  {renderScaleRow("连接列表", "仅调整左侧连接列表文字大小", "sidebar")}
                  {renderScaleRow("文件管理", "仅调整 SFTP / 本机文件面板文字大小", "files")}
                </div>
              </div>

              <div className="settings-section">
                <div className="settings-section-title">布局</div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">窗口标签栏</div>
                      <div className="settings-row-hint">标签较多时单行滚动或自动换行</div>
                    </div>
                    <div className="segmented settings-segmented">
                      <button
                        type="button"
                        className={tabLayout === "scroll" ? "on" : ""}
                        aria-pressed={tabLayout === "scroll"}
                        onClick={() => onTabLayoutChange("scroll")}
                      >
                        单行滚动
                      </button>
                      <button
                        type="button"
                        className={tabLayout === "wrap" ? "on" : ""}
                        aria-pressed={tabLayout === "wrap"}
                        onClick={() => onTabLayoutChange("wrap")}
                      >
                        多行换行
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="settings-section">
                <div className="settings-section-title">管理器停靠</div>
                <div className="settings-section-desc">
                  连接列表与文件管理可独立固定在左侧或右侧，或设为自动隐藏；自动隐藏后点击边缘标签展开，再次点击收起。
                </div>
                <div className="settings-card">
                  {renderManagerRow("sessions", "连接列表", "会话列表、分组与导入导出")}
                  {renderManagerRow("files", "文件管理", "SFTP 与本机文件面板")}
                </div>
              </div>
            </>
          )}

          {section === "theme" && (
            <>
              <div className="settings-section">
                <div className="theme-section-head">
                  <div>
                    <div className="settings-section-title">预设主题</div>
                    <div className="settings-section-desc">
                      选择一个示例快速应用，之后仍可逐项微调
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn sm theme-reset-btn"
                    onClick={() => applyTheme(DEFAULT_THEME)}
                    disabled={activeThemePreset === "default"}
                  >
                    恢复默认配色
                  </button>
                </div>
                <div className="theme-presets">
                  {THEME_PRESETS.map((preset) => {
                    const selected = activeThemePreset === preset.id;
                    return (
                      <button
                        type="button"
                        key={preset.id}
                        className={`theme-preset${selected ? " on" : ""}`}
                        style={{ "--preset-accent": preset.colors.accent } as CSSProperties}
                        aria-pressed={selected}
                        onClick={() => applyTheme(preset.colors)}
                      >
                        <span className="theme-preset-top">
                          <span className="theme-preset-dots" aria-hidden="true">
                            {THEME_PRESET_SWATCH_KEYS.map((key) => (
                              <i key={key} style={{ background: preset.colors[key] }} />
                            ))}
                          </span>
                          {preset.id === "default" && (
                            <span className="theme-preset-badge">默认</span>
                          )}
                        </span>
                        <span className="theme-preset-name">{preset.name}</span>
                        <span className="theme-preset-desc">{preset.description}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {THEME_FIELD_GROUPS.map((group) => (
                <div className="settings-section" key={group.title}>
                  <div className="settings-section-title">{group.title}</div>
                  <div className="settings-section-desc">{group.desc}</div>
                  <div className="theme-color-grid">
                    {group.fields.map((field) => (
                      <ThemeColorControl
                        key={field.key}
                        label={field.label}
                        hint={field.hint}
                        value={theme[field.key]}
                        onChange={(hex) => changeThemeColor(field.key, hex)}
                      />
                    ))}
                  </div>
                </div>
              ))}

              <div className="settings-section">
                <div className="settings-section-title">效果预览</div>
                <div className="theme-preview" aria-label="主题效果预览">
                  <div className="theme-preview-modules" aria-hidden="true">
                    <span className="theme-preview-module preview-sidebar">
                      连接列表
                    </span>
                    <span className="theme-preview-module preview-files">
                      文件管理
                    </span>
                    <span className="theme-preview-module preview-terminal">
                      终端
                    </span>
                    <span className="theme-preview-module preview-panel">
                      弹窗卡片
                    </span>
                  </div>
                  <div className="theme-preview-line">
                    <span className="theme-preview-primary">主要文字</span>
                    <span className="theme-preview-accent">强调色</span>
                    <span className="theme-preview-info">信息文字</span>
                    <span className="theme-preview-warn">警告文字</span>
                    <span className="theme-preview-danger">错误文字</span>
                  </div>
                  <div className="theme-preview-line theme-preview-secondary">
                    <span>次要文字</span>
                    <span>弱化文字</span>
                    <span>辅助文字</span>
                  </div>
                  <div className="theme-preview-note">
                    示例：已连接 192.0.2.10 · 传输队列 2 项 · 设置会自动保存
                  </div>
                </div>
              </div>
            </>
          )}

          {section === "terminal" && (
            <div className="settings-section">
              <div className="settings-section-title">终端外观</div>
              <div className="settings-section-desc">
                调整后所有已打开的终端立即生效。
              </div>
              <div className="settings-card">
                <div className="settings-row">
                  <div className="settings-row-text">
                    <div className="settings-row-label">终端字号</div>
                    <div className="settings-row-hint">
                      默认 100%（13px）；鼠标移到终端后按 {ZOOM_KEYS} 也可调整
                    </div>
                  </div>
                  <div className="settings-stepper">
                    <button
                      className="btn sm settings-step"
                      onClick={() => changeTermFont(-TERM_SCALE_STEP)}
                      disabled={termScale <= TERM_SCALE_MIN + 1e-6}
                      title="减小终端字号"
                      aria-label="减小终端字号"
                    >
                      −
                    </button>
                    <span className="settings-value">{termPercent}%</span>
                    <button
                      className="btn sm settings-step"
                      onClick={() => changeTermFont(TERM_SCALE_STEP)}
                      disabled={termScale >= TERM_SCALE_MAX - 1e-6}
                      title="增大终端字号"
                      aria-label="增大终端字号"
                    >
                      +
                    </button>
                    <button
                      className="btn sm settings-row-reset"
                      onClick={() => setTermScale(resetTermFontScale())}
                      disabled={Math.abs(termScale - TERM_SCALE_DEFAULT) < 1e-6}
                      title="恢复默认字号"
                    >
                      重置
                    </button>
                  </div>
                </div>
                <div className="settings-row">
                  <label className="remember-row settings-check">
                    <input
                      type="checkbox"
                      checked={stampsOn}
                      onChange={() => setStampsOn(setTermTimestamps(!stampsOn))}
                    />
                    <span>
                      每行输出左侧显示时间戳
                      <em>关闭后终端输出不再插入本机时间</em>
                    </span>
                  </label>
                </div>
              </div>
              <div className="settings-section-title" style={{ marginTop: 14 }}>
                启动 MOTD 与系统状态摘要
              </div>
              <div className="settings-section-desc">
                新建本机或 SSH 终端时，在提示符前播放动态 AcShell 艺术字（窄终端自动切换为紧凑字符画），并输出每日问候和系统状态摘要；已有终端不受影响，可在下方关闭。
              </div>
              <div className="settings-card">
                <div className="settings-row">
                  <label className="remember-row settings-check">
                    <input
                      type="checkbox"
                      checked={motdOn}
                      onChange={() => setMotdOn(setTermMotdEnabled(!motdOn))}
                    />
                    <span>
                      创建终端时显示 MOTD
                      <em>包含主机、系统、内核、运行时间、CPU、内存与磁盘摘要</em>
                    </span>
                  </label>
                </div>
              </div>
            </div>
          )}

          {section === "x11" && (
            <>
              <div className="settings-section">
                <div className="settings-section-title">X 服务启动测试</div>
                <div className="settings-section-desc">
                  X 服务可以独立启动，不必先连接服务器。Windows 使用随包内置 yserver；macOS
                  管理本机 XQuartz，随包附带官方签名/公证的安装包，可一键安装；Linux 使用系统 X11 /
                  XWayland。测试会启动 X 服务（若尚未运行）并执行一次 X11
                  握手与认证检查，失败时输出完整诊断和日志，可直接复制反馈。
                </div>
                {x11Status?.canInstall && (
                  <div className="settings-card">
                    <div className="settings-row">
                      <div className="settings-row-text">
                        <div className="settings-row-label">安装内置 XQuartz（macOS）</div>
                        <div className="settings-row-hint">
                          随包附带官方 XQuartz 2.8.7 安装包，无需手动下载；点击后由系统请求管理员授权并完成安装。
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn primary x11-test-btn"
                        onClick={() => void installX11()}
                        disabled={x11Installing || x11Testing}
                      >
                        {x11Installing ? "正在安装…" : "安装内置 XQuartz"}
                      </button>
                    </div>
                  </div>
                )}
                {x11InstallNotice && (
                  <div
                    className={`x11-install-msg ${x11InstallNotice.ok ? "ok" : "fail"}`}
                  >
                    {x11InstallNotice.text}
                  </div>
                )}
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">测试当前平台 X 服务</div>
                      <div className="settings-row-hint">
                        Windows 优先尝试硬件 Vulkan，失败后自动使用随包 lavapipe
                        软件渲染重试；macOS 使用本机 XQuartz；Linux 检测当前桌面会话的 DISPLAY /
                        XAUTHORITY。测试成功后服务保持运行，可供 X11 转发会话直接使用。
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn primary x11-test-btn"
                      onClick={() => void runX11Test()}
                      disabled={x11Testing || x11Installing}
                    >
                      {x11Testing ? "正在测试…" : "测试 X 服务启动"}
                    </button>
                  </div>
                </div>
              </div>

              {(x11TestOutput || x11Testing) && (
                <div className="settings-section">
                  <div className="x11-test-head">
                    <div
                      className={`x11-test-state ${
                        x11Testing ? "pending" : x11TestOk ? "ok" : "fail"
                      }`}
                    >
                      {x11Testing
                        ? "正在启动并测试 X 服务…"
                        : x11TestOk
                          ? "测试通过"
                          : "测试失败"}
                    </div>
                    {x11TestOutput && (
                      <button type="button" className="btn sm" onClick={copyX11TestOutput}>
                        {x11Copied ? "已复制" : "复制输出"}
                      </button>
                    )}
                  </div>
                  {x11TestOutput && <pre className="x11-test-output">{x11TestOutput}</pre>}
                </div>
              )}
            </>
          )}

          {section === "security" && (
            <>
              <div className="settings-section">
                <div className="settings-section-title">高风险命令二次确认</div>
                <div className="settings-section-desc">
                  在终端回车执行前识别高风险命令并弹出确认，确认后才会发送到终端；关闭后不再拦截。
                </div>
                <div className="settings-card">
                  <div className="settings-row">
                    <label className="remember-row settings-check">
                      <input
                        type="checkbox"
                        checked={riskSettings.enabled}
                        onChange={(e) => changeRiskEnabled(e.target.checked)}
                      />
                      <span>
                        启用高风险命令二次确认
                        <em>
                          内置规则已覆盖递归删除、根目录 / 敏感路径、磁盘格式化、关机重启、权限 / 所有者修改、进程终止、数据库破坏性语句、Git 强制操作等
                        </em>
                      </span>
                    </label>
                  </div>
                  <div className="settings-row risk-cmd-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">额外需要确认的命令</div>
                      <div className="settings-row-hint">
                        列表中的命令无论带什么参数，回车前都会弹出确认；只填写命令名，无需参数。
                      </div>
                    </div>
                    <div className="risk-cmd-editor">
                      <div className="risk-cmd-list">
                        {riskSettings.commands.map((cmd) => (
                          <span className="risk-cmd-chip" key={cmd}>
                            <code>{cmd}</code>
                            <button
                              type="button"
                              className="risk-cmd-remove"
                              onClick={() => removeRiskCommand(cmd)}
                              title={`移除 ${cmd}`}
                              aria-label={`移除 ${cmd}`}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                        {riskSettings.commands.length === 0 && (
                          <span className="risk-cmd-empty">列表为空，仅使用内置规则</span>
                        )}
                      </div>
                      <div className="risk-cmd-add">
                        <input
                          type="text"
                          className={`jar-template-input${riskError ? " invalid" : ""}`}
                          value={riskInput}
                          spellCheck={false}
                          placeholder="输入命令名，如 rm、sh、bash"
                          aria-invalid={!!riskError}
                          aria-label="添加需要确认的命令"
                          onChange={(e) => {
                            setRiskInput(e.target.value);
                            if (riskError) setRiskError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              addRiskCommand();
                            }
                          }}
                        />
                        <button type="button" className="btn sm" onClick={addRiskCommand}>
                          添加
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={resetRiskCommands}
                          disabled={riskCommandsDefault}
                        >
                          恢复默认列表
                        </button>
                      </div>
                      {riskError && <div className="jar-template-error">{riskError}</div>}
                    </div>
                  </div>
                </div>
              </div>
              <div className="settings-section">
                <div className="settings-section-title">默认列表与说明</div>
                <div className="settings-card jar-backup-notes">
                  <div className="jar-backup-note-row">
                    默认额外确认：<code>rm</code>、<code>shred</code>、<code>dd</code>、<code>mkfs</code>、<code>shutdown</code>、<code>reboot</code>、<code>poweroff</code>、<code>halt</code>、<code>sh</code>、<code>bash</code>。
                  </div>
                  <div className="jar-backup-note-row">
                    移除某个命令后，若命令仍命中内置危险规则（如 <code>rm -rf</code>、<code>dd of=/dev/...</code>、<code>shutdown</code>），仍会弹出确认。
                  </div>
                </div>
              </div>
            </>
          )}

          {section === "jar" && (
            <>
              <div className="settings-section">
                <div className="settings-section-title">保存前自动备份</div>
                <div className="settings-section-desc">
                  在 JAR 工作区保存 yml / yaml 配置时，覆盖原 JAR 前会在同目录生成备份，避免误改无法恢复。
                </div>
                <div className="settings-card">
                  <div className="settings-row">
                    <label className="remember-row settings-check">
                      <input
                        type="checkbox"
                        checked={jarBackup.enabled}
                        onChange={(e) => changeJarBackupEnabled(e.target.checked)}
                      />
                      <span>
                        覆盖保存前生成备份
                        <em>默认开启；关闭后将直接覆盖原 JAR，不生成备份文件</em>
                      </span>
                    </label>
                  </div>
                  <div className="settings-row jar-backup-template-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">备份命名模板</div>
                      <div className="settings-row-hint">
                        可用变量：<code>{"{name}"}</code> 原文件名、<code>{"{date}"}</code>{" "}
                        年月日（YYYYMMDD）、<code>{"{time}"}</code> 时分秒、
                        <code>{"{datetime}"}</code> 日期时间、<code>{"{seq}"}</code>{" "}
                        序号（从 1 开始）。模板未包含 <code>{"{seq}"}</code>{" "}
                        时，重名会自动追加 <code>.1</code>、<code>.2</code>…
                      </div>
                    </div>
                    <div className="jar-template-editor">
                      <input
                        type="text"
                        className={`jar-template-input${jarTemplateError ? " invalid" : ""}`}
                        value={jarTemplateDraft}
                        spellCheck={false}
                        aria-invalid={!!jarTemplateError}
                        aria-label="备份命名模板"
                        onChange={(e) => changeJarTemplate(e.target.value)}
                        onBlur={() => {
                          if (!jarTemplateError) setJarTemplateDraft(jarTemplateDraft.trim());
                        }}
                      />
                      <button
                        type="button"
                        className="btn sm"
                        onClick={resetJarTemplate}
                        disabled={jarTemplateDraft === JAR_BACKUP_TEMPLATE_DEFAULT}
                      >
                        恢复默认
                      </button>
                    </div>
                    {jarTemplateError ? (
                      <div className="jar-template-error">{jarTemplateError}</div>
                    ) : (
                      <div className="jar-template-preview">
                        预览：<code>{jarPreviewName}</code>
                        {jarPreviewConflict && (
                          <>
                            {" "}
                            · 重名时：<code>{jarPreviewConflict}</code>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="settings-section">
                <div className="settings-section-title">默认规则</div>
                <div className="settings-card jar-backup-notes">
                  <div className="jar-backup-note-row">
                    默认模板为 <code>{"{name}.bak.{date}"}</code>，例如首次备份{" "}
                    <code>app.jar.bak.20261221</code>，同日再次保存依次为{" "}
                    <code>app.jar.bak.20261221.1</code>、<code>.2</code>…
                  </div>
                  <div className="jar-backup-note-row">
                    备份保存在原 JAR 同目录，不会覆盖已有文件；修改已签名 JAR 后签名将失效。
                  </div>
                </div>
              </div>
            </>
          )}

          {section === "shortcuts" && (
            <>
              <div className="settings-section-desc settings-shortcuts-note">
                以下为当前平台的快捷键；文字缩放作用于鼠标所在区域。
              </div>
              {SHORTCUT_GROUPS.map((group) => (
                <div className="settings-section" key={group.title}>
                  <div className="settings-section-title">{group.title}</div>
                  <div className="settings-card">
                    {group.items.map((item) => (
                      <div className="settings-shortcut-row" key={item.label}>
                        <span className="settings-shortcut-label">{item.label}</span>
                        <span className="settings-keys">
                          {item.keys.map((key) => (
                            <kbd className="settings-key" key={key}>
                              {key}
                            </kbd>
                          ))}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
