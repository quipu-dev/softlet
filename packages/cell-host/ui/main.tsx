// Tokens first, then the page (which pulls the shell's stylesheet), then the
// stage: the shell consumes the palette and the stage owns the page frame.
import "./tokens.css";
import { App } from "./App.js";
import "./stage.css";
import { applyTheme, readTheme } from "./theme.js";
import { mountPage } from "./hot.js";

// The document theme is applied before the first paint, so the page never
// flashes the wrong palette while React mounts.
applyTheme(readTheme());

// The first entry chunk creates the React root; a later one imported by an
// in-place update swaps its App into the same root (see hot.ts).
mountPage(App, document.getElementById("root"));
