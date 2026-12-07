import { cp, lstat, mkdir, readdir, rename, rm, stat } from "fs/promises";
import { basename, extname, join, posix } from "path";
import type { BookCategory, LibraryImportSummary } from "@/types";
import { countImports, type ImportJob } from "@/state/import";
import { getDownloadClient, getDownloadClientKind, type DownloadClient } from "./download-client";
import { dispatchImport, loadImportJobs } from "./import-store";

/**
 * Library import: once a grabbed torrent has finished downloading into the
 * seeding folder, copy it into the library folder for its category (e.g.
 * ebooks into Grimmory's bookdrop, audiobooks into an Audiobookshelf library).
 * The original stays where it is, so the torrent keeps seeding even if the
 * library moves or deletes its copy.
 *
 * Audiobooks are copied whole (file or folder). For ebooks only the book files
 * are copied, flat into the import folder: covers, .nfo files and subfolders
 * stay behind.
 *
 * Paths:
 *   EBOOK_DESTINATION_PATH / AUDIOBOOK_DESTINATION_PATH  optional download folder override (client's view);
 *                                                        unset → the client's default, e.g. Deluge's completed folder
 *   EBOOK_IMPORT_PATH / AUDIOBOOK_IMPORT_PATH            where finished downloads are copied (BookGrab's view)
 *   DOWNLOAD_PATH_MAP="/data=/downloads"                 optional: client path prefix → BookGrab path prefix
 */

export interface PathMap {
  from: string;
  to: string;
}

export interface LibraryImportConfig {
  targets: Partial<Record<BookCategory, string>>;
  pathMap: PathMap | null;
  /** 0 disables the background poller (tests trigger runs explicitly). */
  pollIntervalMs: number;
}

const DEFAULT_POLL_SECONDS = 60;

const trimSlashes = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** Parse DOWNLOAD_PATH_MAP ("clientPrefix=localPrefix"). Null when unset or malformed. */
export function parsePathMap(raw: string | undefined): PathMap | null {
  if (!raw || raw.trim() === "") return null;
  const index = raw.indexOf("=");
  if (index <= 0) return null;
  const from = trimSlashes(raw.slice(0, index).trim());
  const to = trimSlashes(raw.slice(index + 1).trim());
  if (!from.startsWith("/") || !to.startsWith("/")) return null;
  return { from, to };
}

/** Translate a path as the download client reports it into a path BookGrab can read. */
export function mapClientPath(clientPath: string, map: PathMap | null): string {
  if (!map) return clientPath;
  if (clientPath === map.from) return map.to;
  const prefix = map.from === "/" ? "/" : `${map.from}/`;
  if (!clientPath.startsWith(prefix)) return clientPath;
  return posix.join(map.to, clientPath.slice(prefix.length));
}

export function getLibraryImportConfig(
  env: Record<string, string | undefined> = process.env,
): LibraryImportConfig {
  const targets: Partial<Record<BookCategory, string>> = {};
  if (env.EBOOK_IMPORT_PATH?.trim()) targets.ebook = env.EBOOK_IMPORT_PATH.trim();
  if (env.AUDIOBOOK_IMPORT_PATH?.trim()) targets.audiobook = env.AUDIOBOOK_IMPORT_PATH.trim();

  const rawMap = env.DOWNLOAD_PATH_MAP;
  const pathMap = parsePathMap(rawMap);
  if (rawMap?.trim() && !pathMap) {
    console.warn(`Library import: ignoring DOWNLOAD_PATH_MAP "${rawMap}" (expected "/client/path=/local/path").`);
  }

  const seconds = Number(env.IMPORT_POLL_INTERVAL_SECONDS ?? DEFAULT_POLL_SECONDS);
  const pollIntervalMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  return { targets, pathMap, pollIntervalMs };
}

export function getLibraryImportSummary(
  config: LibraryImportConfig = getLibraryImportConfig(),
): LibraryImportSummary {
  return {
    enabled: Object.keys(config.targets).length > 0,
    targets: config.targets,
    ...countImports(loadImportJobs()),
  };
}

