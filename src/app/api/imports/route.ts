import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api-error";
import { loadImportJobs } from "@/lib/import-store";
import { getLibraryImportSummary, runLibraryImport } from "@/lib/library-import";

export const dynamic = "force-dynamic";

const snapshot = () => ({ ...getLibraryImportSummary(), jobs: loadImportJobs() });

/**
 * GET /api/imports — the library import queue: { enabled, targets, waiting,
 * copied, failed, jobs }.
 */
export async function GET() {
  return NextResponse.json(snapshot(), { headers: { "Cache-Control": "no-store" } });
}

/**
 * POST /api/imports — check waiting jobs now instead of at the next poll and
 * copy the finished ones. Returns { run: { checked, copied, failed, waiting }, ...snapshot }.
 */
export async function POST() {
  try {
    const run = await runLibraryImport();
    return NextResponse.json({ run, ...snapshot() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error, "DOWNLOAD_CLIENT_UPSTREAM");
  }
}
