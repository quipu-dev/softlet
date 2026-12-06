import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import { AGENT_KERNEL_SCHEMA_VERSION, AgentKernelError, isTerminalStatus } from "../index.js";
import type { AgentResult, HostContext, JsonObject, RuntimeControl } from "../index.js";

describe("core contracts", () => {
  const contractsSource = readFileSync(new URL("../contracts.ts", import.meta.url), "utf8");

  it("exports a schema version", () => {
    expect(AGENT_KERNEL_SCHEMA_VERSION).toBe("2026-07-12.1");
  });

  it("classifies terminal statuses", () => {
    expect(isTerminalStatus("completed")).toBe(true);
    expect(isTerminalStatus("failed")).toBe(true);
    expect(isTerminalStatus("stopped")).toBe(true);
    expect(isTerminalStatus("running")).toBe(false);
    expect(isTerminalStatus("waiting_for_user")).toBe(false);
    expect(isTerminalStatus("waiting_for_approval")).toBe(false);
  });

  it("exposes SDK errors with codes", () => {
    const details: JsonObject = { policy: "approval_required" };
    const error = new AgentKernelError("STATE_VERSION_CONFLICT", "denied", details);
    expect(error.code).toBe("STATE_VERSION_CONFLICT");
    expect(error.message).toBe("denied");
    expect(error.details).toEqual(details);
  });

  it("keeps host context JSON-friendly and process controls separate", () => {
    const host: HostContext = {
      tenantId: "tenant-1",
      principal: {
        id: "user-1",
        type: "user",
        tenantId: "tenant-1"
      },
      effectiveScopes: ["tools:read"]
    };
    const runtimeControl: RuntimeControl = {
      abortSignal: new AbortController().signal
    };
    const hostContextBody = contractsSource.match(
      /export type HostContext = \{(?<body>[\s\S]*?)\n\};/
    )?.groups?.body;

    expect(JSON.parse(JSON.stringify(host))).toEqual(host);
    expect(runtimeControl.abortSignal).toBeInstanceOf(AbortSignal);
    expect(hostContextBody).not.toContain("abortSignal");
    expect(contractsSource).toContain("export type RuntimeControl = {");
  });

  it("uses lifecycle names for waiting result statuses", () => {
    expectTypeOf<AgentResult["status"]>().toEqualTypeOf<
      | "completed"
      | "stopped"
      | "failed"
      | "waiting_for_user"
      | "waiting_for_approval"
      | "waiting_for_schedule"
    >();
    expect(contractsSource).not.toContain("needs_user_input");
    expect(contractsSource).not.toContain("needs_approval");
  });
});
