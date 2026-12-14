import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JobService, MAX_RUNNING_JOBS } from "./jobs.js";

let root: string;
let service: JobService | undefined;

function setup(): JobService {
  root = mkdtempSync(join(tmpdir(), "cell-jobs-"));
  service = new JobService({ root });
  return service;
}

const delay = (ms: number): Promise<void> => new Promise((wait) => setTimeout(wait, ms));

afterEach(async () => {
  await service?.shutdown();
  service = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("announcing a finished job", () => {
  it("reports a visible job nobody waited for", async () => {
    setup();
    const announced: string[] = [];
    const jobs = new JobService({ root, onSettled: (job) => announced.push(job.id) });
    service = jobs;
    const job = jobs.start("echo done", { sessionId: "s", origin: "job", visible: true });
    // Nobody calls wait: the turn that started it is gone, so the completion
    // has to arrive on its own.
    await delay(300);
    expect(jobs.summary(job.id).status).toBe("exited");
    expect(announced).toEqual([job.id]);
  });

  it("stays quiet when someone is waiting for the result", async () => {
    setup();
    const announced: string[] = [];
    const jobs = new JobService({ root, onSettled: (job) => announced.push(job.id) });
    service = jobs;
    const job = jobs.start("sleep 0.1; echo done", { sessionId: "s", origin: "job", visible: true });
    await jobs.wait(job.id, 3000, "s");
    expect(announced).toEqual([]);
  });

  it("stays quiet about a hidden shell that was never promoted", async () => {
    setup();
    const announced: string[] = [];
    const jobs = new JobService({ root, onSettled: (job) => announced.push(job.id) });
    service = jobs;
    const job = jobs.start("echo quick", { sessionId: "s", origin: "shell", visible: false });
    await delay(300);
    expect(jobs.summary(job.id).status).toBe("exited");
    expect(announced).toEqual([]);
  });
});

describe("background jobs", () => {
  it("starts, lists, tails and waits for exit", async () => {
    const jobs = setup();
    const job = jobs.start("echo one; echo two; exit 3", {
      sessionId: "s",
      origin: "job",
      visible: true
    });
    expect(jobs.list({ sessionId: "s" }).map((entry) => entry.id)).toEqual([job.id]);

    const waited = await jobs.wait(job.id, 3000, "s");
    expect(waited.settled).toBe(true);
    expect(waited.job.status).toBe("exited");
    expect(waited.job.exitCode).toBe(3);
    expect(waited.tail).toContain("one");
    expect(waited.tail).toContain("two");
  });

  it("returns still-running when its own deadline passes", async () => {
    const jobs = setup();
    const job = jobs.start("sleep 2", { sessionId: "s", origin: "job", visible: true });
    const waited = await jobs.wait(job.id, 50, "s");
    expect(waited.settled).toBe(false);
    expect(waited.job.status).toBe("running");
    jobs.stop(job.id, "s");
    await jobs.wait(job.id, 2000, "s");
    expect(jobs.summary(job.id).status).toBe("stopped");
  });

  it("keeps hidden shell jobs out until they are promoted", async () => {
    const jobs = setup();
    const job = jobs.start("sleep 0.2; echo later", { sessionId: "s", origin: "shell", visible: false });
    expect(jobs.list()).toHaveLength(0);
    jobs.promote(job.id);
    expect(jobs.list().map((entry) => entry.id)).toEqual([job.id]);
    await jobs.wait(job.id, 2000, "s");
    jobs.discard(job.id);
    expect(jobs.list()).toHaveLength(0);
    expect(existsSync(join(root, ".softlet", "jobs", `${job.id}.log`))).toBe(false);
  });

  it("reads output from an explicit offset", async () => {
    const jobs = setup();
    const job = jobs.start("printf abcdefghij", { sessionId: "s", origin: "job", visible: true });
    await jobs.wait(job.id, 2000, "s");
    const all = jobs.output(job.id, 0);
    expect(all.text).toBe("abcdefghij");
    expect(all.next).toBe(10);
    const middle = jobs.output(job.id, 3);
    expect(middle.text).toBe("defghij");
    expect(middle.truncated).toBe(true);
  });

  it("scopes a job to its session", async () => {
    const jobs = setup();
    const job = jobs.start("sleep 1", { sessionId: "a", origin: "job", visible: true });
    expect(jobs.list({ sessionId: "b" })).toHaveLength(0);
    expect(() => jobs.readTail(job.id)).not.toThrow();
    expect(() => {
      jobs.summary(job.id, "b");
    }).toThrow("unknown_job");
  });

  it("counts running jobs against the cap and frees slots when they settle", async () => {
    const jobs = setup();
    const started = [];
    for (let index = 0; index < MAX_RUNNING_JOBS; index += 1) {
      started.push(jobs.start("sleep 0.2", { sessionId: "s", origin: "job", visible: true }));
    }
    expect(() => jobs.start("sleep 0.2", { sessionId: "s", origin: "job", visible: true })).toThrow(
      "too_many_jobs"
    );
    await Promise.all(started.map((job) => jobs.wait(job.id, 3000, "s")));
    expect(() => jobs.start("true", { sessionId: "s", origin: "job", visible: true })).not.toThrow();
  });

  it("clears settled jobs and their logs without touching running ones", async () => {
    const jobs = setup();
    const settled = jobs.start("echo done", { sessionId: "s", origin: "job", visible: true });
    await jobs.wait(settled.id, 2000, "s");
    const running = jobs.start("sleep 2", { sessionId: "s", origin: "job", visible: true });
    const log = join(root, ".softlet", "jobs", `${settled.id}.log`);
    expect(existsSync(log)).toBe(true);

    expect(jobs.clearFinished()).toBe(1);
    expect(jobs.list().map((entry) => entry.id)).toEqual([running.id]);
    expect(existsSync(log)).toBe(false);
    jobs.stop(running.id, "s");
    await jobs.wait(running.id, 2000, "s");
  });

  it("keeps a label on the summary and leaves it out when absent", async () => {
    const jobs = setup();
    const named = jobs.start("sleep 1", { sessionId: "s", origin: "job", visible: true, label: "开发服务器" });
    expect(named.label).toBe("开发服务器");
    expect(jobs.summary(named.id).label).toBe("开发服务器");
    expect(jobs.list().find((entry) => entry.id === named.id)?.label).toBe("开发服务器");

    const plain = jobs.start("sleep 1", { sessionId: "s", origin: "job", visible: true });
    expect(plain.label).toBeUndefined();
    expect("label" in jobs.summary(plain.id)).toBe(false);
    jobs.stop(named.id, "s");
    jobs.stop(plain.id, "s");
    await Promise.all([jobs.wait(named.id, 2000, "s"), jobs.wait(plain.id, 2000, "s")]);
  });

  it("shutdown stops what this generation started", async () => {
    const jobs = setup();
    const job = jobs.start("sleep 10", { sessionId: "s", origin: "job", visible: true });
    await delay(50);
    await jobs.shutdown();
    expect(jobs.summary(job.id).status).toBe("stopped");
    expect(() => jobs.start("echo late", { sessionId: "s", origin: "job", visible: true })).toThrow("shutting_down");
  });
});
