/**
 * Explicit state machine for copying a finished download into the library
 * import folder (e.g. Grimmory's), leaving the original in place to seed.
 *
 *   (none) ──QUEUED──▶ waiting ──COPIED──▶ copied
 *                        │  ▲  └──FAILED──▶ failed ──QUEUED──▶ waiting
 *                        └──┘ CHECK_FAILED (transient: keeps waiting, records lastError)
 *
 * Jobs are keyed by lower-case info-hash. QUEUED on a waiting or copied job is a
 * no-op, so grabbing the same torrent twice never copies it twice; QUEUED on a
 * failed job retries it. COPIED/FAILED/CHECK_FAILED only apply to waiting jobs,
 * so a late result can never resurrect a finished one.
 */
import type { BookCategory, DownloadClientKind, ImportJobStatus } from "@/types";

interface ImportJobBase {
  hash: string;
  category: BookCategory;
  client: DownloadClientKind;
  name?: string;
  queuedAt: string;
}

export type ImportJob = ImportJobBase &
  (
    | { status: "waiting"; lastError?: string }
    | { status: "copied"; copiedTo: string; finishedAt: string }
    | { status: "failed"; error: string; finishedAt: string }
  );

export type ImportEvent =
  | { type: "QUEUED"; job: ImportJobBase }
  | { type: "CHECK_FAILED"; hash: string; error: string }
  | { type: "COPIED"; hash: string; copiedTo: string; at: string }
  | { type: "FAILED"; hash: string; error: string; at: string };

/** Finished jobs beyond this are forgotten, oldest first. Waiting jobs are never dropped. */
export const MAX_FINISHED_IMPORT_JOBS = 200;

const normalize = (hash: string) => hash.trim().toLowerCase();

/** The fields every state shares, without the per-state ones. */
const baseOf = (job: ImportJob): ImportJobBase => ({
  hash: job.hash,
  category: job.category,
  client: job.client,
  ...(job.name !== undefined ? { name: job.name } : {}),
  queuedAt: job.queuedAt,
});

function updateWaiting(
  jobs: readonly ImportJob[],
  hash: string,
  update: (job: ImportJob & { status: "waiting" }) => ImportJob,
): ImportJob[] {
  const key = normalize(hash);
  let changed = false;
  const next = jobs.map((job) => {
    if (job.hash !== key || job.status !== "waiting") return job;
    changed = true;
    return update(job);
  });
  return changed ? next : [...jobs];
}

function prune(jobs: ImportJob[]): ImportJob[] {
  const finished = jobs.filter((job) => job.status !== "waiting");
  if (finished.length <= MAX_FINISHED_IMPORT_JOBS) return jobs;
  const drop = new Set<ImportJob>(finished.slice(0, finished.length - MAX_FINISHED_IMPORT_JOBS));
  return jobs.filter((job) => !drop.has(job));
}

export function importReducer(jobs: readonly ImportJob[], event: ImportEvent): ImportJob[] {
  switch (event.type) {
    case "QUEUED": {
      const base = { ...event.job, hash: normalize(event.job.hash) };
      const existing = jobs.find((job) => job.hash === base.hash);
      if (!existing) return prune([...jobs, { ...base, status: "waiting" }]);
      if (existing.status !== "failed") return [...jobs];
      // Retry: move to the end so it is processed in grab order.
      return [...jobs.filter((job) => job !== existing), { ...base, status: "waiting" }];
    }
    case "CHECK_FAILED":
      return updateWaiting(jobs, event.hash, (job) => ({ ...job, lastError: event.error }));
    case "COPIED":
      return prune(
        updateWaiting(jobs, event.hash, (job) => ({
          ...baseOf(job),
          status: "copied",
          copiedTo: event.copiedTo,
          finishedAt: event.at,
        })),
      );
    case "FAILED":
      return prune(
        updateWaiting(jobs, event.hash, (job) => ({
          ...baseOf(job),
          status: "failed",
          error: event.error,
          finishedAt: event.at,
        })),
      );
  }
}

export function countImports(jobs: readonly ImportJob[]): Record<ImportJobStatus, number> {
  const counts: Record<ImportJobStatus, number> = { waiting: 0, copied: 0, failed: 0 };
  for (const job of jobs) counts[job.status]++;
  return counts;
}

const STATUSES: readonly ImportJobStatus[] = ["waiting", "copied", "failed"];

/** Narrow untrusted JSON (the persisted queue file) to jobs, dropping anything malformed. */
export function parseImportJobs(value: unknown): ImportJob[] {
  if (!Array.isArray(value)) return [];
  return value.filter((job): job is ImportJob => {
    if (typeof job !== "object" || job === null) return false;
    const j = job as Record<string, unknown>;
    return (
      typeof j.hash === "string" &&
      (j.category === "ebook" || j.category === "audiobook") &&
      (j.client === "transmission" || j.client === "deluge") &&
      typeof j.queuedAt === "string" &&
      STATUSES.includes(j.status as ImportJobStatus)
    );
  });
}
