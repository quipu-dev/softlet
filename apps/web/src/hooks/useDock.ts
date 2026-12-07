import { useCallback, useEffect, useRef, useState } from "react";

export type DockEdge = "top" | "bottom" | "left" | "right";
type DockState = { edge: DockEdge; x: number; y: number };

const STORAGE_KEY = "softlet.ball.v1";
const SIZE = 48;
const MARGIN = 24;
const DRAG_THRESHOLD = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function defaultState(): DockState {
  const width = typeof window === "undefined" ? 1200 : window.innerWidth;
  const height = typeof window === "undefined" ? 800 : window.innerHeight;
  // Narrow screens: sit low-right like a chat bubble; wide screens: around two
  // thirds down so it stays clear of the reading line.
  const y = width < 720 ? height - SIZE - MARGIN : Math.round(height * 0.66);
  const x = width - SIZE - (width < 720 ? 16 : MARGIN);
  return { edge: "right", x, y };
}

function load(): DockState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return defaultState();
    const parsed = JSON.parse(raw) as Partial<DockState>;
    if (typeof parsed.x !== "number" || typeof parsed.y !== "number") return defaultState();
    return { edge: parsed.edge ?? "right", x: parsed.x, y: parsed.y };
  } catch {
    return defaultState();
  }
}

export type Dock = {
  state: DockState;
  dragging: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerMove: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLButtonElement>) => void;
  /** Panel geometry for the current edge. */
  panelStyle: React.CSSProperties;
  reset: () => void;
};

export function useDock(onClick: () => void): Dock {
  const [state, setState] = useState<DockState>(load);
  const [dragging, setDragging] = useState(false);
  const startRef = useRef({ x: 0, y: 0, dx: 0, dy: 0 });

  useEffect(() => {
    const onResize = () => {
      setState((current) => ({
        ...current,
        x: clamp(current.x, MARGIN, window.innerWidth - SIZE - MARGIN),
        y: clamp(current.y, MARGIN, window.innerHeight - SIZE - MARGIN)
      }));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    startRef.current = { x: event.clientX, y: event.clientY, dx: event.clientX - state.x, dy: event.clientY - state.y };
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Older browsers may not support pointer capture; dragging still works.
    }
  }, [state.x, state.y]);

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragging) return;
    setState((current) => ({
      ...current,
      x: clamp(event.clientX - startRef.current.dx, 0, window.innerWidth - SIZE),
      y: clamp(event.clientY - startRef.current.dy, 0, window.innerHeight - SIZE)
    }));
  }, [dragging]);

  const onPointerUp = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    setDragging(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // ignore
    }

    const moved = Math.hypot(event.clientX - startRef.current.x, event.clientY - startRef.current.y);
    if (moved < DRAG_THRESHOLD) {
      onClick();
      return;
    }

    const width = window.innerWidth;
    const height = window.innerHeight;
    const centerX = event.clientX;
    const centerY = event.clientY;
    const distances: [DockEdge, number][] = [
      ["top", centerY],
      ["bottom", height - centerY],
      ["left", centerX],
      ["right", width - centerX]
    ];
    distances.sort((left, right) => left[1] - right[1]);
    const edge = distances[0]?.[0] ?? "right";

    const snapped: DockState =
      edge === "top"
        ? { edge, x: clamp(centerX - SIZE / 2, MARGIN, width - SIZE - MARGIN), y: MARGIN }
        : edge === "bottom"
          ? { edge, x: clamp(centerX - SIZE / 2, MARGIN, width - SIZE - MARGIN), y: height - SIZE - MARGIN }
          : edge === "left"
            ? { edge, x: MARGIN, y: clamp(centerY - SIZE / 2, MARGIN, height - SIZE - MARGIN) }
            : { edge, x: width - SIZE - MARGIN, y: clamp(centerY - SIZE / 2, MARGIN, height - SIZE - MARGIN) };

    setState(snapped);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(snapped));
    } catch {
      // Private mode: position just is not remembered.
    }
  }, [dragging, onClick]);

  const reset = useCallback(() => {
    const next = defaultState();
    setState(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }, []);

  const width = 384;
  const height = Math.min(640, Math.round((typeof window === "undefined" ? 800 : window.innerHeight) * 0.72));
  const viewportW = typeof window === "undefined" ? 1200 : window.innerWidth;
  const viewportH = typeof window === "undefined" ? 800 : window.innerHeight;
  const gap = 12;
  const centerX = state.x + SIZE / 2;
  const centerY = state.y + SIZE / 2;
  const sideTop = clamp(centerY - height / 2, 12, viewportH - height - 12);
  const topBottomLeft = clamp(centerX - width / 2, 12, viewportW - width - 12);

  const panelStyle: React.CSSProperties =
    state.edge === "right"
      ? { left: clamp(state.x - width - gap, 12, viewportW - width - 12), top: sideTop }
      : state.edge === "left"
        ? { left: clamp(state.x + SIZE + gap, 12, viewportW - width - 12), top: sideTop }
        : state.edge === "top"
          ? { left: topBottomLeft, top: state.y + SIZE + gap }
          : { left: topBottomLeft, top: clamp(state.y - height - gap, 12, viewportH - height - 12) };

  return { state, dragging, onPointerDown, onPointerMove, onPointerUp, panelStyle, reset };
}
