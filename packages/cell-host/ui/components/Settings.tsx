import { useEffect, useState } from "react";
import type { Config } from "../api.js";

type Theme = "dark" | "light";

export function Settings(props: { config?: Config; onClose: () => void; onRestart: () => Promise<void> }) {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem("cell.theme") as Theme | null) ?? "dark");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("cell.theme", theme);
  }, [theme]);

  const config = props.config;
  return (
    <div className="settings">
      <header>
        <h1>设置</h1>
        <button onClick={props.onClose}>返回</button>
      </header>

      <section>
        <h2>细胞</h2>
        <dl>
          <dt>名字</dt>
          <dd>{config?.name ?? "…"}</dd>
          <dt>版本</dt>
          <dd>{config?.version ?? "…"}</dd>
          <dt>清单</dt>
          <dd>
            <code>{config?.manifest ?? "agent.json"}</code>
          </dd>
          <dt>记忆</dt>
          <dd>
            <code>{config?.dataDir ?? "data/"}</code>
          </dd>
        </dl>
      </section>

      <section>
        <h2>模型</h2>
        <dl>
          <dt>模型</dt>
          <dd>{config?.model ?? "—"}</dd>
          <dt>Base URL</dt>
          <dd>{config?.baseURL ?? "—"}</dd>
          <dt>密钥</dt>
          <dd>{config?.key === "configured" ? "已配置（在文件夹外）" : "缺失"}</dd>
        </dl>
        <p className="hint">模型来自 agent.json；密钥来自环境或 credentials.env，永远不进这个文件夹。</p>
      </section>

      <section>
        <h2>工具</h2>
        <p>{(config?.tools ?? []).join(" · ")}</p>
        <p className="hint">作用域是整个 cell 根目录，没有路径守卫——真正的边界是 OS 权限。</p>
      </section>

      <section>
        <h2>外观</h2>
        <div className="row">
          <button className={theme === "dark" ? "on" : ""} onClick={() => setTheme("dark")}>
            深色
          </button>
          <button className={theme === "light" ? "on" : ""} onClick={() => setTheme("light")}>
            浅色
          </button>
        </div>
      </section>

      <section>
        <h2>重启</h2>
        <p className="hint">改了 packages/ 里的源码之后，需要重启才会重建并生效。</p>
        <button onClick={() => void props.onRestart()}>退出并重建</button>
      </section>
    </div>
  );
}
