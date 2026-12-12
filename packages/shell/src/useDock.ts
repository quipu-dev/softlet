import { useCallback, useEffect, useRef, useState } from "react";
import {
  BALL_SIZE,
  clamp,
  clampDock,
  defaultDock,
  snapDock,
  type DockEdge,
  type DockState,
  type Viewport
} from "./geometry.js";

const STORAGE_KEY = "cell.ball.v1";
const DRAG_THRESHOLD = 4;

function viewport(): Viewport {
  return {
    width: typeof window === "undefined" ? 1200 : window.innerWidth,
    height: typeof window === "undefined" ? 800 : window.innerHeight
  };
}

function isEdge(value: unknown): value is DockEdge {
  return value === "top" || value === "bottom" || value === "left" || value === "right";
}

function load(): DockState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return defaultDock(viewport());
    const parsed = JSON.parse(raw) as Partial<DockState>;
    if (typeof parsed.x !== "number" || typeof parsed.y !== "number") return defaultDock(viewport());
    return clampDock({ edge: isEdge(parsed.edge) ? parsed.edge : "right", x: parsed.x, y: parsed.y }, viewport());
  } catch {
    return defaultDock(viewport());
  }
}

export type Dock = {
  state: DockState;
  dragging: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerMove: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerCancel: () => void;
  /** Keyboard activation only; pointer activation is handled on pointerup. */
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
};

export function useDock(onToggle: () => void): Dock {
  const [state, setState] = useState<DockState>(load);
  const [dragging, setDragging] = useState(false);
  const start = useRef({ x: 0, y: 0, dx: 0, dy: 0 });
  const moved = useRef(false);

  const save = useCallback((next: DockState): void => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Private mode: the position still works for this page.
    }
  }, []);

  useEffect(() => {
    const onResize = (): void => {
      setState((current) => clampDock(current, viewport()));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>): void => {
      if (event.button !== 0) return;
      start.current = {
        x: event.clientX,
        y: event.clientY,
        dx: event.clientX - state.x,
        dy: event.clientY - state.y
      };
      moved.current = false;
      setDragging(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Older browsers may not support pointer capture; dragging still works.
      }
    },
    [state.x, state.y]
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>): void => {
      if (!dragging) return;
      if (
        Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) >=
        DRAG_THRESHOLD
      ) {
        moved.current = true;
      }
      if (!moved.current) return;
      const bounds = viewport();
      setState((current) => ({
        ...current,
        x: clamp(event.clientX - start.current.dx, 0, bounds.width - BALL_SIZE),
        y: clamp(event.clientY - start.current.dy, 0, bounds.height - BALL_SIZE)
      }));
    },
    [dragging]
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>): void => {
      if (!dragging) return;
      setDragging(false);
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
      if (!moved.current) {
        onToggle();
        return;
      }
      setState((current) => {
        const next = snapDock({ x: event.clientX, y: event.clientY }, viewport());
        save(next);
        return next;
      });
    },
    [dragging, onToggle, save]
  );

  const onPointerCancel = useCallback((): void => {
    setDragging(false);
  }, []);

  const onClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>): void => {
      // Browsers synthesize a click with detail 0 for keyboard and assistive
      // technology activation. Pointer clicks were already handled on pointerup.
      if (event.detail === 0) onToggle();
    },
    [onToggle]
  );

  return {
    state,
    dragging,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onClick
  };
}
