import type { JsonValue } from "./contracts.js";

export type AgentKernelErrorCode =
  | "PLANNER_STREAM_NO_ACTION"
  | "PLANNER_STREAM_MULTIPLE_ACTIONS"
  | "STATE_VERSION_CONFLICT"
  | "STATE_SCHEMA_MISMATCH"
  | "STATE_LOCK_TIMEOUT"
  | "RUN_NOT_FOUND"
  | "RUN_CONTEXT_MISMATCH"
  | "SESSION_COMPLETED"
  | "SESSION_NOT_AWAITING_USER";

export class AgentKernelError extends Error {
  public readonly code: AgentKernelErrorCode;
  public readonly details?: JsonValue;

  constructor(code: AgentKernelErrorCode, message: string, details?: JsonValue) {
    super(message);
    this.name = "AgentKernelError";
    this.code = code;
    this.details = details;
  }
}
