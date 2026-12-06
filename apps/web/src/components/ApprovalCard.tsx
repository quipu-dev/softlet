import { useState } from "react";

export type PendingApproval = {
  runId: string;
  approvalId: string;
  toolName?: string;
  risk?: "read" | "write" | "destructive";
  arguments?: unknown;
  reason?: string;
};

const LABELS: Record<string, string> = {
  apply_page_patch: "修改页面",
  ensure_columns: "调整数据表",
  update_row: "修改一条数据",
  delete_row: "删除一条数据"
};

export function ApprovalCard({
  pending,
  busy,
  onDecide
}: {
  pending: PendingApproval;
  busy: boolean;
  onDecide: (decision: "approved" | "rejected") => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const destructive = pending.risk === "destructive";
  const label = LABELS[pending.toolName ?? ""] ?? pending.toolName ?? "工具调用";

  return (
    <div className={`approval${destructive ? " destructive" : ""}`}>
      <strong>待确认：{label}</strong>
      <pre>{describe(pending.arguments)}</pre>
      {destructive ? (
        <label>
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          我确认这是一次删除
        </label>
      ) : null}
      <div className="row">
        <button className="primary" disabled={busy || (destructive && !confirmed)} onClick={() => onDecide("approved")}>
          允许
        </button>
        <button className="ghost" disabled={busy} onClick={() => onDecide("rejected")}>
          拒绝
        </button>
      </div>
    </div>
  );
}

function describe(args: unknown): string {
  if (args === null || typeof args !== "object") return "（没有参数）";
  const record = args as Record<string, unknown>;

  if (Array.isArray(record.blocks)) {
    const kinds = record.blocks.map((block) =>
      typeof block === "object" && block !== null && "type" in block
        ? String((block as { type: unknown }).type)
        : "?"
    );
    return `页面将替换为 ${record.blocks.length} 个区块：${kinds.join("、")}`;
  }

  if (typeof record.rowId === "number" && record.values !== undefined) {
    return `第 ${record.rowId} 行改为：${JSON.stringify(record.values)}`;
  }

  if (typeof record.rowId === "number") {
    return `将删除第 ${record.rowId} 行（软删除，可恢复）`;
  }

  return JSON.stringify(args, null, 2);
}