/**
 * Queue a grabbed torrent for import when its category has an import folder.
 * Returns true when the torrent is (or already was) queued or copied.
 */
export function queueLibraryImport(
  grab: { hash?: string; name?: string; category: BookCategory },
  config: LibraryImportConfig = getLibraryImportConfig(),
  now: Date = new Date(),
): boolean {
  if (!grab.hash || !config.targets[grab.category]) return false;
  dispatchImport({
    type: "QUEUED",
    job: {
      hash: grab.hash,
      category: grab.category,
      client: getDownloadClientKind(),
      ...(grab.name ? { name: grab.name } : {}),
      queuedAt: now.toISOString(),
    },
  });
  return true;
}

const exists = async (p: string) => {
  try {
    await stat(p);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

/** Ebook formats copied out of an ebook torrent; everything else stays behind. */
export const EBOOK_EXTENSIONS: ReadonlySet<string> = new Set([
  ".epub", ".kepub", ".pdf", ".mobi", ".azw", ".azw3", ".fb2", ".djvu", ".cbz", ".cbr", ".cb7",
]);

/**
 * The files of an ebook download that belong in the library. A single-file
 * torrent is the book itself. In a folder, every ebook file at any depth is
 * picked (sorted, for a stable order); symlinks are never followed.
 */
export async function findEbookFiles(source: string): Promise<string[]> {
  if (!(await lstat(source)).isDirectory()) return [source];
  const found: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && EBOOK_EXTENSIONS.has(extname(entry.name).toLowerCase())) found.push(path);
    }
  };
  await walk(source);
  return found.sort();
}

/**
 * Copy files or folders into `targetDir` without ever exposing a partial copy:
 * everything is written into a hidden staging folder inside `targetDir` (same
 * filesystem), then each item is renamed into place. Items already there (or a
 * second source with the same name) are left alone.
 */
