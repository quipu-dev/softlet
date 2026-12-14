/**
 * The local HTTP boundary.
 *
 * Binding to 127.0.0.1 keeps other machines out, not a browser page that has
 * rebound its own hostname to loopback. Every request therefore has to name a
 * loopback Host, and a browser request that declares an Origin has to come from
 * loopback too. CLI clients without Origin/Sec-Fetch-Site remain allowed.
 */
import type { IncomingMessage } from "node:http";

export type GuardRejection = { status: number; error: string };

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function hostnameOf(host: string): string | undefined {
  try {
    const url = new URL(`http://${host}`);
    return url.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isLoopbackHost(host: string): boolean {
  const hostname = hostnameOf(host);
  return hostname !== undefined && LOOPBACK.has(hostname);
}

function originHost(origin: string): string | undefined {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Check one request before any route sees it. */
export function checkRequest(req: Pick<IncomingMessage, "headers">): GuardRejection | undefined {
  const host = req.headers.host;
  if (typeof host !== "string" || !isLoopbackHost(host)) {
    return { status: 403, error: "forbidden_host" };
  }

  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") {
    return { status: 403, error: "cross_site_request" };
  }

  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "") {
    const hostname = originHost(origin);
    if (hostname === undefined || !LOOPBACK.has(hostname)) {
      return { status: 403, error: "cross_site_request" };
    }
  }
  return undefined;
}
