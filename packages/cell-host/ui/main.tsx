import { createRoot } from "react-dom/client";
// Tokens first, then the page (which pulls the shell's stylesheet), then the
// stage: the shell consumes the palette and the stage owns the page frame.
import "./tokens.css";
import { App } from "./App.js";
import "./stage.css";
import { applyTheme, readTheme } from "./theme.js";

// The document theme is applied before the first paint, so the page never
// flashes the wrong palette while React mounts.
applyTheme(readTheme());

const root = document.getElementById("root");
if (root === null) throw new Error("missing #root");
createRoot(root).render(<App />);
