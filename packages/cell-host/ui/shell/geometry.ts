import type { CSSProperties } from "react";

export type DockEdge = "top" | "bottom" | "left" | "right";

export type DockState = { edge: DockEdge; x: number; y: number };

export type Viewport = { width: number; height: number };

export type DockMetrics = {
  ballSize: number;
  margin: number;
  panelGap: number;
  panelWidth: number;
  panelHeight: number;
};

export const BALL_SIZE = 48;
export const DESKTOP_MARGIN = 24;
export const MOBILE_MARGIN = 12;
export const PANEL_GAP = 12;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function marginFor(width: number): number {
  return width < 720 ? MOBILE_MARGIN : DESKTOP_MARGIN;
}

export function metricsFor(viewport: Viewport): DockMetrics {
  return {
    ballSize: BALL_SIZE,
    margin: marginFor(viewport.width),
    panelGap: PANEL_GAP,
    panelWidth: Math.min(420, viewport.width - MOBILE_MARGIN * 2),
    panelHeight: Math.min(640, Math.max(240, viewport.height - 120))
  };
}

export function defaultDock(viewport: Viewport): DockState {
  const margin = marginFor(viewport.width);
  const y =
    viewport.width < 720
      ? viewport.height - BALL_SIZE - margin
      : Math.round(viewport.height * 0.66);
  return {
    edge: "right",
    x: viewport.width - BALL_SIZE - margin,
    y: clamp(y, margin, viewport.height - BALL_SIZE - margin)
  };
}

export function clampDock(state: DockState, viewport: Viewport): DockState {
  const margin = marginFor(viewport.width);
  return {
    ...state,
    x: clamp(state.x, margin, Math.max(margin, viewport.width - BALL_SIZE - margin)),
    y: clamp(state.y, margin, Math.max(margin, viewport.height - BALL_SIZE - margin))
  };
}

/** Snap the ball center to the nearest edge, keeping the configured margin. */
export function snapDock(pointer: { x: number; y: number }, viewport: Viewport): DockState {
  const margin = marginFor(viewport.width);
  const distances: [DockEdge, number][] = [
    ["top", pointer.y],
    ["bottom", viewport.height - pointer.y],
    ["left", pointer.x],
    ["right", viewport.width - pointer.x]
  ];
  distances.sort((left, right) => left[1] - right[1]);
  const edge = distances[0]?.[0] ?? "right";
  const maxX = Math.max(margin, viewport.width - BALL_SIZE - margin);
  const maxY = Math.max(margin, viewport.height - BALL_SIZE - margin);
  const x =
    edge === "left"
      ? margin
      : edge === "right"
        ? maxX
        : clamp(pointer.x - BALL_SIZE / 2, margin, maxX);
  const y =
    edge === "top"
      ? margin
      : edge === "bottom"
        ? maxY
        : clamp(pointer.y - BALL_SIZE / 2, margin, maxY);
  return { edge, x, y };
}

/**
 * Position the ball and panel through CSS custom properties. Keeping left/top
 * out of the inline style lets the mobile media query turn the panel into a
 * bottom sheet without `!important`.
 */
export function dockStyle(state: DockState, viewport: Viewport): CSSProperties {
  const metrics = metricsFor(viewport);
  const maxLeft = Math.max(metrics.margin, viewport.width - metrics.panelWidth - metrics.margin);
  const maxTop = Math.max(metrics.margin, viewport.height - metrics.panelHeight - metrics.margin);
  const sideTop = clamp(
    state.y + metrics.ballSize / 2 - metrics.panelHeight / 2,
    metrics.margin,
    maxTop
  );
  const topBottomLeft = clamp(
    state.x + metrics.ballSize / 2 - metrics.panelWidth / 2,
    metrics.margin,
    maxLeft
  );
  const panelLeft =
    state.edge === "right"
      ? clamp(state.x - metrics.panelWidth - metrics.panelGap, metrics.margin, maxLeft)
      : state.edge === "left"
        ? clamp(state.x + metrics.ballSize + metrics.panelGap, metrics.margin, maxLeft)
        : topBottomLeft;
  const panelTop =
    state.edge === "bottom"
      ? clamp(state.y - metrics.panelHeight - metrics.panelGap, metrics.margin, maxTop)
      : state.edge === "top"
        ? clamp(state.y + metrics.ballSize + metrics.panelGap, metrics.margin, maxTop)
        : sideTop;
  return {
    "--cell-ball-x": `${state.x}px`,
    "--cell-ball-y": `${state.y}px`,
    "--cell-panel-left": `${panelLeft}px`,
    "--cell-panel-top": `${panelTop}px`,
    // The panel is a fixed size, not content-sized: the position above is
    // computed from these numbers, so a short tab would otherwise drift away
    // from the ball it is docked to.
    "--cell-panel-width": `${metrics.panelWidth}px`,
    "--cell-panel-height": `${metrics.panelHeight}px`
  } as CSSProperties;
}
