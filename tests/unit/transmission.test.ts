import { describe, expect, it } from "vitest";
import { interpretTorrentAdd, interpretTorrentGet } from "@/lib/download-client/transmission";
import { isAllowedTorrentUrl, parseDownloadClientKind } from "@/lib/download-client";
import { AppError } from "@/lib/api-error";

describe("interpretTorrentAdd", () => {
  it("recognises a fresh add", () => {
    expect(
      interpretTorrentAdd({ result: "success", arguments: { "torrent-added": { id: 1, name: "x", hashString: "ABC" } } }),
    ).toEqual({ duplicate: false, name: "x", hash: "abc" });
  });
  it("recognises a duplicate", () => {
    expect(
      interpretTorrentAdd({ result: "success", arguments: { "torrent-duplicate": { id: 1, name: "x" } } }),
    ).toEqual({ duplicate: true, name: "x" });
  });
  it("throws a typed error on failure", () => {
    expect(() => interpretTorrentAdd({ result: "unrecognized info" })).toThrowError(AppError);
    try {
      interpretTorrentAdd({ result: "unrecognized info" });
    } catch (e) {
      expect((e as AppError).code).toBe("DOWNLOAD_CLIENT_UPSTREAM");
      expect((e as AppError).message).toContain("unrecognized info");
    }
  });
});

describe("interpretTorrentGet", () => {
  const torrent = { hashString: "ABC", name: "Dune.epub", downloadDir: "/data/books" };
  it("reports progress and completion", () => {
    expect(
      interpretTorrentGet({ result: "success", arguments: { torrents: [{ ...torrent, percentDone: 0.4, leftUntilDone: 10 }] } }),
    ).toEqual({ hash: "abc", name: "Dune.epub", savePath: "/data/books", complete: false });
    expect(
      interpretTorrentGet({ result: "success", arguments: { torrents: [{ ...torrent, percentDone: 1, leftUntilDone: 0 }] } }),
    ).toMatchObject({ complete: true });
  });
  it("returns null for an unknown torrent", () => {
    expect(interpretTorrentGet({ result: "success", arguments: { torrents: [] } })).toBeNull();
  });
});

describe("isAllowedTorrentUrl", () => {
  const base = "https://www.myanonamouse.net";
  it("accepts MAM download links", () => {
    expect(isAllowedTorrentUrl(`${base}/tor/download.php/abc?tid=1`, base)).toBe(true);
  });
  it("rejects other hosts, paths and garbage", () => {
    expect(isAllowedTorrentUrl("https://evil.test/tor/download.php/abc", base)).toBe(false);
    expect(isAllowedTorrentUrl(`${base}/t/123`, base)).toBe(false);
    expect(isAllowedTorrentUrl("not a url", base)).toBe(false);
    expect(isAllowedTorrentUrl("magnet:?xt=urn:btih:abc", base)).toBe(false);
  });
  it("follows the configured base (mock backend)", () => {
    expect(isAllowedTorrentUrl("http://127.0.0.1:4010/tor/download.php/x", "http://127.0.0.1:4010")).toBe(true);
  });
});

describe("parseDownloadClientKind", () => {
  it("defaults to transmission and accepts deluge in any case", () => {
    expect(parseDownloadClientKind(undefined)).toBe("transmission");
    expect(parseDownloadClientKind("")).toBe("transmission");
    expect(parseDownloadClientKind(" Deluge ")).toBe("deluge");
    expect(parseDownloadClientKind("qbittorrent")).toBeNull();
  });
});
