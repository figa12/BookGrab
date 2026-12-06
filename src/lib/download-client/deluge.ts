import { AppError } from "../api-error";
import { BencodeError, identifyTorrent } from "../bencode";
import type { AddTorrentResult, DownloadClient, TorrentProgress } from "./types";

/**
 * Deluge client over the Web UI's JSON-RPC API (`POST <DELUGE_URL>/json`),
 * the same API the *arr apps use. This works with binhex/arch-delugevpn on
 * port 8112.
 *
 * Unlike Transmission, BookGrab downloads the .torrent from MAM itself and
 * uploads the file to Deluge. Deluge's own traffic goes through the VPN
 * tunnel, where MAM may rate-limit or block the exit IP. Fetching here also
 * gives us the info-hash up front, so duplicates and completion can be
 * tracked by hash.
 *
 * The Web UI session cookie is cached and re-established on "Not
 * authenticated". The Web UI is re-connected to the daemon whenever it
 * reports itself disconnected (binhex restarts deluged when the VPN reconnects).
 */

export interface DelugeOptions {
  /** Web UI origin, e.g. http://192.168.1.10:8112 (no trailing /json). */
  url: string;
  password: string;
  /** Optional daemon host id from web.get_hosts; defaults to the first host. */
  hostId?: string;
}

interface DelugeRpcError {
  message?: string;
  code?: number;
}

export interface DelugeRpcResponse<T = unknown> {
  id?: number;
  result: T;
  error: DelugeRpcError | null;
}

const MAX_TORRENT_BYTES = 10 * 1024 * 1024;
const AUTH_ERROR_CODE = 1;

const samePath = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** True when Deluge rejected a call because the Web UI session is missing or expired. */
export function isDelugeAuthError(error: DelugeRpcError | null | undefined): boolean {
  if (!error) return false;
  return error.code === AUTH_ERROR_CODE || /not authenticated/i.test(error.message ?? "");
}

/** True when Deluge refused an add because it already has the torrent. */
export function isDelugeDuplicateError(error: DelugeRpcError | null | undefined): boolean {
  return /already (in session|being added)/i.test(error?.message ?? "");
}

/**
 * Interpret a core.get_torrent_status result. Pure, so it is unit-testable.
 *
 * Deluge 2 reaches progress 100 before its "finished" handler sets is_finished
 * and starts the "Move completed to" move; save_path only changes once the
 * move is done. So a torrent is complete only when it is finished, not
 * "Moving", and (when set to move) already in move_completed_path. Copying any
 * earlier could read files Deluge is about to move away.
 */
export function interpretTorrentStatus(
  hash: string,
  status: Record<string, unknown> | null | undefined,
): TorrentProgress | null {
  if (!status || typeof status.name !== "string" || typeof status.save_path !== "string") {
    return null;
  }
  const settled =
    status.move_completed !== true ||
    typeof status.move_completed_path !== "string" ||
    samePath(status.save_path, status.move_completed_path);
  return {
    hash: hash.toLowerCase(),
    name: status.name,
    savePath: status.save_path,
    complete: status.is_finished === true && status.state !== "Moving" && status.state !== "Error" && settled,
  };
}

/** Pick the daemon to connect to from a web.get_hosts result. */
export function pickHostId(hosts: unknown, preferred?: string): string | undefined {
  if (!Array.isArray(hosts)) return undefined;
  const ids = hosts
    .map((host) => (Array.isArray(host) && typeof host[0] === "string" ? host[0] : undefined))
    .filter((id): id is string => Boolean(id));
  if (preferred) return ids.includes(preferred) ? preferred : undefined;
  return ids[0];
}

