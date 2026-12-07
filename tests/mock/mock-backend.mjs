#!/usr/bin/env node
/**
 * Fake MyAnonyMouse + Transmission + Deluge backend for local development and CI.
 *
 * Deterministic by design: the same request always gets the same answer, so
 * e2e tests can assert exact counts and orderings. No network access needed.
 *
 *   node tests/mock/mock-backend.mjs            # listens on 127.0.0.1:4010
 *   MOCK_PORT=5000 node tests/mock/mock-backend.mjs
 *
 * Endpoints (mirroring the real services):
 *   POST /tor/js/loadSearchJSONbasic.php   MAM search (cookie mam_id must match MOCK_MAM_TOKEN)
 *   GET  /json/dynamicSeedbox.php          MAM keepalive (rotates the cookie like the real thing)
 *   GET  /tor/download.php/<dl>            MAM torrent download (a real, tiny bencoded .torrent)
 *   POST /transmission/rpc                 Transmission RPC with the 409 session-id handshake
 *                                          (torrent-add, torrent-get)
 *   POST /deluge/json                      Deluge Web UI JSON-RPC (password "deluge"): auth.login,
 *                                          web.connected/get_hosts/connect, core.add_torrent_file,
 *                                          core.get_torrent_status
 *   GET  /__mock/state                     Inspect added torrents / served gated requests
 *   POST /__mock/reset                     Forget added torrents and Deluge sessions
 *   POST /__mock/release                   Release requests whose query starts with "gated"
 *   POST /__mock/complete  { hash?, stage? } Finish downloads: writes each torrent's files into its
 *                                          download dir, moves Deluge torrents into "Move completed
 *                                          to" and reports them complete. stage "downloaded" | "moving"
 *                                          stops a Deluge torrent part-way
 *   POST /__mock/remove    { hash }        Drop a torrent, as if removed in the client
 *   POST /__mock/deluge/restart            Expire Deluge sessions and disconnect the daemon
 *
 * Query behaviours (case-insensitive, after MAM-style sanitising):
 *   "project hail mary"  → the 20-row fixture (8 languages, both categories)
 *   "dune"               → 338 generated rows across 17 pages (English only)
 *   "nothing here"       → zero results
 *   "slow …"             → answered after 1500 ms (loading-state checks)
 *   "gated …"            → held until POST /__mock/release (race checks)
 *   "boom …"             → HTTP 500 from MAM
 *   anything else        → 7 generated rows seeded from the query
 *
 * Torrent behaviours: a torrent added twice reports a duplicate; a download
 * link containing "fail" is refused by the client (Transmission: "unrecognized
 * info"; Deluge: "decoding filedump failed"); a link containing "expired" makes
 * MAM serve an HTML page instead of a torrent.
 */
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_DELUGE_DIRS } from "./env.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MOCK_PORT ?? 4010);
const HOST = process.env.MOCK_HOST ?? "127.0.0.1";
const TOKEN = process.env.MOCK_MAM_TOKEN ?? "mock-token";
const PER_PAGE = 20;
/**
 * The mock Deluge's own folders, like a Deluge shared with Radarr/Sonarr:
 * "Download to" <root>/incomplete, "Move completed to" <root>/completed.
 */
const DELUGE_ROOT = process.env.MOCK_DELUGE_ROOT ?? E2E_DELUGE_DIRS.downloads;
const DELUGE_DEFAULTS = {
  downloadLocation: join(DELUGE_ROOT, "incomplete"),
  moveCompleted: true,
  moveCompletedPath: join(DELUGE_ROOT, "completed"),
};

const fixture = (name) => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));
const PHM = fixture("mam-search-project-hail-mary.json");
const DUNE_PAGE = fixture("mam-search-dune-page0.json");

// ---------------------------------------------------------------------------
// Datasets
// ---------------------------------------------------------------------------
const hash = (s) => {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h;
};

