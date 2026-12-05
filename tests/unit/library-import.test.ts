import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  copyIntoLibrary,
  getLibraryImportConfig,
  mapClientPath,
  parsePathMap,
  queueLibraryImport,
  runLibraryImport,
  type LibraryImportConfig,
} from "@/lib/library-import";
import { loadImportJobs } from "@/lib/import-store";
import type { DownloadClient, TorrentProgress } from "@/lib/download-client";

describe("path mapping", () => {
  it("parses clientPrefix=localPrefix", () => {
    expect(parsePathMap("/data=/downloads/")).toEqual({ from: "/data", to: "/downloads" });
    expect(parsePathMap(undefined)).toBeNull();
    expect(parsePathMap("")).toBeNull();
    expect(parsePathMap("/data")).toBeNull();
    expect(parsePathMap("data=/x")).toBeNull();
  });

  it("maps only whole path prefixes", () => {
    const map = { from: "/data", to: "/mnt/user/downloads" };
    expect(mapClientPath("/data/books/Dune.epub", map)).toBe("/mnt/user/downloads/books/Dune.epub");
    expect(mapClientPath("/data", map)).toBe("/mnt/user/downloads");
    expect(mapClientPath("/database/x", map)).toBe("/database/x");
    expect(mapClientPath("/other/x", map)).toBe("/other/x");
    expect(mapClientPath("/data/x", null)).toBe("/data/x");
  });
});

describe("getLibraryImportConfig", () => {
  it("reads targets, path map and poll interval", () => {
    expect(
      getLibraryImportConfig({
        EBOOK_IMPORT_PATH: "/books/import",
        DOWNLOAD_PATH_MAP: "/data=/downloads",
        IMPORT_POLL_INTERVAL_SECONDS: "0",
      }),
    ).toEqual({ targets: { ebook: "/books/import" }, pathMap: { from: "/data", to: "/downloads" }, pollIntervalMs: 0 });
    expect(getLibraryImportConfig({}).pollIntervalMs).toBe(60_000);
    expect(getLibraryImportConfig({}).targets).toEqual({});
  });
});

describe("copyIntoLibrary", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bookgrab-copy-"));
  });

  it("copies a single file and leaves the original to keep seeding", async () => {
    const source = join(root, "seed", "Dune.epub");
    mkdirSync(join(root, "seed"));
    writeFileSync(source, "book");
    const result = await copyIntoLibrary(source, join(root, "import"), "abc");
    expect(result).toEqual({ path: join(root, "import", "Dune.epub"), alreadyPresent: false });
    expect(readFileSync(result.path, "utf8")).toBe("book");
    expect(existsSync(source)).toBe(true);
    expect(readdirSync(join(root, "import"))).toEqual(["Dune.epub"]); // no staging leftovers
  });

  it("copies a folder (audiobooks) recursively", async () => {
    const source = join(root, "seed", "Dune (Audiobook)");
    mkdirSync(join(source, "cd1"), { recursive: true });
    writeFileSync(join(source, "cd1", "01.mp3"), "a");
    writeFileSync(join(source, "cover.jpg"), "c");
    const result = await copyIntoLibrary(source, join(root, "import"), "abc");
    expect(readFileSync(join(result.path, "cd1", "01.mp3"), "utf8")).toBe("a");
    expect(readFileSync(join(result.path, "cover.jpg"), "utf8")).toBe("c");
  });

  it("leaves an item already in the import folder alone", async () => {
    mkdirSync(join(root, "import"));
    writeFileSync(join(root, "import", "Dune.epub"), "existing");
    writeFileSync(join(root, "Dune.epub"), "new");
    const result = await copyIntoLibrary(join(root, "Dune.epub"), join(root, "import"), "abc");
    expect(result.alreadyPresent).toBe(true);
    expect(readFileSync(result.path, "utf8")).toBe("existing");
  });

  it("cleans up staging when the copy fails", async () => {
    await expect(copyIntoLibrary(join(root, "missing.epub"), join(root, "import"), "abc")).rejects.toThrow();
    expect(readdirSync(join(root, "import"))).toEqual([]);
  });
});

