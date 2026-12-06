import { AppError } from "../api-error";
import type { AddTorrentResult, DownloadClient, TorrentProgress } from "./types";

interface TorrentRef {
  id?: number;
  name?: string;
  hashString?: string;
}

interface TransmissionRpcResponse {
  result?: string;
  arguments?: {
    "torrent-added"?: TorrentRef;
    "torrent-duplicate"?: TorrentRef;
    torrents?: Array<{
      hashString?: string;
      name?: string;
      downloadDir?: string;
      percentDone?: number;
      leftUntilDone?: number;
    }>;
  };
}

/** Interpret a torrent-add RPC body. Pure, so it is unit-testable. */
export function interpretTorrentAdd(body: TransmissionRpcResponse): AddTorrentResult {
  if (body.result !== "success") {
    throw new AppError(
      "DOWNLOAD_CLIENT_UPSTREAM",
      `Transmission refused the torrent: ${body.result ?? "unknown error"}`,
    );
  }
  const duplicate = body.arguments?.["torrent-duplicate"];
  const ref = duplicate ?? body.arguments?.["torrent-added"];
  return {
    duplicate: Boolean(duplicate),
    name: ref?.name,
    ...(ref?.hashString ? { hash: ref.hashString.toLowerCase() } : {}),
  };
}

/** Interpret a torrent-get RPC body for one hash. Pure, so it is unit-testable. */
export function interpretTorrentGet(body: TransmissionRpcResponse): TorrentProgress | null {
  if (body.result !== "success") {
    throw new AppError(
      "DOWNLOAD_CLIENT_UPSTREAM",
      `Transmission could not list the torrent: ${body.result ?? "unknown error"}`,
    );
  }
  const torrent = body.arguments?.torrents?.[0];
  if (!torrent?.hashString || !torrent.name || !torrent.downloadDir) return null;
  return {
    hash: torrent.hashString.toLowerCase(),
    name: torrent.name,
    savePath: torrent.downloadDir,
    complete: torrent.percentDone === 1 && (torrent.leftUntilDone ?? 0) === 0,
  };
}

/**
 * Transmission RPC client. Transmission fetches the torrent URL itself.
 * Every request does the 409 handshake when the cached session id is stale.
 */
export function createTransmissionClient(rpcUrl: string): DownloadClient {
  let sessionId: string | undefined;

  async function rpc(payload: Record<string, unknown>): Promise<TransmissionRpcResponse> {
    let response: Response;
    try {
      response = await post(rpcUrl, payload, sessionId);
      if (response.status === 409) {
        sessionId = response.headers.get("X-Transmission-Session-Id") ?? undefined;
        if (!sessionId) {
          throw new AppError("DOWNLOAD_CLIENT_UPSTREAM", "Transmission did not provide a session id.");
        }
        response = await post(rpcUrl, payload, sessionId);
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("DOWNLOAD_CLIENT_UPSTREAM", "Could not reach Transmission.", {
        cause: error,
        hint: "Check TRANSMISSION_URL.",
      });
    }

    if (!response.ok) {
      throw new AppError(
        "DOWNLOAD_CLIENT_UPSTREAM",
        `Transmission returned ${response.status} ${response.statusText}`.trim(),
      );
    }
    return (await response.json()) as TransmissionRpcResponse;
  }

  return {
    kind: "transmission",

    async addTorrent(torrentUrl, downloadDir) {
      const body = await rpc({
        method: "torrent-add",
        arguments: {
          filename: torrentUrl,
          paused: false,
          ...(downloadDir ? { "download-dir": downloadDir } : {}),
        },
      });
      return interpretTorrentAdd(body);
    },

    async getTorrent(hash) {
      const body = await rpc({
        method: "torrent-get",
        arguments: {
          ids: [hash],
          fields: ["hashString", "name", "downloadDir", "percentDone", "leftUntilDone"],
        },
      });
      return interpretTorrentGet(body);
    },
  };
}

async function post(
  url: string,
  payload: Record<string, unknown>,
  sessionId?: string,
): Promise<Response> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body).toString(),
  };
  if (sessionId) headers["X-Transmission-Session-Id"] = sessionId;

  return fetch(url, { method: "POST", headers, body, cache: "no-store" });
}