/** Expand the 20-row Dune page into 338 deterministic English rows. */
function buildDune() {
  const rows = [];
  for (let i = 0; i < 338; i++) {
    const base = DUNE_PAGE.data[i % DUNE_PAGE.data.length];
    const seeders = Math.max(0, 900 - i * 3 + (hash(`s${i}`) % 7));
    const sizeMiB = 50 + ((hash(`z${i}`) % 2000) / 10);
    rows.push({
      ...base,
      id: String(9_000_000 + i),
      title: i < DUNE_PAGE.data.length ? base.title : `${base.title} (edition ${i})`,
      seeders: String(seeders),
      leechers: String(hash(`l${i}`) % 5),
      times_completed: String(seeders * 3),
      size: sizeMiB >= 1024 ? `${(sizeMiB / 1024).toFixed(1)} GiB` : `${sizeMiB.toFixed(1)} MiB`,
      added: `20${String(10 + (i % 16)).padStart(2, "0")}-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")} 12:00:00`,
      dl: `FIXTURE-DL-${9_000_000 + i}`,
      language: "1",
      lang_code: "ENG",
    });
  }
  return rows;
}
const DUNE = buildDune();

function buildGeneric(query) {
  const seed = hash(query);
  return Array.from({ length: 7 }, (_, i) => {
    const base = PHM.data[(seed + i) % PHM.data.length];
    return {
      ...base,
      id: String(8_000_000 + ((seed + i) % 100000)),
      title: `${query} ${i + 1}`,
      seeders: String(500 - i * 40),
      dl: `FIXTURE-DL-${query.replace(/\s+/g, "-")}-${i}`,
      language: "1",
      lang_code: "ENG",
    };
  });
}

const sanitize = (q) => String(q ?? "").replace(/[?!*"()|@~^$<>=]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

const SIZE_UNITS = { KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3 };
const sizeBytes = (s) => {
  const m = String(s).match(/^([\d.,]+)\s*([KMG]iB)$/i);
  return m ? parseFloat(m[1].replace(/,/g, "")) * SIZE_UNITS[m[2].toUpperCase()] : 0;
};

function sortRows(rows, sortType) {
  const copy = [...rows];
  switch (sortType) {
    case "date":
      return copy.sort((a, b) => b.added.localeCompare(a.added));
    case "size":
      return copy.sort((a, b) => sizeBytes(b.size) - sizeBytes(a.size));
    case "name":
      return copy.sort((a, b) => a.title.localeCompare(b.title));
    case "times_completed":
      return copy.sort((a, b) => Number(b.times_completed) - Number(a.times_completed));
    default:
      return copy.sort((a, b) => Number(b.seeders) - Number(a.seeders));
  }
}

function datasetFor(query) {
  const q = sanitize(query).replace(/^(slow|gated|boom)\s+/, "");
  if (q === "project hail mary") return PHM.data;
  if (q === "dune") return DUNE;
  if (q === "nothing here") return [];
  return buildGeneric(q);
}

// ---------------------------------------------------------------------------
// Torrent files
// ---------------------------------------------------------------------------
const bstr = (value) => {
  const buf = Buffer.from(value, "utf8");
  return Buffer.concat([Buffer.from(`${buf.length}:`), buf]);
};

/**
 * Files inside a folder torrent: a `dl` containing "folder" is a folder with
 * the book in two formats plus the extras real releases carry. Others are a
 * single `<dl>.epub`, so this returns null.
 */
const folderFiles = (dl) =>
  dl.includes("folder") ? [`${dl}.epub`, `${dl}.pdf`, "cover.jpg", `${dl}.nfo`, "extras/notes.txt"] : null;

/** A minimal .torrent for a MAM `dl` id. Info keys are sorted, as bencode requires. */
function buildTorrent(dl) {
  const files = folderFiles(dl);
  const name = files ? dl : `${dl}.epub`;
  const fileList = files
    ? Buffer.concat([
        bstr("files"),
        Buffer.from("l"),
        ...files.map((path) =>
          Buffer.concat([
            Buffer.from("d"),
            bstr("length"), Buffer.from("i1024e"),
            bstr("path"), Buffer.from("l"), ...path.split("/").map(bstr), Buffer.from("e"),
            Buffer.from("e"),
          ]),
        ),
        Buffer.from("e"),
      ])
    : Buffer.concat([bstr("length"), Buffer.from("i1024e")]);
  const info = Buffer.concat([
    Buffer.from("d"),
    fileList,
    bstr("name"), bstr(name),
    bstr("piece length"), Buffer.from("i16384e"),
    bstr("pieces"), Buffer.from("20:"), createHash("sha1").update(dl).digest(),
    Buffer.from("e"),
  ]);
  const file = Buffer.concat([
    Buffer.from("d"), bstr("announce"), bstr("http://127.0.0.1/announce"), bstr("info"), info, Buffer.from("e"),
  ]);
  return { file, name, hash: createHash("sha1").update(info).digest("hex") };
}

/** Recover the info-hash from a torrent this mock built (info is always the last key). */
function hashOfMockTorrent(file) {
  const start = file.indexOf("4:info") + "4:info".length;
  return createHash("sha1").update(file.subarray(start, file.length - 1)).digest("hex");
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
/** Download links added, in order, across both clients (for assertions). */
const added = new Set();
/**
 * hash → { client, hash, name, files, dir, complete, source } plus, for
 * Deluge, { phase, moveCompleted, moveCompletedPath }. `phase` walks
 * downloading → downloaded (100 %, not yet "finished") → moving → done.
 */
const torrents = new Map();
/** hash → download link, for torrents MAM has served. */
const served = new Map();
const delugeSessions = new Set();
let delugeConnected = false;
let delugeSessionCounter = 0;
let gated = [];
let servedGated = 0;
let searchCalls = 0;

const json = (res, status, body, headers = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...headers });
  res.end(text);
};

const readBody = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });

