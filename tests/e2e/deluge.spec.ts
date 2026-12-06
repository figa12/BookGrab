import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { E2E_DELUGE_DIRS } from "../mock/env.mjs";
import { card, cards, failOnConsoleErrors, mock, waitForSearch } from "./helpers";

/**
 * Runs against the server configured with DOWNLOAD_CLIENT=deluge and library
 * import folders (the "deluge" project in playwright.config.ts).
 */

test.beforeEach(async ({ request }) => {
  await mock.reset(request);
  rmSync(E2E_DELUGE_DIRS.downloads, { recursive: true, force: true });
  rmSync(E2E_DELUGE_DIRS.library, { recursive: true, force: true });
  rmSync(E2E_DELUGE_DIRS.queueFile, { force: true });
});

const runImport = async (request: import("@playwright/test").APIRequestContext) => {
  const res = await request.post("/api/imports");
  expect(res.ok()).toBe(true);
  return (await res.json()) as {
    run: { checked: number; copied: number; failed: number; waiting: number };
    waiting: number;
    copied: number;
    jobs: Array<{ status: string; copiedTo?: string }>;
  };
};

test.describe("Deluge + library import", () => {
  test("status reports Deluge and the import folders without leaking the password", async ({ request }) => {
    const body = await (await request.get("/api/status")).json();
    expect(body).toMatchObject({
      downloadClient: { kind: "deluge", label: "Deluge", configured: true },
      libraryImport: {
        enabled: true,
        targets: {
          ebook: join(E2E_DELUGE_DIRS.library, "ebooks"),
          audiobook: join(E2E_DELUGE_DIRS.library, "audiobooks"),
        },
      },
    });
    // The mock password is "deluge", the same as the client kind, so check no password field is exposed.
    expect(JSON.stringify(body)).not.toMatch(/password/i);
  });

  test("sends a book to Deluge, then copies it into the library when it finishes", async ({ page, request }) => {
    const assertNoErrors = failOnConsoleErrors(page);
    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);

    const target = card(page, "1052107");
    await expect(target).toHaveAttribute("data-category", "ebook");
    const button = target.getByTestId("grab-button");
    await button.click();
    await expect(target).toHaveAttribute("data-grab-status", "added");
    await expect(button).toHaveText(/Added to Deluge/);

    // Deluge got the .torrent file, downloading into the seeding folder.
    const state = await mock.state(request);
    expect(state.added).toEqual([expect.stringContaining("/tor/download.php/")]);
    expect(state.torrents).toEqual([
      expect.objectContaining({ client: "deluge", dir: join(E2E_DELUGE_DIRS.downloads, "ebooks"), complete: false }),
    ]);
    const { name } = state.torrents[0];

    // Still downloading: nothing is copied.
    expect((await runImport(request)).run).toEqual({ checked: 1, copied: 0, failed: 0, waiting: 1 });
    expect(existsSync(join(E2E_DELUGE_DIRS.library, "ebooks", name))).toBe(false);

    // Finished: copied into the library, original left in place to seed.
    await mock.complete(request);
    const after = await runImport(request);
    expect(after.run).toEqual({ checked: 1, copied: 1, failed: 0, waiting: 0 });
    const copied = join(E2E_DELUGE_DIRS.library, "ebooks", name);
    expect(after.jobs).toEqual([expect.objectContaining({ status: "copied", copiedTo: copied })]);
    expect(readFileSync(copied, "utf8")).toContain(name);
    // The mock Deluge has "Move completed to" on, like a Radarr/Sonarr setup;
    // BookGrab's torrents opt out, so the book still seeds from the ebooks folder.
    expect(existsSync(join(E2E_DELUGE_DIRS.downloads, "ebooks", name))).toBe(true);
    expect((await mock.state(request)).torrents[0]).toMatchObject({
      dir: join(E2E_DELUGE_DIRS.downloads, "ebooks"),
      moveCompleted: false,
    });

    // Settings show the client and the import queue.
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByTestId("download-client-status")).toHaveAttribute("data-kind", "deluge");
    await expect(page.getByTestId("download-client-status")).toContainText("Deluge (configured)");
    const imports = page.getByTestId("library-import-status");
    await expect(imports).toHaveAttribute("data-enabled", "true");
    await expect(imports).toHaveAttribute("data-copied", "1");
    await expect(imports).toHaveAttribute("data-waiting", "0");
    assertNoErrors();
  });

  test("routes audiobooks to their own download and library folders", async ({ page, request }) => {
    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);
    const target = card(page, "720129");
    await expect(target).toHaveAttribute("data-category", "audiobook");
    await target.getByTestId("grab-button").click();
    await expect(target).toHaveAttribute("data-grab-status", "added");

    const [torrent] = (await mock.state(request)).torrents;
    expect(torrent.dir).toBe(join(E2E_DELUGE_DIRS.downloads, "audiobooks"));
    await mock.complete(request);
    expect((await runImport(request)).run.copied).toBe(1);
    expect(existsSync(join(E2E_DELUGE_DIRS.library, "audiobooks", torrent.name))).toBe(true);
    // The ebook library (Grimmory) never sees audiobooks (Audiobookshelf).
    expect(existsSync(join(E2E_DELUGE_DIRS.library, "ebooks", torrent.name))).toBe(false);
  });

  test("reports a torrent Deluge already has without copying it twice", async ({ page, request }) => {
    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);
    await card(page, "719737").getByTestId("grab-button").click();
    await expect(card(page, "719737")).toHaveAttribute("data-grab-status", "added");

    await page.evaluate(() => localStorage.removeItem("bookgrab.grabbed"));
    await page.reload();
    await waitForSearch(page);
    const again = card(page, "719737");
    await again.getByTestId("grab-button").click();
    await expect(again).toHaveAttribute("data-grab-status", "duplicate");
    await expect(again.getByTestId("grab-button")).toHaveText(/Already in Deluge/);

    const imports = await (await request.get("/api/imports")).json();
    expect(imports.jobs).toHaveLength(1);
  });

  test("keeps working after Deluge restarts", async ({ page, request }) => {
    await page.goto("/?q=project+hail+mary");
    await waitForSearch(page);
    await card(page, "719737").getByTestId("grab-button").click();
    await expect(card(page, "719737")).toHaveAttribute("data-grab-status", "added");

    await mock.restartDeluge(request);
    await card(page, "720072").getByTestId("grab-button").click();
    await expect(card(page, "720072")).toHaveAttribute("data-grab-status", "added");
    const state = await mock.state(request);
    expect(state.delugeConnected).toBe(true);
    expect(state.torrents).toHaveLength(2);
  });

  test("shows Deluge's error and allows a retry", async ({ page, request }) => {
    await page.goto("/?q=fail+please");
    await waitForSearch(page);
    const target = cards(page).first();
    await target.getByTestId("grab-button").click();
    await expect(target).toHaveAttribute("data-grab-status", "error");
    await expect(target.getByTestId("grab-message")).toContainText("decoding filedump failed");
    await expect(target.getByTestId("grab-button")).toHaveText(/Retry download/);
    expect((await mock.state(request)).torrents).toHaveLength(0);
  });
});
