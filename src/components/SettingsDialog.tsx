import { useEffect, useState, type CSSProperties } from "react";
import { Modal } from "./Modal";
import { IconKey, IconMonitor, IconPalette, IconSettings, IconTerminal } from "./Icons";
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
  getTermFontScale,
  getTermTimestamps,
  isDefaultManagerLayout,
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

type SettingsSection = "appearance" | "theme" | "terminal" | "shortcuts";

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
  const [theme, setTheme] = useState<ThemePalette>(() => getThemePalette());
  const activeThemePreset = themePresetIdFor(theme);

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
    setTheme(resetThemePalette());
    resetUiScale("sidebar");
    resetUiScale("files");
    onTabLayoutChange("scroll");
    onManagerLayoutReset();
  };

  const isDefault =
    Math.abs(termScale - TERM_SCALE_DEFAULT) < 1e-6 &&
    stampsOn &&
    activeThemePreset === "default" &&
    uiScales.sidebar === UI_SCALE_DEFAULT &&
    uiScales.files === UI_SCALE_DEFAULT &&
    tabLayout === "scroll" &&
    isDefaultManagerLayout(managerLayout);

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
      subtitle="按功能分类管理终端、界面、主题与快捷键"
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
                  连接列表与文件管理可独立固定在左侧或右侧，或设为自动隐藏；自动隐藏后鼠标移入或点击边缘标签即可展开。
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
            </div>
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