describe("runLibraryImport", () => {
  let root: string;
  let downloads: string;
  let library: string;
  let config: LibraryImportConfig;
  let torrents: Map<string, TorrentProgress>;
  let failGet: Error | null;
  const env = { ...process.env };

  const client: DownloadClient = {
    kind: "deluge",
    addTorrent: async () => ({ duplicate: false }),
    getTorrent: async (hash) => {
      if (failGet) throw failGet;
      return torrents.get(hash) ?? null;
    },
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bookgrab-import-"));
    downloads = join(root, "downloads");
    library = join(root, "grimmory");
    mkdirSync(downloads);
    process.env.IMPORT_QUEUE_FILE = join(root, "data", "import-queue.json");
    process.env.DOWNLOAD_CLIENT = "deluge";
    config = { targets: { ebook: library }, pathMap: null, pollIntervalMs: 0 };
    torrents = new Map();
    failGet = null;
  });
  afterEach(() => {
    process.env = { ...env };
  });

  const grab = (hash: string, name: string, category: "ebook" | "audiobook" = "ebook") => {
    torrents.set(hash, { hash, name, savePath: "/data/books", complete: false });
    return queueLibraryImport({ hash, name, category }, config);
  };
  const finish = (hash: string) => {
    const t = torrents.get(hash)!;
    writeFileSync(join(downloads, t.name), `content of ${t.name}`);
    torrents.set(hash, { ...t, complete: true });
  };

  it("only queues categories that have an import folder", () => {
    expect(grab("a", "a.epub")).toBe(true);
    expect(grab("b", "b.m4b", "audiobook")).toBe(false);
    expect(queueLibraryImport({ category: "ebook" }, config)).toBe(false); // no hash
    expect(loadImportJobs().map((j) => j.hash)).toEqual(["a"]);
  });

  it("waits until the download finishes, then copies it once (via the path map)", async () => {
    config.pathMap = { from: "/data/books", to: downloads };
    grab("a", "Dune.epub");

    expect(await runLibraryImport({ client, config })).toEqual({ checked: 1, copied: 0, failed: 0, waiting: 1 });
    expect(existsSync(join(library, "Dune.epub"))).toBe(false);

    finish("a");
    expect(await runLibraryImport({ client, config })).toEqual({ checked: 1, copied: 1, failed: 0, waiting: 0 });
    expect(readFileSync(join(library, "Dune.epub"), "utf8")).toBe("content of Dune.epub");
    expect(existsSync(join(downloads, "Dune.epub"))).toBe(true);
    expect(loadImportJobs()[0]).toMatchObject({ status: "copied", copiedTo: join(library, "Dune.epub") });

    // Nothing left to do; a re-grab of a copied torrent does not copy again.
    grab("a", "Dune.epub");
    expect(await runLibraryImport({ client, config })).toEqual({ checked: 0, copied: 0, failed: 0, waiting: 0 });
  });

  it("keeps waiting with a clear error when the finished file is not visible to BookGrab", async () => {
    grab("a", "Dune.epub");
    finish("a"); // written to `downloads`, but the client reports /data/books and there is no path map
    expect(await runLibraryImport({ client, config })).toMatchObject({ waiting: 1 });
    const [job] = loadImportJobs();
    expect(job).toMatchObject({ status: "waiting" });
    expect(job.status === "waiting" && job.lastError).toContain("DOWNLOAD_PATH_MAP");

    config.pathMap = { from: "/data/books", to: downloads };
    expect(await runLibraryImport({ client, config })).toMatchObject({ copied: 1 });
  });

  it("keeps waiting while the client is unreachable", async () => {
    grab("a", "Dune.epub");
    failGet = new Error("Could not reach Deluge.");
    expect(await runLibraryImport({ client, config })).toMatchObject({ waiting: 1 });
    expect(loadImportJobs()[0]).toMatchObject({ status: "waiting", lastError: "Could not reach Deluge." });
  });

  it("fails a job whose torrent was removed, and a re-grab retries it", async () => {
    grab("a", "Dune.epub");
    torrents.delete("a");
    expect(await runLibraryImport({ client, config })).toMatchObject({ failed: 1 });
    expect(loadImportJobs()[0]).toMatchObject({ status: "failed" });

    config.pathMap = { from: "/data/books", to: downloads };
    grab("a", "Dune.epub");
    finish("a");
    expect(await runLibraryImport({ client, config })).toMatchObject({ copied: 1 });
  });

  it("refuses torrent names that would escape the download folder", async () => {
    grab("a", "..");
    torrents.set("a", { ...torrents.get("a")!, complete: true });
    expect(await runLibraryImport({ client, config })).toMatchObject({ failed: 1 });
    expect(loadImportJobs()[0]).toMatchObject({ status: "failed", error: 'Refusing unsafe torrent name "..".' });
  });

  it("shares one in-flight run between concurrent callers", async () => {
    config.pathMap = { from: "/data/books", to: downloads };
    grab("a", "Dune.epub");
    finish("a");
    const [first, second] = await Promise.all([
      runLibraryImport({ client, config }),
      runLibraryImport({ client, config }),
    ]);
    expect(first).toBe(second);
    expect(first.copied).toBe(1);
  });

  it("persists the queue so a restart keeps waiting jobs", () => {
    grab("a", "Dune.epub");
    const saved = JSON.parse(readFileSync(process.env.IMPORT_QUEUE_FILE!, "utf8"));
    expect(saved).toEqual([expect.objectContaining({ hash: "a", status: "waiting", client: "deluge" })]);
  });
});
