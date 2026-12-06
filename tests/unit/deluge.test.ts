import { existsSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDelugeClient,
  interpretTorrentStatus,
  isDelugeAuthError,
  isDelugeDuplicateError,
  pickHostId,
} from "@/lib/download-client/deluge";
import { AppError } from "@/lib/api-error";
import { startMockBackend } from "./mock-server";

describe("deluge helpers", () => {
  it("recognises auth and duplicate errors", () => {
    expect(isDelugeAuthError({ message: "Not authenticated", code: 1 })).toBe(true);
    expect(isDelugeAuthError({ message: "Unknown method", code: 2 })).toBe(false);
    expect(isDelugeAuthError(null)).toBe(false);
    expect(isDelugeDuplicateError({ message: "AddTorrentError: Torrent already in session (abc)." })).toBe(true);
    expect(isDelugeDuplicateError({ message: "Torrent already being added (abc)." })).toBe(true);
    expect(isDelugeDuplicateError({ message: "decoding filedump failed" })).toBe(false);
  });

  it("interprets torrent status", () => {
    expect(interpretTorrentStatus("ABC", {})).toBeNull();
    expect(interpretTorrentStatus("ABC", { name: "x", save_path: "/d", is_finished: false, progress: 42 })).toEqual({
      hash: "abc",
      name: "x",
      savePath: "/d",
      complete: false,
    });
    const done = { name: "x", save_path: "/data/completed", is_finished: true, state: "Seeding" };
    const moving = { move_completed: true, move_completed_path: "/data/completed/" };
    expect(interpretTorrentStatus("a", done)).toMatchObject({ complete: true });
    expect(interpretTorrentStatus("a", { ...done, ...moving })).toMatchObject({ complete: true });
    expect(interpretTorrentStatus("a", { ...done, move_completed: false, save_path: "/data/books" })).toMatchObject({
      complete: true,
    });
    // All bytes are there, but Deluge has not run its "finished" handler yet.
    expect(interpretTorrentStatus("a", { ...done, ...moving, is_finished: false, progress: 100 })).toMatchObject({
      complete: false,
    });
    // Finished, but still in the download folder or moving: not ready to copy.
    expect(interpretTorrentStatus("a", { ...done, ...moving, save_path: "/data/incomplete" })).toMatchObject({
      complete: false,
    });
    expect(interpretTorrentStatus("a", { ...done, ...moving, save_path: "/data/incomplete", state: "Moving" })).toMatchObject({
      complete: false,
    });
    expect(interpretTorrentStatus("a", { ...done, state: "Error" })).toMatchObject({ complete: false });
  });

  it("picks the configured or the first daemon", () => {
    const hosts = [["h1", "127.0.0.1", 58846, "localclient"], ["h2", "10.0.0.2", 58846, "x"]];
    expect(pickHostId(hosts)).toBe("h1");
    expect(pickHostId(hosts, "h2")).toBe("h2");
    expect(pickHostId(hosts, "nope")).toBeUndefined();
    expect(pickHostId([])).toBeUndefined();
    expect(pickHostId(null)).toBeUndefined();
  });
});

