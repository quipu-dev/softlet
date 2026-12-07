import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";
import { Home } from "./routes/Home.js";
import { Settings } from "./routes/Settings.js";
import { Software } from "./routes/Software.js";
import { navigate, useRoute } from "./router.js";
import { useThemeMode } from "./theme.js";
import type { AppSettings, InstanceSummary } from "./types.js";

export function App() {
  const route = useRoute();
  const [instances, setInstances] = useState<InstanceSummary[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [booted, setBooted] = useState(false);
  useThemeMode();

  const reload = useCallback(async () => {
    try {
      const result = await api.instances();
      setInstances(result.instances);
    } catch {
      // The home page shows the empty state; the settings page surfaces errors.
    }
  }, []);

  useEffect(() => {
    void reload();
    api
      .settings()
      .then(setSettings)
      .catch(() => setSettings(null));
  }, [reload]);

  // "Startup: last software" is a small convenience, not a routing rule.
  useEffect(() => {
    if (booted) return;
    setBooted(true);
    if (window.location.hash !== "" && window.location.hash !== "#/") return;
    if (localStorage.getItem("softlet.startup") !== "last") return;
    const last = localStorage.getItem("softlet.lastInstance");
    if (last !== null) navigate({ name: "software", id: last });
  }, [booted]);

  // ⌘, / Ctrl+, opens settings from any page.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== ",") return;
      event.preventDefault();
      navigate({ name: "settings" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const open = useCallback((id: string) => {
    localStorage.setItem("softlet.lastInstance", id);
    navigate({ name: "software", id });
  }, []);

  if (route.name === "settings") {
    return (
      <Settings
        onBack={() => navigate({ name: "home" })}
        onOpen={open}
        onChanged={() => void reload()}
      />
    );
  }

  if (route.name === "software") {
    return (
      <Software
        id={route.id}
        instances={instances}
        onOpen={open}
        onHome={() => navigate({ name: "home" })}
        onSettings={() => navigate({ name: "settings" })}
        onChanged={() => void reload()}
      />
    );
  }

  return (
    <Home
      instances={instances}
      planner={settings?.planner}
      onOpen={open}
      onCreate={async (name) => {
        const { instance } = await api.createInstance(name);
        await reload();
        open(instance.id);
      }}
      onSettings={() => navigate({ name: "settings" })}
    />
  );
}
