import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import { importReducer, parseImportJobs, type ImportEvent, type ImportJob } from "@/state/import";

/**
 * The library import queue. Persisted as JSON in IMPORT_QUEUE_FILE (the Docker
 * image uses /data/import-queue.json) so a restart mid-download still copies
 * the book when it finishes; in memory when unset.
 *
 * Every change is a synchronous read → reduce → atomic write, so a grab that
 * lands while the poller is awaiting a copy can never be lost.
 */

const MEMORY_KEY = Symbol.for("bookgrab.importJobs");
const memory = globalThis as unknown as Record<symbol, ImportJob[] | undefined>;

const queueFile = (): string | undefined => process.env.IMPORT_QUEUE_FILE || undefined;

export function loadImportJobs(): ImportJob[] {
  const file = queueFile();
  if (!file) return memory[MEMORY_KEY] ?? [];
  let text: string;
  try {
    // The queue file is a runtime path (a Docker volume), not part of the build output.
    text = readFileSync(/*turbopackIgnore: true*/ file, "utf-8");
  } catch {
    return [];
  }
  try {
    return parseImportJobs(JSON.parse(text));
  } catch (error) {
    console.error(`Library import: ignoring unreadable queue file ${file}:`, error);
    return [];
  }
}

function saveImportJobs(jobs: ImportJob[]): void {
  const file = queueFile();
  if (!file) {
    memory[MEMORY_KEY] = jobs;
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(jobs, null, 2)}\n`);
  renameSync(tmp, file);
}

export function dispatchImport(event: ImportEvent): ImportJob[] {
  const next = importReducer(loadImportJobs(), event);
  saveImportJobs(next);
  return next;
}
