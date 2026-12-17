import { useEffect, useState } from "react";
import { api, errText } from "../lib/api";
import { Modal } from "./Modal";
import { IconTrash } from "./Icons";

export function KnownHostsDialog({
  onClose,
  onToast,
}: {
  onClose: () => void;
  onToast: (text: string, tone?: "info" | "ok" | "error") => void;
}) {
  const [rows, setRows] = useState<[string, string][]>([]);
  const [loading, setLoading] = useState(true);

  const reload = () => {
    setLoading(true);
    api
      .knownHosts()
      .then(setRows)
      .catch((e) => onToast(errText(e), "error"))
      .finally(() => setLoading(false));
  };

  useEffect(reload, []);

  return (
    <Modal
      title="已知主机"
      wide
      onClose={onClose}
      footer={
        <button className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      <div className="hint" style={{ marginBottom: 8 }}>
        首次连接时自动记录服务器指纹（TOFU）。如果服务器指纹变化，连接会被拒绝，需要在这里删除记录后重新确认。
      </div>
      {loading && <div className="hint">加载中…</div>}
      {!loading && rows.length === 0 && (
        <div className="hint" style={{ padding: "16px 0", textAlign: "center" }}>
          还没有记录任何主机
        </div>
      )}
      {rows.map(([host, fp]) => (
        <div className="kh-row" key={host}>
          <div className="kh-host" title={host}>
            {host}
          </div>
          <div className="kh-fp" title={fp}>
            {fp}
          </div>
          <button
            className="icon-btn danger"
            title="删除记录"
            onClick={async () => {
              try {
                await api.forgetHost(host);
                reload();
                onToast(`已删除 ${host} 的主机记录`, "ok");
              } catch (e) {
                onToast(errText(e), "error");
              }
            }}
          >
            <IconTrash size={13} />
          </button>
        </div>
      ))}
    </Modal>
  );
}
