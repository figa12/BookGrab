/**
 * Background work for the Node.js server process:
 *
 * - MAM keepalive: keeps the server's MAM session bound to the current IP for
 *   as long as the process runs. MAM cookies carry a 15 day Max-Age and rotate
 *   on each refresh, so a twice-daily ping stays well inside that window
 *   without hammering them. Disable with MAM_KEEPALIVE_DISABLED=true (tests do this).
 *
 * - Library import: when EBOOK_IMPORT_PATH / AUDIOBOOK_IMPORT_PATH are set,
 *   polls the download client every IMPORT_POLL_INTERVAL_SECONDS (default 60)
 *   and copies finished grabs into the import folder. 0 disables polling
 *   (tests trigger runs through POST /api/imports instead).
 */
export async function register() {
  // Only the Node.js server runtime schedules work. The literal check lets the
  // bundler drop the import from the Edge build.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerNode } = await import("./instrumentation-node");
    registerNode();
  }
}