const cookieToken = (req) => {
  const m = String(req.headers.cookie ?? "").match(/(?:^|;\s*)mam_id=([^;]+)/);
  return m ? m[1] : undefined;
};

const rotate = (token) => {
  const m = token.match(/^(.*?)(?:-r(\d+))?$/);
  return `${m[1]}-r${Number(m[2] ?? 0) + 1}`;
};
const sameSession = (token) => token !== undefined && token.replace(/-r\d+$/, "") === TOKEN;

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------
async function handleSearch(req, res) {
  searchCalls++;
  if (!sameSession(cookieToken(req))) {
    res.writeHead(403, { "Content-Type": "text/html" });
    return res.end("<html>Forbidden</html>");
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: "bad json" });
  }
  const tor = payload.tor ?? {};
  const rawQuery = String(tor.text ?? "");
  const q = sanitize(rawQuery);

  if (q.startsWith("boom")) return json(res, 500, { error: "MAM exploded" });

  let rows = datasetFor(rawQuery);
  if (Array.isArray(tor.browse_lang) && tor.browse_lang.length) {
    rows = rows.filter((r) => tor.browse_lang.includes(String(r.language)));
  }
  if (Array.isArray(tor.main_cat) && tor.main_cat.length) {
    rows = rows.filter((r) => tor.main_cat.includes(String(r.main_cat)));
  }
  rows = sortRows(rows, tor.sortType);
  const start = Number(tor.startNumber ?? 0);
  const page = rows.slice(start, start + PER_PAGE);
  const body = { perpage: PER_PAGE, start, data: page, total: page.length, found: rows.length };

  const send = () => json(res, 200, body);
  if (q.startsWith("slow")) return setTimeout(send, 1500);
  if (q.startsWith("gated")) {
    gated.push(() => {
      servedGated++;
      send();
    });
    return;
  }
  send();
}

function handleSeedbox(req, res) {
  const token = cookieToken(req);
  if (token === "wrong-type") return json(res, 200, { Success: false, msg: "Incorrect session type" });
  if (!sameSession(token)) return json(res, 403, { Success: false, msg: "Invalid session" });
  json(res, 200, { Success: true, msg: "No change" }, { "Set-Cookie": `mam_id=${rotate(token)}; Path=/; Max-Age=1296000` });
}

async function handleTransmission(req, res) {
  if (req.headers["x-transmission-session-id"] !== "mock-session") {
    res.writeHead(409, { "X-Transmission-Session-Id": "mock-session" });
    return res.end();
  }
  let body = {};
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { result: "bad json" });
  }
  if (body.method === "torrent-get") {
    const ids = body.arguments?.ids ?? [];
    const list = ids
      .map((id) => torrents.get(String(id).toLowerCase()))
      .filter((t) => t && t.client === "transmission")
      .map((t) => ({
        hashString: t.hash,
        name: t.name,
        downloadDir: t.dir,
        percentDone: t.complete ? 1 : 0.5,
        leftUntilDone: t.complete ? 0 : 512,
      }));
    return json(res, 200, { result: "success", arguments: { torrents: list } });
  }
  if (body.method !== "torrent-add") return json(res, 200, { result: "method not recognized" });
  const filename = String(body.arguments?.filename ?? "");
  if (filename.includes("fail")) return json(res, 200, { result: "unrecognized info" });
  const torrentHash = hash(filename).toString(16).padStart(8, "0");
  const info = { id: added.size + 1, name: filename.split("/").pop(), hashString: torrentHash };
  if (added.has(filename)) return json(res, 200, { result: "success", arguments: { "torrent-duplicate": info } });
  added.add(filename);
  torrents.set(torrentHash, {
    client: "transmission",
    hash: torrentHash,
    name: info.name,
    files: null,
    dir: String(body.arguments?.["download-dir"] ?? ""),
    complete: false,
    source: filename,
  });
  json(res, 200, { result: "success", arguments: { "torrent-added": info } });
}

