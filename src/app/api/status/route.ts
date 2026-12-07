import { NextResponse } from "next/server";
import { getLastKeepalive } from "@/lib/mam-session";
import { getMamToken } from "@/lib/mam-token";
import { getDownloadClientSummary } from "@/lib/download-client";
import { getLibraryImportSummary } from "@/lib/library-import";
import type { StatusResponse } from "@/types";

export const dynamic = "force-dynamic";

/**
 * GET /api/status — readiness probe and configuration summary.
 * Never includes secrets.
 */
export async function GET() {
  const body: StatusResponse = {
    ok: true,
    version: process.env.APP_VERSION ?? "dev",
    mamTokenConfigured: Boolean(getMamToken()),
    downloadClient: getDownloadClientSummary(),
    libraryImport: getLibraryImportSummary(),
    keepalive: getLastKeepalive(),
  };
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}
