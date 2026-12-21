import { useState } from "react";
import type { CommandRiskResult } from "../lib/commandRisk";
import { Modal } from "./Modal";
import { IconAlertTriangle } from "./Icons";

/**
 * 高风险终端命令二次确认弹窗。
 * 明确说明该确认由工具提供，不能替代用户自己的风险判断。
 */
export function CommandRiskDialog({
  risk,
  onConfirm,
  onClose,
}: {
  risk: CommandRiskResult;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [ack, setAck] = useState(false);
  const levelLabel = risk.level === "high" ? "严重风险" : "较高风险";

  return (
    <Modal
      wide
      title="高风险命令二次确认"
      subtitle="命令尚未发送到终端，确认后才会执行"
      icon={
        <span className="risk-head-icon">
          <IconAlertTriangle size={17} />
        </span>
      }
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消执行（推荐）
          </button>
          <button
            type="button"
            className="btn danger"
            disabled={!ack}
            title={ack ? "确认执行这条高风险命令" : "请先勾选已阅读风险提示"}
            onClick={onConfirm}
          >
            仍然执行
          </button>
        </>
      }
    >
      <div className="risk-dialog">
        <div className="risk-disclaimer">
          <strong>此二次确认由 AcShell 工具提供，仅作输入拦截提醒。</strong>
          它不能识别所有危险命令，也不能替代你自己的风险判断。请不要过度依赖二次确认；有风险的命令要自己心里有数，执行前务必确认命令内容、影响范围和备份情况。
        </div>

        <div className="risk-command-head">
          <span className={`risk-level ${risk.level}`}>{levelLabel}</span>
          <span>即将发送的命令</span>
        </div>
        <pre className="risk-command">{risk.command}</pre>

        <div className="risk-findings">
          {risk.findings.map((f, idx) => (
            <div
              key={`${f.title}-${idx}`}
              className={`risk-finding ${f.level}`}
            >
              <div className="risk-finding-title">
                <span className={`risk-level ${f.level}`}>
                  {f.level === "high" ? "严重" : "较高"}
                </span>
                <strong>{f.title}</strong>
              </div>
              <div className="risk-finding-detail">{f.detail}</div>
            </div>
          ))}
        </div>

        <label className="risk-ack">
          <input
            type="checkbox"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
          />
          <span>
            我已阅读以上风险提示并自行确认过命令内容，理解该操作可能造成的影响。
          </span>
        </label>
      </div>
    </Modal>
  );
}
