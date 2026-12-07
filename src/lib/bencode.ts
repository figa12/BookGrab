import { createHash } from "crypto";

/**
 * Just enough bencode to identify a .torrent file: its info-hash (SHA-1 of the
 * raw bencoded `info` dictionary) and its name. Pure and dependency-free.
 */

export interface TorrentIdentity {
  /** Lower-case hex SHA-1 of the bencoded info dictionary, as clients report it. */
  infoHash: string;
  /** Top-level file or folder name the client will create on disk. */
  name: string;
}

export class BencodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BencodeError";
  }
}

type BValue = number | Buffer | BValue[] | Map<string, BValue>;

const MAX_DEPTH = 64;
const CH_D = 0x64; // d
const CH_L = 0x6c; // l
const CH_I = 0x69; // i
const CH_E = 0x65; // e
const CH_COLON = 0x3a; // :

interface Decoded {
  value: BValue;
  end: number;
}

function decodeAt(buf: Buffer, pos: number, depth: number, onTopKey?: (key: string, start: number, end: number) => void): Decoded {
  if (depth > MAX_DEPTH) throw new BencodeError("nesting too deep");
  if (pos >= buf.length) throw new BencodeError("unexpected end of data");
  const c = buf[pos];

  if (c === CH_I) {
    const end = buf.indexOf(CH_E, pos + 1);
    if (end < 0) throw new BencodeError("unterminated integer");
    const text = buf.toString("latin1", pos + 1, end);
    if (!/^-?\d+$/.test(text)) throw new BencodeError("invalid integer");
    return { value: Number(text), end: end + 1 };
  }

  if (c === CH_L) {
    const list: BValue[] = [];
    let p = pos + 1;
    while (buf[p] !== CH_E) {
      if (p >= buf.length) throw new BencodeError("unterminated list");
      const item = decodeAt(buf, p, depth + 1);
      list.push(item.value);
      p = item.end;
    }
    return { value: list, end: p + 1 };
  }

  if (c === CH_D) {
    const dict = new Map<string, BValue>();
    let p = pos + 1;
    while (buf[p] !== CH_E) {
      if (p >= buf.length) throw new BencodeError("unterminated dictionary");
      const key = decodeAt(buf, p, depth + 1);
      if (!Buffer.isBuffer(key.value)) throw new BencodeError("dictionary key is not a string");
      const keyText = key.value.toString("latin1");
      const valueStart = key.end;
      const item = decodeAt(buf, valueStart, depth + 1);
      onTopKey?.(keyText, valueStart, item.end);
      dict.set(keyText, item.value);
      p = item.end;
    }
    return { value: dict, end: p + 1 };
  }

  if (c >= 0x30 && c <= 0x39) {
    const colon = buf.indexOf(CH_COLON, pos);
    if (colon < 0) throw new BencodeError("unterminated string length");
    const lengthText = buf.toString("latin1", pos, colon);
    if (!/^\d+$/.test(lengthText)) throw new BencodeError("invalid string length");
    const length = Number(lengthText);
    const start = colon + 1;
    const end = start + length;
    if (end > buf.length) throw new BencodeError("string runs past end of data");
    return { value: buf.subarray(start, end), end };
  }

  throw new BencodeError(`unexpected byte 0x${c.toString(16)} at ${pos}`);
}

/** Identify a .torrent file. Throws BencodeError when it is not one. */
export function identifyTorrent(buf: Buffer): TorrentIdentity {
  if (buf.length === 0 || buf[0] !== CH_D) throw new BencodeError("not a bencoded dictionary");

  let infoRange: [number, number] | undefined;
  const top = decodeAt(buf, 0, 0, (key, start, end) => {
    if (key === "info") infoRange = [start, end];
  });
  if (!(top.value instanceof Map)) throw new BencodeError("not a bencoded dictionary");

  const info = top.value.get("info");
  if (!infoRange || !(info instanceof Map)) throw new BencodeError("missing info dictionary");

  const rawName = info.get("name.utf-8") ?? info.get("name");
  if (!Buffer.isBuffer(rawName) || rawName.length === 0) throw new BencodeError("missing name");

  const infoHash = createHash("sha1").update(buf.subarray(infoRange[0], infoRange[1])).digest("hex");
  return { infoHash, name: rawName.toString("utf8") };
}
