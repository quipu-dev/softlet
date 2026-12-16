/**
 * What the model is told when a turn continues after an interruption.
 *
 * The notice is both a transcript row and the last user message the model
 * sees, so it has to say three things: why the turn stopped, whether that is
 * expected, and what to do next. A constant notice made the model guess — in
 * particular it claimed a half-written sentence even when a tool call was the
 * last thing that happened.
 */
import type { ResumeMode, ResumeReason } from "./turn.js";

export type ResumeNoticeInput = {
  reason: ResumeReason;
  mode: ResumeMode;
  /** Which continuation of this mode this is, when the mode is counted. */
  attempt?: number;
  /** The mode's ceiling, when it has one. */
  limit?: number;
  /** Which budget stopped the turn, for `reason: "limit"`. */
  budget?: "auto" | "force";
  /** Whether the log ends on half-written assistant text. */
  hasDraft: boolean;
};

/** The draft is the last thing the model wrote; finish it, do not restart it. */
const DRAFT_TAIL = "接着把上一段写完，不要重复已经写过的内容，也不要重述开头。";

/** There is no half-written text: continue the turn, not a sentence. */
const TURN_TAIL = "继续这个回合，不要从头重来，也不要重复已经写过的步骤。";

function labelOf(mode: ResumeMode): string {
  if (mode === "force") return "强制续跑";
  if (mode === "reload") return "热替换续跑";
  if (mode === "manual") return "手动续跑";
  return "自动续跑";
}

export function resumeNotice(input: ResumeNoticeInput): string {
  const parts: string[] = [];

  switch (input.reason) {
    case "restart":
      parts.push(
        input.mode === "force"
          ? "上一轮因重启请求而中断；重启已完成，新进程就是当前这一代，不要再发一次。"
          : "上一轮因宿主重启而中断，新进程已经起来。"
      );
      break;
    case "crash":
      parts.push("上一轮因宿主进程意外退出而中断，不是你上一条命令的结果。");
      break;
    case "reload":
      parts.push("上一轮因代码热替换而中断；新代码已经接替，当前就是新的一代，继续这个回合。");
      break;
    case "user":
      parts.push("上一轮被用户停止，现在用户要求继续。");
      break;
    case "limit": {
      const budget = input.budget ?? "auto";
      const ceiling = input.limit === undefined ? "" : `（${input.limit} 次）`;
      parts.push(`上一轮的${labelOf(budget)}已达到上限${ceiling}，现在由用户手动继续。`);
      break;
    }
    default:
      parts.push("上一轮被中断。");
      break;
  }

  if (input.mode !== "manual" && input.attempt !== undefined) {
    const ceiling = input.limit === undefined ? "" : `（最多 ${input.limit} 次）`;
    parts.push(`这是第 ${input.attempt} 次${labelOf(input.mode)}${ceiling}。`);
    if (input.limit !== undefined && input.attempt >= input.limit) {
      parts.push("这是最后一次；如果还需要继续，先完成当前能完成的步骤。");
    }
  }

  parts.push(input.hasDraft ? DRAFT_TAIL : TURN_TAIL);
  return parts.join("");
}