function handleTorrentDownload(req, res, url) {
  const dl = decodeURIComponent(url.pathname.slice("/tor/download.php/".length));
  if (!dl || dl.includes("expired")) {
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end("<html>This download link has expired</html>");
  }
  const torrent = buildTorrent(dl);
  served.set(torrent.hash, `http://${req.headers.host}${url.pathname}`);
  res.writeHead(200, {
    "Content-Type": "application/x-bittorrent",
    "Content-Length": torrent.file.length,
  });
  res.end(torrent.file);
}

const DELUGE_PASSWORD = "deluge";
const DELUGE_HOST = ["mock-daemon-0001", "127.0.0.1", 58846, "localclient"];

async function handleDeluge(req, res) {
  let body = {};
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: "bad json" });
  }
  const { method, params = [], id = null } = body;
  const ok = (result, headers) => json(res, 200, { result, error: null, id }, headers);
  const fail = (message, code) => json(res, 200, { result: null, error: { message, code }, id });

  if (method === "auth.login") {
    if (params[0] !== DELUGE_PASSWORD) return ok(false);
    const session = `mock-deluge-${++delugeSessionCounter}`;
    delugeSessions.add(session);
    return ok(true, { "Set-Cookie": `_session_id=${session}; Path=/json` });
  }

  const cookie = String(req.headers.cookie ?? "").match(/(?:^|;\s*)_session_id=([^;]+)/)?.[1];
  if (!cookie || !delugeSessions.has(cookie)) return fail("Not authenticated", 1);

  switch (method) {
    case "web.connected":
      return ok(delugeConnected);
    case "web.get_hosts":
      return ok([DELUGE_HOST]);
    case "web.connect":
      if (params[0] !== DELUGE_HOST[0]) return fail("Unknown host", 3);
      delugeConnected = true;
      return ok(["core.add_torrent_file", "core.get_torrent_status"]);
  }

  // core.* methods only exist while the Web UI is connected to a daemon.
  if (!delugeConnected || !String(method).startsWith("core.")) return fail("Unknown method", 2);

  if (method === "core.add_torrent_file") {
    const [filename, filedump, options = {}] = params;
    const file = Buffer.from(String(filedump ?? ""), "base64");
    const torrentHash = hashOfMockTorrent(file);
    const source = served.get(torrentHash) ?? String(filename);
    const name = String(filename).replace(/\.torrent$/, "");
    if (source.includes("fail")) {
      return fail("AddTorrentError: Unable to add torrent, decoding filedump failed", 3);
    }
    if (torrents.has(torrentHash)) return fail(`AddTorrentError: Torrent already in session (${torrentHash}).`, 3);
    added.add(source);
    torrents.set(torrentHash, {
      client: "deluge",
      hash: torrentHash,
      name,
      files: folderFiles(name),
      // Options the add leaves out fall back to Deluge's defaults, as in Deluge.
      dir: String(options.download_location ?? DELUGE_DEFAULTS.downloadLocation),
      moveCompleted: typeof options.move_completed === "boolean" ? options.move_completed : DELUGE_DEFAULTS.moveCompleted,
      moveCompletedPath: String(options.move_completed_path ?? DELUGE_DEFAULTS.moveCompletedPath),
      phase: "downloading",
      complete: false,
      source,
    });
    return ok(torrentHash);
  }

  if (method === "core.get_torrent_status") {
    const t = torrents.get(String(params[0]).toLowerCase());
    if (!t || t.client !== "deluge") return ok({});
    // Mirrors Deluge 2: progress hits 100 before the finished alert sets
    // is_finished and starts the move; save_path changes only once moved.
    return ok({
      name: t.name,
      save_path: t.dir,
      progress: t.phase === "downloading" ? 50 : 100,
      is_finished: t.phase === "moving" || t.phase === "done",
      state: { downloading: "Downloading", downloaded: "Seeding", moving: "Moving", done: "Seeding" }[t.phase],
      move_completed: t.moveCompleted,
      move_completed_path: t.moveCompletedPath,
    });
  }

  return fail("Unknown method", 2);
}

