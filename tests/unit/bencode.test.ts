import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import { BencodeError, identifyTorrent } from "@/lib/bencode";

const s = (v: string) => `${Buffer.byteLength(v)}:${v}`;

describe("identifyTorrent", () => {
  const info = `d${s("length")}i1024e${s("name")}${s("Dune.epub")}${s("piece length")}i16384e${s("pieces")}${s("x".repeat(20))}e`;
  const torrent = Buffer.from(`d${s("announce")}${s("http://t/a")}${s("info")}${info}${s("zz")}i1ee`, "latin1");

  it("hashes exactly the raw info dictionary and reads the name", () => {
    expect(identifyTorrent(torrent)).toEqual({
      infoHash: createHash("sha1").update(Buffer.from(info, "latin1")).digest("hex"),
      name: "Dune.epub",
    });
  });

  it("prefers name.utf-8 and keeps non-ASCII names intact", () => {
    const utf = `d${s("name")}${s("x")}${s("name.utf-8")}${s("Ålborg – bog")}e`;
    const t = Buffer.from(`d${s("info")}${utf}e`, "utf8");
    expect(identifyTorrent(t).name).toBe("Ålborg – bog");
  });

  it("rejects things that are not torrents", () => {
    for (const bad of ["<html>expired</html>", "", "d4:infoi1ee", `d${s("info")}de`, "d4:info", "l1:ae"]) {
      expect(() => identifyTorrent(Buffer.from(bad))).toThrow(BencodeError);
    }
  });

  it("rejects strings that run past the end", () => {
    expect(() => identifyTorrent(Buffer.from("d4:infod4:name99:abee"))).toThrow(BencodeError);
  });
});
