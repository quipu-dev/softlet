import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./styles.css";

try {
  document.documentElement.dataset.theme = localStorage.getItem("cell.theme") === "light" ? "light" : "dark";
} catch {
  document.documentElement.dataset.theme = "dark";
}

const root = document.getElementById("root");
if (root === null) throw new Error("missing #root");
createRoot(root).render(<App />);
