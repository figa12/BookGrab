import { join, resolve } from "node:path";

/**
 * Environment that points the app at the mock backend. Shared by
 * with-mock-backend.mjs (dev) and playwright.config.ts (e2e).
 */
export const MOCK_PORT = Number(process.env.MOCK_PORT ?? 4010);
export const MOCK_ORIGIN = `http://127.0.0.1:${MOCK_PORT}`;
export const MOCK_MAM_TOKEN = process.env.MOCK_MAM_TOKEN ?? "mock-token";

export const mockAppEnv = {
  MAM_BASE_URL: MOCK_ORIGIN,
  MAM_SEEDBOX_URL: `${MOCK_ORIGIN}/json/dynamicSeedbox.php`,
  MAM_TOKEN: MOCK_MAM_TOKEN,
  TRANSMISSION_URL: `${MOCK_ORIGIN}/transmission/rpc`,
  AUDIOBOOK_DESTINATION_PATH: "/mock/audiobooks",
  EBOOK_DESTINATION_PATH: "/mock/ebooks",
  // The scheduled server-side keepalive would add nondeterministic requests.
  MAM_KEEPALIVE_DISABLED: "true",
  NEXT_TELEMETRY_DISABLED: "1",
};

/**
 * Scratch folders for the Deluge + library import e2e project: the mock Deluge
 * downloads into DOWNLOADS/incomplete, moves finished torrents to
 * DOWNLOADS/completed, and BookGrab copies finished books into LIBRARY,
 * standing in for a seeding folder and the Grimmory (ebooks) and
 * Audiobookshelf (audiobooks) library folders.
 */
export const E2E_DELUGE_ROOT = resolve(process.env.E2E_DELUGE_ROOT ?? ".e2e-tmp/deluge");
export const E2E_DELUGE_DIRS = {
  downloads: join(E2E_DELUGE_ROOT, "downloads"),
  library: join(E2E_DELUGE_ROOT, "library"),
  queueFile: join(E2E_DELUGE_ROOT, "data", "import-queue.json"),
};

export const mockDelugeAppEnv = {
  ...mockAppEnv,
  DOWNLOAD_CLIENT: "deluge",
  DELUGE_URL: `${MOCK_ORIGIN}/deluge`,
  DELUGE_PASSWORD: "deluge",
  // No download folder override: the mock Deluge's own defaults apply ("Download
  // to" downloads/incomplete, "Move completed to" downloads/completed), as in a
  // Deluge shared with Radarr/Sonarr. Empty means unset.
  EBOOK_DESTINATION_PATH: "",
  AUDIOBOOK_DESTINATION_PATH: "",
  EBOOK_IMPORT_PATH: join(E2E_DELUGE_DIRS.library, "ebooks"),
  AUDIOBOOK_IMPORT_PATH: join(E2E_DELUGE_DIRS.library, "audiobooks"),
  IMPORT_QUEUE_FILE: E2E_DELUGE_DIRS.queueFile,
  // Tests trigger import runs through POST /api/imports, so nothing races them.
  IMPORT_POLL_INTERVAL_SECONDS: "0",
};
