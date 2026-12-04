import { NextRequest, NextResponse } from "next/server";
import { addTorrent, getDownloadClient, DOWNLOAD_CLIENT_LABELS } from "@/lib/download-client";
import { queueLibraryImport } from "@/lib/library-import";
import { AppError, errorResponse } from "@/lib/api-error";
import type { GrabResponse } from "@/types";

export const dynamic = "force-dynamic";

/**
 * POST /api/grab  { torrentUrl, category: "audiobook" | "ebook" }
 *
 * Sends the torrent to the configured download client (DOWNLOAD_CLIENT) and,
 * when an import folder is configured for the category, queues the finished
 * download to be copied there.
 *
 * Returns { success: true, message, duplicate, importQueued }.
 * Errors: { error, code, hint? } with codes BAD_REQUEST | MAM_UPSTREAM |
 * DOWNLOAD_CLIENT_NOT_CONFIGURED | DOWNLOAD_CLIENT_UPSTREAM.
 */
export async function POST(request: NextRequest) {
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new AppError("BAD_REQUEST", "Request body must be JSON");
    }

    const { torrentUrl, category } = (body ?? {}) as {
      torrentUrl?: unknown;
      category?: unknown;
    };

    if (typeof torrentUrl !== "string" || torrentUrl.length === 0) {
      throw new AppError("BAD_REQUEST", "Torrent URL is required");
    }
    if (category !== "audiobook" && category !== "ebook") {
      throw new AppError("BAD_REQUEST", "Valid category (audiobook or ebook) is required");
    }

    const client = getDownloadClient();
    const label = DOWNLOAD_CLIENT_LABELS[client.kind];
    const result = await addTorrent(torrentUrl, category, client);

    let importQueued = false;
    try {
      importQueued = queueLibraryImport({ ...result, category });
    } catch (error) {
      // The torrent is already in the client; a queue write failure must not turn that into an error.
      console.error("Library import: could not queue the grab:", error);
    }

    const response: GrabResponse = {
      success: true,
      duplicate: result.duplicate,
      importQueued,
      message: result.duplicate ? `Already in ${label}` : `Added to ${label}`,
    };
    return NextResponse.json(response);
  } catch (error) {
    if (!(error instanceof AppError) || error.code === "INTERNAL") {
      console.error("Grab API error:", error);
    }
    return errorResponse(error, "DOWNLOAD_CLIENT_UPSTREAM");
  }
}
