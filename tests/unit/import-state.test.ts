import { describe, expect, it } from "vitest";
import {
  countImports,
  importReducer,
  MAX_FINISHED_IMPORT_JOBS,
  parseImportJobs,
  type ImportJob,
} from "@/state/import";

const job = (hash: string) => ({
  hash,
  category: "ebook" as const,
  client: "deluge" as const,
  name: `${hash}.epub`,
  queuedAt: "2026-01-01T00:00:00.000Z",
});
const queue = (jobs: ImportJob[], hash: string) => importReducer(jobs, { type: "QUEUED", job: job(hash) });

describe("importReducer", () => {
  it("queues a new job as waiting, keyed by lower-case hash", () => {
    const jobs = queue([], "ABC");
    expect(jobs).toEqual([{ ...job("ABC"), hash: "abc", status: "waiting" }]);
  });

  it("does not queue the same torrent twice while waiting or after copying", () => {
    let jobs = queue([], "abc");
    expect(queue(jobs, "ABC")).toEqual(jobs);
    jobs = importReducer(jobs, { type: "COPIED", hash: "abc", copiedTo: "/lib/a", at: "t" });
    expect(queue(jobs, "abc")).toEqual(jobs);
  });

  it("re-queues a failed job (grabbing again retries)", () => {
    let jobs = queue(queue([], "a"), "b");
    jobs = importReducer(jobs, { type: "FAILED", hash: "a", error: "disk full", at: "t" });
    jobs = queue(jobs, "a");
    expect(jobs.map((j) => [j.hash, j.status])).toEqual([
      ["b", "waiting"],
      ["a", "waiting"],
    ]);
    expect(jobs[1]).not.toHaveProperty("error");
  });

  it("records transient errors without leaving waiting, and clears them on success", () => {
    let jobs = queue([], "a");
    jobs = importReducer(jobs, { type: "CHECK_FAILED", hash: "a", error: "Deluge down" });
    expect(jobs[0]).toMatchObject({ status: "waiting", lastError: "Deluge down" });
    jobs = importReducer(jobs, { type: "COPIED", hash: "A", copiedTo: "/lib/a.epub", at: "t" });
    expect(jobs[0]).toEqual({ ...job("a"), status: "copied", copiedTo: "/lib/a.epub", finishedAt: "t" });
  });

  it("ignores results for jobs that are not waiting", () => {
    let jobs = queue([], "a");
    jobs = importReducer(jobs, { type: "COPIED", hash: "a", copiedTo: "/x", at: "t" });
    expect(importReducer(jobs, { type: "FAILED", hash: "a", error: "late", at: "t2" })).toEqual(jobs);
    expect(importReducer(jobs, { type: "CHECK_FAILED", hash: "zzz", error: "?" })).toEqual(jobs);
  });

  it("forgets the oldest finished jobs past the cap but never waiting ones", () => {
    let jobs: ImportJob[] = queue([], "keep-waiting");
    for (let i = 0; i < MAX_FINISHED_IMPORT_JOBS + 5; i++) {
      jobs = queue(jobs, `h${i}`);
      jobs = importReducer(jobs, { type: "COPIED", hash: `h${i}`, copiedTo: "/x", at: "t" });
    }
    expect(countImports(jobs)).toEqual({ waiting: 1, copied: MAX_FINISHED_IMPORT_JOBS, failed: 0 });
    expect(jobs.some((j) => j.hash === "h0")).toBe(false);
    expect(jobs.some((j) => j.hash === `h${MAX_FINISHED_IMPORT_JOBS + 4}`)).toBe(true);
  });
});

describe("parseImportJobs", () => {
  it("keeps valid jobs and drops malformed ones", () => {
    const valid = { ...job("a"), status: "waiting" };
    expect(parseImportJobs([valid, { hash: 1 }, null, { ...valid, status: "lost" }])).toEqual([valid]);
    expect(parseImportJobs({ not: "an array" })).toEqual([]);
  });
});
