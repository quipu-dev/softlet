import { describe, expect, it } from "vitest";
import type { JobSummary } from "./types.js";
import {
  formatJobDuration,
  isJobRunning,
  JOB_LABEL_MAX,
  jobCounts,
  jobDetail,
  jobLabel,
  jobStatusLabel,
  sortJobs
} from "./jobs.js";

function job(over: Partial<JobSummary> & Pick<JobSummary, "id" | "startedAt">): JobSummary {
  return {
    command: `echo ${over.id}`,
    origin: "job",
    sessionId: "s",
    status: "running",
    pid: 1,
    bytes: 0,
    ...over
  };
}

describe("job ordering and counts", () => {
  it("puts running jobs first in start order, then settled newest-first", () => {
    const jobs = [
      job({ id: "old-done", startedAt: 1, status: "exited", endedAt: 10 }),
      job({ id: "late", startedAt: 5 }),
      job({ id: "new-done", startedAt: 2, status: "stopped", endedAt: 20 }),
      job({ id: "early", startedAt: 3 })
    ];
    expect(sortJobs(jobs).map((entry) => entry.id)).toEqual(["early", "late", "new-done", "old-done"]);
  });

  it("counts stopping as running", () => {
    expect(
      jobCounts([
        job({ id: "a", startedAt: 1 }),
        job({ id: "b", startedAt: 2, status: "stopping" }),
        job({ id: "c", startedAt: 3, status: "exited", endedAt: 4 })
      ])
    ).toEqual({ running: 2, settled: 1 });
    expect(isJobRunning(job({ id: "x", startedAt: 0, status: "stopping" }))).toBe(true);
  });
});

describe("job labels", () => {
  it("formats elapsed time with two units", () => {
    expect(formatJobDuration(0)).toBe("00:00");
    expect(formatJobDuration(65_000)).toBe("01:05");
    expect(formatJobDuration(3_665_000)).toBe("1:01:05");
  });

  it("shows exit facts for settled jobs and the clock for live ones", () => {
    expect(jobDetail(job({ id: "live", startedAt: 1_000 }), 6_000)).toBe("00:05");
    expect(
      jobDetail(job({ id: "done", startedAt: 1_000, status: "exited", endedAt: 4_000, exitCode: 0 }), 9_999)
    ).toBe("退出 0 · 00:03");
    expect(
      jobDetail(job({ id: "signal", startedAt: 0, status: "stopped", endedAt: 1_000, signal: "SIGTERM" }), 0)
    ).toBe("SIGTERM · 00:01");
  });

  it("names every status in Chinese", () => {
    expect(jobStatusLabel("running")).toBe("运行中");
    expect(jobStatusLabel("stopping")).toBe("正在停止");
    expect(jobStatusLabel("exited")).toBe("已结束");
    expect(jobStatusLabel("stopped")).toBe("已停止");
    expect(jobStatusLabel("failed")).toBe("启动失败");
  });
});

describe("job labels", () => {
  it("keeps a short single-line command as it is", () => {
    expect(jobLabel("pnpm test")).toBe("pnpm test");
  });

  it("skips setup lines and picks the first real command", () => {
    expect(jobLabel("set -euo pipefail\npnpm dev")).toBe("pnpm dev");
    expect(jobLabel("#!/bin/bash\n# serve\nexport PORT=4319\npnpm dev")).toBe("pnpm dev");
  });

  it("strips a cd prefix, including one on the same line", () => {
    expect(jobLabel("cd packages/cell-host\npnpm dev")).toBe("pnpm dev");
    expect(jobLabel('cd "packages/cell-host" && pnpm dev')).toBe("pnpm dev");
    expect(jobLabel("cd packages/x; pnpm test")).toBe("pnpm test");
  });

  it("falls back to the first line when every line is setup", () => {
    expect(jobLabel("set -e\ncd packages")).toBe("set -e");
  });

  it("truncates a long line and leaves blank input empty", () => {
    const label = jobLabel("pnpm dev --filter a-very-long-package-name --port 4319 --watch");
    expect(label.length).toBeLessThanOrEqual(JOB_LABEL_MAX);
    expect(label.endsWith("…")).toBe(true);
    expect(jobLabel("   \n\t ")).toBe("");
  });
});
