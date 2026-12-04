import { AppError } from "../api-error";
import { getMamBaseUrl, getOptionalEnvVariable } from "../env";
import type { BookCategory, DownloadClientKind, DownloadClientSummary } from "@/types";
import { createDelugeClient } from "./deluge";
import { createTransmissionClient } from "./transmission";
import type { AddTorrentResult, DownloadClient } from "./types";

export type { AddTorrentResult, DownloadClient, TorrentProgress } from "./types";

export const DOWNLOAD_CLIENT_LABELS: Record<DownloadClientKind, string> = {
  transmission: "Transmission",
  deluge: "Deluge",
};

/** DOWNLOAD_CLIENT=transmission|deluge, default transmission. Null when the value is unknown. */
export function parseDownloadClientKind(raw: string | undefined): DownloadClientKind | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "transmission") return "transmission";
  if (value === "deluge") return "deluge";
  return null;
}

export function getDownloadClientKind(): DownloadClientKind {
  const raw = process.env.DOWNLOAD_CLIENT;
  const kind = parseDownloadClientKind(raw);
  if (!kind) {
    throw new AppError("DOWNLOAD_CLIENT_NOT_CONFIGURED", `Unknown DOWNLOAD_CLIENT "${raw}".`, {
      hint: 'Set DOWNLOAD_CLIENT to "transmission" or "deluge".',
    });
  }
  return kind;
}

/** Env each client needs before it can be used. */
const REQUIRED_ENV: Record<DownloadClientKind, string[]> = {
  transmission: ["TRANSMISSION_URL"],
  deluge: ["DELUGE_URL", "DELUGE_PASSWORD"],
};

const missingEnv = (kind: DownloadClientKind): string[] =>
  [...REQUIRED_ENV[kind], "AUDIOBOOK_DESTINATION_PATH", "EBOOK_DESTINATION_PATH"].filter(
    (key) => !getOptionalEnvVariable(key),
  );

/** For /api/status. Never throws and never includes secrets. */
export function getDownloadClientSummary(): DownloadClientSummary {
  const kind = parseDownloadClientKind(process.env.DOWNLOAD_CLIENT);
  if (!kind) return { kind: "transmission", label: "Unknown client", configured: false };
  return { kind, label: DOWNLOAD_CLIENT_LABELS[kind], configured: missingEnv(kind).length === 0 };
}

export function getDownloadClientLabel(): string {
  return getDownloadClientSummary().label;
}

// Clients hold sessions (Transmission session id, Deluge cookie), so they are
// cached per configuration. globalThis, because route handlers and the
// instrumentation poller are bundled separately but share one process.
const CACHE_KEY = Symbol.for("bookgrab.downloadClient");
type ClientCache = { key: string; client: DownloadClient } | undefined;
const cache = globalThis as unknown as Record<symbol, ClientCache>;

export function getDownloadClient(): DownloadClient {
  const kind = getDownloadClientKind();
  const missing = REQUIRED_ENV[kind].filter((key) => !getOptionalEnvVariable(key));
  if (missing.length > 0) {
    throw new AppError(
      "DOWNLOAD_CLIENT_NOT_CONFIGURED",
      `${DOWNLOAD_CLIENT_LABELS[kind]} is not configured.`,
      { hint: `Set ${missing.join(", ")}.` },
    );
  }

  const key =
    kind === "transmission"
      ? `transmission|${process.env.TRANSMISSION_URL}`
      : `deluge|${process.env.DELUGE_URL}|${process.env.DELUGE_PASSWORD}|${process.env.DELUGE_HOST_ID ?? ""}`;
  const cached = cache[CACHE_KEY];
  if (cached?.key === key) return cached.client;

  const client =
    kind === "transmission"
      ? createTransmissionClient(process.env.TRANSMISSION_URL!)
      : createDelugeClient({
          url: process.env.DELUGE_URL!,
          password: process.env.DELUGE_PASSWORD!,
          hostId: getOptionalEnvVariable("DELUGE_HOST_ID"),
        });
  cache[CACHE_KEY] = { key, client };
  return client;
}

/** Only MAM download links may be forwarded, so the server cannot be used as a generic torrent adder. */
export function isAllowedTorrentUrl(torrentUrl: string, mamBaseUrl: string): boolean {
  try {
    const target = new URL(torrentUrl);
    const base = new URL(mamBaseUrl);
    return (
      target.protocol === base.protocol &&
      target.host === base.host &&
      target.pathname.startsWith("/tor/download.php/")
    );
  } catch {
    return false;
  }
}

/** Download directory for a category, as the download client sees it. */
export function getDestinationPath(category: BookCategory): string {
  const key = category === "audiobook" ? "AUDIOBOOK_DESTINATION_PATH" : "EBOOK_DESTINATION_PATH";
  const value = getOptionalEnvVariable(key);
  if (!value) {
    throw new AppError("DOWNLOAD_CLIENT_NOT_CONFIGURED", `No download folder for ${category}s.`, {
      hint: `Set ${key}.`,
    });
  }
  return value;
}

/** Validate a MAM link and hand it to the configured client. */
export async function addTorrent(
  torrentUrl: string,
  category: BookCategory,
  client: DownloadClient = getDownloadClient(),
): Promise<AddTorrentResult> {
  if (!isAllowedTorrentUrl(torrentUrl, getMamBaseUrl())) {
    throw new AppError("BAD_REQUEST", "Only MyAnonyMouse download links can be added.");
  }
  return client.addTorrent(torrentUrl, getDestinationPath(category));
}
