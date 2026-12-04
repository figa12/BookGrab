/**
 * Node.js-only background work, loaded from instrumentation.ts behind a
 * NEXT_RUNTIME check so the Edge bundle never pulls in fs/crypto.
 */
import { refreshMamSession } from "./lib/mam-session";
import { getLibraryImportConfig, runLibraryImport } from "./lib/library-import";

const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 30 * 1000;

export function registerNode() {
  scheduleKeepalive();
  scheduleLibraryImport();
}

function scheduleKeepalive() {
  if (process.env.MAM_KEEPALIVE_DISABLED === "true") return;

  const runRefresh = async () => {
    try {
      const result = await refreshMamSession();
      if (result.success) {
        console.log(
          `MAM keepalive: ${result.message}${result.rotated ? " (token rotated and persisted)" : ""}`,
        );
      } else {
        console.error(
          `MAM keepalive failed: ${result.message}${result.hint ? ` - ${result.hint}` : ""}`,
        );
      }
    } catch (error) {
      console.error("MAM keepalive threw:", error);
    }
  };

  // Delay the first run so it cannot slow container startup.
  setTimeout(runRefresh, STARTUP_DELAY_MS).unref?.();
  setInterval(runRefresh, REFRESH_INTERVAL_MS).unref?.();
}

function scheduleLibraryImport() {
  const config = getLibraryImportConfig();
  const folders = Object.entries(config.targets);
  if (folders.length === 0 || config.pollIntervalMs === 0) return;

  console.log(
    `Library import: copying finished downloads to ${folders.map(([c, p]) => `${c}s → ${p}`).join(", ")} (checking every ${config.pollIntervalMs / 1000}s)`,
  );

  let lastError = "";
  const runImport = async () => {
    try {
      const result = await runLibraryImport();
      lastError = "";
      if (result.copied || result.failed) {
        console.log(
          `Library import: ${result.copied} copied, ${result.failed} failed, ${result.waiting} still waiting`,
        );
      }
    } catch (error) {
      // Log a persistent problem (client down, misconfigured) once, not every minute.
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastError) console.error("Library import failed:", message);
      lastError = message;
    }
  };

  setInterval(runImport, config.pollIntervalMs).unref?.();
}