export async function copyIntoLibrary(
  sources: readonly string[],
  targetDir: string,
  hash: string,
): Promise<{ paths: string[]; alreadyPresent: boolean }> {
  await mkdir(targetDir, { recursive: true });
  const pending = new Map<string, string>(); // name → source
  const paths: string[] = [];
  for (const source of sources) {
    const name = basename(source);
    const target = join(targetDir, name);
    if (pending.has(name) || paths.includes(target)) continue;
    if (await exists(target)) paths.push(target);
    else pending.set(name, source);
  }
  if (pending.size === 0) return { paths, alreadyPresent: true };

  const staging = join(targetDir, `.bookgrab-${hash}.partial`);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging);
  try {
    for (const [name, source] of pending) {
      await cp(source, join(staging, name), {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
      });
    }
    for (const name of pending.keys()) {
      await rename(join(staging, name), join(targetDir, name));
      paths.push(join(targetDir, name));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { paths, alreadyPresent: false };
}

export interface ImportRunResult {
  checked: number;
  copied: number;
  failed: number;
  waiting: number;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A torrent name must be a single path segment, or a hostile client could point us anywhere. */
const isSafeName = (name: string) =>
  name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\");

async function processJob(
  job: ImportJob & { status: "waiting" },
  client: DownloadClient,
  config: LibraryImportConfig,
): Promise<"copied" | "failed" | "waiting"> {
  const at = () => new Date().toISOString();
  const target = config.targets[job.category];
  if (!target) {
    dispatchImport({ type: "CHECK_FAILED", hash: job.hash, error: `No import folder is configured for ${job.category}s.` });
    return "waiting";
  }
  if (job.client !== client.kind) {
    dispatchImport({
      type: "FAILED",
      hash: job.hash,
      error: `Queued for ${job.client}, but BookGrab now uses ${client.kind}.`,
      at: at(),
    });
    return "failed";
  }

  let torrent;
  try {
    torrent = await client.getTorrent(job.hash);
  } catch (error) {
    dispatchImport({ type: "CHECK_FAILED", hash: job.hash, error: errorMessage(error) });
    return "waiting";
  }
  if (!torrent) {
    dispatchImport({
      type: "FAILED",
      hash: job.hash,
      error: "The torrent is no longer in the download client.",
      at: at(),
    });
    return "failed";
  }
  if (!torrent.complete) return "waiting";
  if (!isSafeName(torrent.name)) {
    dispatchImport({ type: "FAILED", hash: job.hash, error: `Refusing unsafe torrent name "${torrent.name}".`, at: at() });
    return "failed";
  }

  const source = mapClientPath(posix.join(torrent.savePath, torrent.name), config.pathMap);
  try {
    if (!(await exists(source))) {
      // Usually a volume or DOWNLOAD_PATH_MAP mistake; keep waiting so fixing it is enough.
      dispatchImport({
        type: "CHECK_FAILED",
        hash: job.hash,
        error: `Finished download not found at ${source}. Mount the download folder into BookGrab at the same path, or set DOWNLOAD_PATH_MAP.`,
      });
      return "waiting";
    }
  } catch (error) {
    dispatchImport({ type: "CHECK_FAILED", hash: job.hash, error: errorMessage(error) });
    return "waiting";
  }

  let sources: string[];
  try {
    sources = job.category === "ebook" ? await findEbookFiles(source) : [source];
  } catch (error) {
    dispatchImport({ type: "CHECK_FAILED", hash: job.hash, error: errorMessage(error) });
    return "waiting";
  }
  if (sources.length === 0) {
    dispatchImport({
      type: "FAILED",
      hash: job.hash,
      error: `No ebook files (${[...EBOOK_EXTENSIONS].join(", ")}) in ${source}.`,
      at: at(),
    });
    return "failed";
  }

  try {
    const result = await copyIntoLibrary(sources, target, job.hash);
    const copiedTo = result.paths.join(", ");
    dispatchImport({ type: "COPIED", hash: job.hash, copiedTo, at: at() });
    console.log(`Library import: ${result.alreadyPresent ? "already present" : "copied"} ${copiedTo}`);
    return "copied";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // The files vanished mid-copy, e.g. the client moved them after all. The
      // staging folder is already gone; check again next run.
      dispatchImport({ type: "CHECK_FAILED", hash: job.hash, error: `Copy interrupted: ${errorMessage(error)}` });
      return "waiting";
    }
    // Other copy errors (permissions, disk full) would repeat on every poll;
    // stop and report. Grabbing the book again retries.
    dispatchImport({ type: "FAILED", hash: job.hash, error: `Copy failed: ${errorMessage(error)}`, at: at() });
    console.error(`Library import: copying ${source} failed:`, error);
    return "failed";
  }
}

async function runOnce(
  getClient: () => DownloadClient,
  config: LibraryImportConfig,
): Promise<ImportRunResult> {
  const result: ImportRunResult = { checked: 0, copied: 0, failed: 0, waiting: 0 };
  const waiting = loadImportJobs().filter(
    (job): job is ImportJob & { status: "waiting" } => job.status === "waiting",
  );
  if (waiting.length === 0) return result;
  const client = getClient();
  for (const job of waiting) {
    result.checked++;
    result[await processJob(job, client, config)]++;
  }
  return result;
}

const RUNNING_KEY = Symbol.for("bookgrab.importRun");
const running = globalThis as unknown as Record<symbol, Promise<ImportRunResult> | undefined>;

/**
 * Check every waiting job once and copy those that finished. Concurrent calls
 * (poller and "run now") share the in-flight run instead of copying twice.
 */
export function runLibraryImport(
  deps: { client?: DownloadClient; config?: LibraryImportConfig } = {},
): Promise<ImportRunResult> {
  const inFlight = running[RUNNING_KEY];
  if (inFlight) return inFlight;
  const getClient = deps.client ? () => deps.client! : getDownloadClient;
  // Deferred with .then so the guard is set before any work (or error) happens.
  const run = Promise.resolve()
    .then(() => runOnce(getClient, deps.config ?? getLibraryImportConfig()))
    .finally(() => {
      running[RUNNING_KEY] = undefined;
    });
  running[RUNNING_KEY] = run;
  return run;
}
