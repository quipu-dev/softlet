import { describe, expect, it } from "vitest";
import {
  BALL_SIZE,
  clampDock,
  defaultDock,
  dockStyle,
  metricsFor,
  snapDock,
  type DockState
} from "./geometry.js";

const desktop = { width: 1200, height: 800 };
const mobile = { width: 400, height: 800 };

describe("floating ball geometry", () => {
  it("defaults to the right edge on desktop and the bottom-right on mobile", () => {
    const wide = defaultDock(desktop);
    expect(wide.edge).toBe("right");
    expect(wide.x).toBe(desktop.width - BALL_SIZE - 24);

    const narrow = defaultDock(mobile);
    expect(narrow.edge).toBe("right");
    expect(narrow.x).toBe(mobile.width - BALL_SIZE - 12);
    expect(narrow.y).toBe(mobile.height - BALL_SIZE - 12);
  });

  it("clamps a remembered position back into the viewport", () => {
    const state: DockState = { edge: "right", x: -100, y: 900 };
    expect(clampDock(state, desktop)).toMatchObject({ x: 24, y: 800 - BALL_SIZE - 24 });
  });

  it("snaps to the nearest edge and keeps the margin", () => {
    expect(snapDock({ x: 10, y: 200 }, desktop)).toMatchObject({ edge: "left", x: 24 });
    expect(snapDock({ x: 600, y: 10 }, desktop)).toMatchObject({ edge: "top", y: 24 });
    expect(snapDock({ x: 1190, y: 400 }, desktop)).toMatchObject({
      edge: "right",
      x: 1200 - BALL_SIZE - 24
    });
    expect(snapDock({ x: 600, y: 790 }, desktop)).toMatchObject({
      edge: "bottom",
      y: 800 - BALL_SIZE - 24
    });
  });

  it("keeps the panel inside the viewport with a gap from the ball", () => {
    const state: DockState = { edge: "right", x: 1128, y: 528 };
    const style = dockStyle(state, desktop) as Record<string, string>;
    const left = Number.parseFloat(style["--cell-panel-left"] ?? "");
    const top = Number.parseFloat(style["--cell-panel-top"] ?? "");
    const metrics = metricsFor(desktop);
    expect(left).toBeGreaterThanOrEqual(metrics.margin);
    expect(left + metrics.panelWidth).toBeLessThanOrEqual(desktop.width - metrics.margin);
    expect(top).toBeGreaterThanOrEqual(metrics.margin);
    expect(top + metrics.panelHeight).toBeLessThanOrEqual(desktop.height - metrics.margin);
    expect(left + metrics.panelWidth + metrics.panelGap).toBeLessThanOrEqual(state.x);
    // The panel's size is the geometry's, not the tab content's, so the
    // position above stays true.
    expect(style["--cell-panel-width"]).toBe(`${metrics.panelWidth}px`);
    expect(style["--cell-panel-height"]).toBe(`${metrics.panelHeight}px`);
  });

  it("recomputes the panel when the viewport shrinks", () => {
    const state: DockState = { edge: "right", x: 1128, y: 528 };
    const style = dockStyle(state, { width: 500, height: 700 }) as Record<string, string>;
    expect(Number.parseFloat(style["--cell-panel-left"] ?? "")).toBeGreaterThanOrEqual(12);
    expect(Number.parseFloat(style["--cell-panel-top"] ?? "")).toBeGreaterThanOrEqual(12);
  });
});
