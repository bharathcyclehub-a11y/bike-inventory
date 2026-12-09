export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest } from "next/server";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { getZohoCatalogSyncState, syncZohoCatalogToOps } from "@/lib/zoho/catalog-sync";

export async function GET() {
  try {
    await requireAnyFeature([
      { module: "stock", action: "view" },
      { module: "inbound", action: "view" },
      { module: "purchase_orders", action: "view" },
    ]);
    const state = await getZohoCatalogSyncState();
    return successResponse(state);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Could not load Zoho sync status", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    await requireAnyFeature([
      { module: "stock", action: "fetch" },
      { module: "inbound", action: "create" },
      { module: "purchase_orders", action: "create" },
    ]);
    const body = await req.json().catch(() => ({}));
    const mode: "delta" | "full" = body?.mode === "full" ? "full" : "delta";
    const state = await syncZohoCatalogToOps({ mode });
    return successResponse(state);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Zoho catalog sync failed", 502);
  }
}
