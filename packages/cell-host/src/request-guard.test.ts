import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { checkRequest } from "./request-guard.js";

function request(headers: Record<string, string>): Pick<IncomingMessage, "headers"> {
  return { headers } as Pick<IncomingMessage, "headers">;
}

describe("local request guard", () => {
  it("allows a loopback CLI request without origin headers", () => {
    expect(checkRequest(request({ host: "127.0.0.1:4319" }))).toBeUndefined();
    expect(checkRequest(request({ host: "localhost:4319" }))).toBeUndefined();
    expect(checkRequest(request({ host: "[::1]:4319" }))).toBeUndefined();
  });

  it("rejects a rebinding host even when the browser calls it same-origin", () => {
    expect(
      checkRequest(
        request({
          host: "evil.example:4319",
          origin: "http://evil.example:4319",
          "sec-fetch-site": "same-origin"
        })
      )
    ).toEqual({ status: 403, error: "forbidden_host" });
    expect(checkRequest(request({ host: "" }))).toEqual({ status: 403, error: "forbidden_host" });
  });

  it("rejects cross-site and non-loopback origins", () => {
    expect(
      checkRequest(request({ host: "127.0.0.1:4319", "sec-fetch-site": "cross-site" }))
    ).toEqual({ status: 403, error: "cross_site_request" });
    expect(
      checkRequest(
        request({ host: "127.0.0.1:4319", origin: "http://evil.example", "sec-fetch-site": "same-origin" })
      )
    ).toEqual({ status: 403, error: "cross_site_request" });
  });

  it("allows the Vite dev proxy's loopback same-origin request", () => {
    expect(
      checkRequest(
        request({
          host: "localhost:5173",
          origin: "http://localhost:5173",
          "sec-fetch-site": "same-origin"
        })
      )
    ).toBeUndefined();
  });
});
