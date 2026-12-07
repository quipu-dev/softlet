import type { CSSProperties, ReactNode } from "react";

export type OverlayPage = "chat" | "quick";

export function Overlay({
  page,
  onPage,
  onClose,
  style,
  children
}: {
  page: OverlayPage;
  onPage: (page: OverlayPage) => void;
  onClose: () => void;
  style: CSSProperties;
  children: ReactNode;
}) {
  return (
    <aside className="panel" style={style} role="dialog" aria-label="对话与快捷入口">
      <div className="panel-head">
        <button className="tab" data-active={page === "chat"} onClick={() => onPage("chat")}>
          对话
        </button>
        <button className="tab" data-active={page === "quick"} onClick={() => onPage("quick")}>
          快捷
        </button>
        <span className="grow" />
        <button className="ghost icon" onClick={onClose} aria-label="关闭">
          ×
        </button>
      </div>
      {children}
    </aside>
  );
}