export function createDelugeClient(options: DelugeOptions): DownloadClient {
  const endpoint = `${options.url.replace(/\/+$/, "")}/json`;
  let cookie: string | undefined;
  let requestId = 0;

  async function request<T>(method: string, params: unknown[]): Promise<DelugeRpcResponse<T>> {
    const body = JSON.stringify({ method, params, id: ++requestId });
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "Content-Length": Buffer.byteLength(body).toString(),
    };
    if (cookie) headers.Cookie = cookie;

    let response: Response;
    try {
      response = await fetch(endpoint, { method: "POST", headers, body, cache: "no-store" });
    } catch (error) {
      throw new AppError("DOWNLOAD_CLIENT_UPSTREAM", "Could not reach Deluge.", {
        cause: error,
        hint: "Check DELUGE_URL (the Web UI address, e.g. http://192.168.1.10:8112) and that the Web UI allows this host (LAN_NETWORK).",
      });
    }
    if (!response.ok) {
      throw new AppError(
        "DOWNLOAD_CLIENT_UPSTREAM",
        `Deluge returned ${response.status} ${response.statusText}`.trim(),
      );
    }

    for (const setCookie of response.headers.getSetCookie()) {
      const match = setCookie.match(/(?:^|;\s*)(_session_id=[^;]+)/);
      if (match) cookie = match[1];
    }

    try {
      return (await response.json()) as DelugeRpcResponse<T>;
    } catch (error) {
      throw new AppError("DOWNLOAD_CLIENT_UPSTREAM", "Deluge returned a response that is not JSON.", {
        cause: error,
        hint: "Check that DELUGE_URL points at the Deluge Web UI.",
      });
    }
  }

  async function login(): Promise<void> {
    cookie = undefined;
    const body = await request<boolean>("auth.login", [options.password]);
    if (body.error || body.result !== true || !cookie) {
      cookie = undefined;
      throw new AppError("DOWNLOAD_CLIENT_UPSTREAM", "Deluge rejected the Web UI password.", {
        hint: "Check DELUGE_PASSWORD (the Deluge Web UI password).",
      });
    }
  }

  /** Call a method with a valid Web UI session, logging in again once if it expired. */
  async function call<T>(method: string, params: unknown[]): Promise<DelugeRpcResponse<T>> {
    if (!cookie) await login();
    let body = await request<T>(method, params);
    if (isDelugeAuthError(body.error)) {
      await login();
      body = await request<T>(method, params);
    }
    return body;
  }

  function fail(action: string, error: DelugeRpcError | null): never {
    throw new AppError(
      "DOWNLOAD_CLIENT_UPSTREAM",
      `Deluge could not ${action}: ${error?.message ?? "unknown error"}`,
    );
  }

  async function ensureConnected(): Promise<void> {
    const connected = await call<boolean>("web.connected", []);
    if (connected.error) fail("report its connection", connected.error);
    if (connected.result === true) return;

    const hosts = await call<unknown>("web.get_hosts", []);
    if (hosts.error) fail("list its daemons", hosts.error);
    const hostId = pickHostId(hosts.result, options.hostId);
    if (!hostId) {
      throw new AppError("DOWNLOAD_CLIENT_UPSTREAM", "The Deluge Web UI is not connected to a daemon.", {
        hint: options.hostId
          ? "DELUGE_HOST_ID does not match any host in the Web UI's Connection Manager."
          : "Add the daemon in the Web UI's Connection Manager.",
      });
    }
    const connect = await call<unknown>("web.connect", [hostId]);
    if (connect.error) fail("connect to its daemon", connect.error);
  }

  return {
    kind: "deluge",

    async addTorrent(torrentUrl, downloadDir): Promise<AddTorrentResult> {
      const file = await fetchTorrentFile(torrentUrl);
      let identity;
      try {
        identity = identifyTorrent(file);
      } catch (error) {
        if (!(error instanceof BencodeError)) throw error;
        throw new AppError("MAM_UPSTREAM", "MyAnonyMouse did not return a torrent file.", {
          cause: error,
          hint: "The download link may have expired; search again and retry.",
        });
      }

      await ensureConnected();
      const body = await call<string | null>("core.add_torrent_file", [
        `${identity.name}.torrent`,
        file.toString("base64"),
        // Without a downloadDir, Deluge's own "Download to" and "Move completed
        // to" apply, as for Radarr/Sonarr. A downloadDir pins the torrent there:
        // move_completed: false keeps a global "Move completed to" from moving it.
        downloadDir
          ? { download_location: downloadDir, move_completed: false, add_paused: false }
          : { add_paused: false },
      ]);

      if (isDelugeDuplicateError(body.error)) {
        return { duplicate: true, name: identity.name, hash: identity.infoHash };
      }
      if (body.error) fail("add the torrent", body.error);
      return {
        duplicate: false,
        name: identity.name,
        hash: (typeof body.result === "string" ? body.result : identity.infoHash).toLowerCase(),
      };
    },

    async getTorrent(hash) {
      await ensureConnected();
      const body = await call<Record<string, unknown>>("core.get_torrent_status", [
        hash,
        ["name", "save_path", "is_finished", "state", "move_completed", "move_completed_path"],
      ]);
      if (body.error) fail("report the torrent", body.error);
      return interpretTorrentStatus(hash, body.result);
    },
  };
}

/** Download a .torrent from MAM. MAM download links carry their own auth. */
async function fetchTorrentFile(torrentUrl: string): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(torrentUrl, { cache: "no-store", redirect: "follow" });
  } catch (error) {
    throw new AppError("MAM_UPSTREAM", "Could not download the torrent from MyAnonyMouse.", {
      cause: error,
    });
  }
  if (!response.ok) {
    throw new AppError(
      "MAM_UPSTREAM",
      `MyAnonyMouse returned ${response.status} for the torrent download.`,
    );
  }
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_TORRENT_BYTES) {
    throw new AppError("MAM_UPSTREAM", "The torrent file from MyAnonyMouse is unexpectedly large.");
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > MAX_TORRENT_BYTES) {
    throw new AppError("MAM_UPSTREAM", "The torrent file from MyAnonyMouse is unexpectedly large.");
  }
  return data;
}
