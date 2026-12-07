import { useEffect, useState } from "react";

export type Route =
  | { name: "home" }
  | { name: "settings" }
  | { name: "software"; id: string };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "");
  if (path === "/settings") return { name: "settings" };
  const software = /^\/s\/([a-z0-9-]+)$/.exec(path);
  if (software?.[1] !== undefined) return { name: "software", id: software[1] };
  return { name: "home" };
}

export function toHash(route: Route): string {
  if (route.name === "settings") return "#/settings";
  if (route.name === "software") return `#/s/${route.id}`;
  return "#/";
}

export function navigate(route: Route): void {
  if (window.location.hash === toHash(route)) return;
  window.location.hash = toHash(route);
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