/** Write a torrent's payload into its download dir, as the client would. */
function writePayload(t) {
  if (!t.files) {
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(join(t.dir, t.name), `mock book: ${t.name}\n`);
    return;
  }
  for (const path of t.files) {
    const file = join(t.dir, t.name, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `mock file: ${path}\n`);
  }
}

/**
 * Finish downloads the way a real client would. `stage` stops a Deluge torrent
 * part-way: "downloaded" (all bytes, not yet finished), "moving" (finished,
 * files still in the old folder). Without it, torrents run to the end, moving
 * into "Move completed to" when that is on.
 */
function completeTorrents(onlyHash, stage) {
  const completed = [];
  for (const t of torrents.values()) {
    if (t.complete || (onlyHash && t.hash !== onlyHash)) continue;
    if (t.client === "transmission") {
      writePayload(t);
      t.complete = true;
      completed.push(t.hash);
      continue;
    }
    if (t.phase === "downloading") {
      writePayload(t);
      t.phase = "downloaded";
    }
    if (stage === "downloaded") continue;
    if (t.moveCompleted && t.dir !== t.moveCompletedPath) {
      t.phase = "moving";
      if (stage === "moving") continue;
      mkdirSync(t.moveCompletedPath, { recursive: true });
      renameSync(join(t.dir, t.name), join(t.moveCompletedPath, t.name));
      t.dir = t.moveCompletedPath;
    }
    t.phase = "done";
    t.complete = true;
    completed.push(t.hash);
  }
  return completed;
}

const readJson = async (req) => {
  try {
    return JSON.parse((await readBody(req)) || "{}");
  } catch {
    return {};
  }
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === "POST" && url.pathname === "/tor/js/loadSearchJSONbasic.php") return await handleSearch(req, res);
    if (url.pathname === "/json/dynamicSeedbox.php") return handleSeedbox(req, res);
    if (req.method === "POST" && url.pathname === "/transmission/rpc") return await handleTransmission(req, res);
    if (req.method === "GET" && url.pathname.startsWith("/tor/download.php/")) return handleTorrentDownload(req, res, url);
    if (req.method === "POST" && url.pathname === "/deluge/json") return await handleDeluge(req, res);
    if (url.pathname === "/__mock/state") {
      return json(res, 200, {
        added: [...added],
        torrents: [...torrents.values()],
        delugeConnected,
        gatedPending: gated.length,
        servedGated,
        searchCalls,
      });
    }
    if (req.method === "POST" && url.pathname === "/__mock/complete") {
      const { hash: onlyHash, stage } = await readJson(req);
      return json(res, 200, {
        completed: completeTorrents(onlyHash ? String(onlyHash).toLowerCase() : undefined, stage),
      });
    }
    if (req.method === "POST" && url.pathname === "/__mock/remove") {
      const { hash: target } = await readJson(req);
      return json(res, 200, { removed: torrents.delete(String(target ?? "").toLowerCase()) });
    }
    if (req.method === "POST" && url.pathname === "/__mock/deluge/restart") {
      delugeSessions.clear();
      delugeConnected = false;
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/__mock/reset") {
      added.clear();
      torrents.clear();
      served.clear();
      delugeSessions.clear();
      delugeConnected = false;
      gated = [];
      servedGated = 0;
      searchCalls = 0;
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/__mock/release") {
      const pending = gated;
      gated = [];
      pending.forEach((fn) => fn());
      return json(res, 200, { released: pending.length });
    }
    if (url.pathname === "/health") return json(res, 200, { ok: true });
    json(res, 404, { error: "not found", path: url.pathname });
  } catch (error) {
    json(res, 500, { error: String(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-backend] MAM + Transmission + Deluge mock listening on http://${HOST}:${PORT} (token: ${TOKEN})`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
