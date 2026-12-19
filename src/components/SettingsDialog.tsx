import { useEffect, useState } from "react";
import { Modal } from "./Modal";
import { IconKey, IconMonitor, IconSettings, IconTerminal } from "./Icons";
import {
  getTermFontScale,
  getTermTimestamps,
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
  type UiFontRegion,
} from "../lib/prefs";

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const ZOOM_KEYS = IS_MAC ? "⌘ + = / - / 0" : "Ctrl + = / - / 0";

type SettingsSection = "appearance" | "terminal" | "shortcuts";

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

/** 设置：按界面 / 终端 / 快捷键分类管理本机偏好。 */
export function SettingsDialog({
  uiScales,
  onUiScaleChange,
  tabLayout,
  onTabLayoutChange,
  filePanelSide,
  onFilePanelSideChange,
  onClose,
}: {
  uiScales: Record<UiFontRegion, number>;
  onUiScaleChange: (region: UiFontRegion, scale: number) => void;
  tabLayout: "scroll" | "wrap";
  onTabLayoutChange: (layout: "scroll" | "wrap") => void;
  filePanelSide: "left" | "right";
  onFilePanelSideChange: (side: "left" | "right") => void;
  onClose: () => void;
}) {
  const [section, setSection] = useState<SettingsSection>("appearance");
  const [termScale, setTermScale] = useState(getTermFontScale);
  const [stampsOn, setStampsOn] = useState(getTermTimestamps);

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

  const resetUiScale = (region: UiFontRegion) => {
    const next = setUiFontScale(region, UI_SCALE_DEFAULT);
    onUiScaleChange(region, next);
  };

  const resetAll = () => {
    setTermScale(resetTermFontScale());
    setStampsOn(setTermTimestamps(true));
    resetUiScale("sidebar");
    resetUiScale("files");
    onTabLayoutChange("scroll");
    onFilePanelSideChange("left");
  };

  const isDefault =
    Math.abs(termScale - TERM_SCALE_DEFAULT) < 1e-6 &&
    stampsOn &&
    uiScales.sidebar === UI_SCALE_DEFAULT &&
    uiScales.files === UI_SCALE_DEFAULT &&
    tabLayout === "scroll" &&
    filePanelSide === "left";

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
      subtitle="按功能分类管理终端、界面与快捷键"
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
                  <div className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">文件管理停靠</div>
                      <div className="settings-row-hint">选择文件面板显示在左侧还是右侧</div>
                    </div>
                    <div className="segmented settings-segmented">
                      <button
                        type="button"
                        className={filePanelSide === "left" ? "on" : ""}
                        aria-pressed={filePanelSide === "left"}
                        onClick={() => onFilePanelSideChange("left")}
                      >
                        左侧
                      </button>
                      <button
                        type="button"
                        className={filePanelSide === "right" ? "on" : ""}
                        aria-pressed={filePanelSide === "right"}
                        onClick={() => onFilePanelSideChange("right")}
                      >
                        右侧
                      </button>
                    </div>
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