describe("Deluge client against the mock Web UI", () => {
  let mock: Awaited<ReturnType<typeof startMockBackend>>;
  let downloads: string;
  // Deluge's own "Download to" / "Move completed to" live under here.
  const delugeRoot = mkdtempSync(join(tmpdir(), "bookgrab-deluge-root-"));

  beforeAll(async () => {
    mock = await startMockBackend(4111, { MOCK_DELUGE_ROOT: delugeRoot });
  });
  afterAll(async () => {
    await mock.stop();
  });
  beforeEach(async () => {
    await mock.post("/__mock/reset");
    downloads = mkdtempSync(join(tmpdir(), "bookgrab-deluge-"));
  });

  const client = (password = "deluge") => createDelugeClient({ url: `${mock.origin}/deluge`, password });
  const link = (dl: string) => `${mock.origin}/tor/download.php/${dl}`;

  it("logs in, connects the daemon and adds the torrent file into the download dir", async () => {
    const result = await client().addTorrent(link("BOOK-1"), downloads);
    expect(result).toMatchObject({ duplicate: false, name: "BOOK-1.epub" });
    expect(result.hash).toMatch(/^[0-9a-f]{40}$/);

    const state = await mock.state();
    expect(state.delugeConnected).toBe(true);
    expect(state.added).toEqual([link("BOOK-1")]);
    expect(state.torrents).toEqual([
      expect.objectContaining({ client: "deluge", hash: result.hash, dir: downloads, complete: false }),
    ]);
  });

  it("reports a torrent Deluge already has as a duplicate with the same hash", async () => {
    const c = client();
    const first = await c.addTorrent(link("BOOK-2"), downloads);
    const second = await c.addTorrent(link("BOOK-2"), downloads);
    expect(second).toEqual({ duplicate: true, name: "BOOK-2.epub", hash: first.hash });
  });

  it("follows a torrent to completion", async () => {
    const c = client();
    const { hash } = await c.addTorrent(link("BOOK-3"), downloads);
    expect(await c.getTorrent(hash!)).toEqual({ hash, name: "BOOK-3.epub", savePath: downloads, complete: false });
    await mock.post("/__mock/complete", { hash });
    expect(await c.getTorrent(hash!)).toMatchObject({ complete: true });
    expect(existsSync(join(downloads, "BOOK-3.epub"))).toBe(true);
    expect(await c.getTorrent("0".repeat(40))).toBeNull();
  });

  it("leaves the folder to Deluge without a download dir, and waits out the move", async () => {
    const c = client();
    const { hash } = await c.addTorrent(link("BOOK-7"));
    const incomplete = join(delugeRoot, "incomplete");
    const completed = join(delugeRoot, "completed");
    expect((await mock.state()).torrents).toEqual([
      expect.objectContaining({ hash, dir: incomplete, moveCompleted: true, moveCompletedPath: completed }),
    ]);

    await mock.post("/__mock/complete", { hash, stage: "downloaded" });
    expect(await c.getTorrent(hash!)).toMatchObject({ savePath: incomplete, complete: false });
    await mock.post("/__mock/complete", { hash, stage: "moving" });
    expect(await c.getTorrent(hash!)).toMatchObject({ savePath: incomplete, complete: false });
    await mock.post("/__mock/complete", { hash });
    expect(await c.getTorrent(hash!)).toEqual({ hash, name: "BOOK-7.epub", savePath: completed, complete: true });
    expect(existsSync(join(completed, "BOOK-7.epub"))).toBe(true);
    expect(existsSync(join(incomplete, "BOOK-7.epub"))).toBe(false);
  });

  it("pins a torrent to the download dir override, past a global Move completed", async () => {
    const c = client();
    const { hash } = await c.addTorrent(link("BOOK-8"), downloads);
    expect((await mock.state()).torrents[0]).toMatchObject({ dir: downloads, moveCompleted: false });
    await mock.post("/__mock/complete", { hash });
    expect(await c.getTorrent(hash!)).toMatchObject({ savePath: downloads, complete: true });
  });

  it("logs in and reconnects again after Deluge restarts", async () => {
    const c = client();
    await c.addTorrent(link("BOOK-4"), downloads);
    await mock.post("/__mock/deluge/restart");
    expect(await c.addTorrent(link("BOOK-5"), downloads)).toMatchObject({ duplicate: false });
    expect((await mock.state()).added).toHaveLength(2);
  });

  it("explains a wrong password", async () => {
    const error = await client("nope").addTorrent(link("BOOK-6"), downloads).catch((e) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: "DOWNLOAD_CLIENT_UPSTREAM", message: "Deluge rejected the Web UI password." });
    expect(error.hint).toContain("DELUGE_PASSWORD");
  });

  it("surfaces Deluge refusing a torrent", async () => {
    const error = await client().addTorrent(link("fail-me"), downloads).catch((e) => e);
    expect(error).toMatchObject({ code: "DOWNLOAD_CLIENT_UPSTREAM" });
    expect(error.message).toContain("decoding filedump failed");
  });

  it("reports MAM serving something that is not a torrent", async () => {
    const error = await client().addTorrent(link("expired-link"), downloads).catch((e) => e);
    expect(error).toMatchObject({ code: "MAM_UPSTREAM", message: "MyAnonyMouse did not return a torrent file." });
    expect((await mock.state()).added).toHaveLength(0);
  });

  it("explains an unreachable Web UI", async () => {
    const c = createDelugeClient({ url: "http://127.0.0.1:1", password: "deluge" });
    const error = await c.getTorrent("abc").catch((e) => e);
    expect(error).toMatchObject({ code: "DOWNLOAD_CLIENT_UPSTREAM", message: "Could not reach Deluge." });
  });
});
