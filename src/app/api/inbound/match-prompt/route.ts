export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { errorResponse, successResponse } from "@/lib/api-utils";
import {
  DEFAULT_PRODUCT_MATCH_PROMPT,
  MATCH_PROMPT_SETTING_KEY,
  matchLineItemsToProducts,
} from "@/lib/invoice-extraction/match-products";
import { ensureRecentZohoCatalogSync } from "@/lib/zoho/catalog-sync";

export async function GET() {
  try {
    await requireFeature("inbound", "view");
    const row = await prisma.appSetting.findUnique({
      where: { key: MATCH_PROMPT_SETTING_KEY },
      select: { value: true },
    });
    return successResponse({
      basePrompt: DEFAULT_PRODUCT_MATCH_PROMPT,
      additionalPrompt: row?.value ?? "",
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Could not load matching prompt", 500);
  }
}

export async function PUT(req: NextRequest) {
  try {
    await requireFeature("inbound", "create");
    const body = (await req.json()) as {
      additionalPrompt?: unknown;
      lineNames?: string[];
      vendorId?: string | null;
    };
    const additionalPrompt =
      typeof body?.additionalPrompt === "string" ? body.additionalPrompt.trim() : "";
    if (additionalPrompt.length > 4000) {
      return errorResponse("Additional prompt must be at most 4000 characters", 400);
    }

    await prisma.appSetting.upsert({
      where: { key: MATCH_PROMPT_SETTING_KEY },
      create: { key: MATCH_PROMPT_SETTING_KEY, value: additionalPrompt },
      update: { value: additionalPrompt },
    });

    if (Array.isArray(body?.lineNames) && body.lineNames.length > 0) {
      await ensureRecentZohoCatalogSync(5);
    }
    const matches = Array.isArray(body?.lineNames) && body.lineNames.length > 0
      ? await matchLineItemsToProducts(body.lineNames, body.vendorId || null)
      : null;

    return successResponse({
      basePrompt: DEFAULT_PRODUCT_MATCH_PROMPT,
      additionalPrompt,
      matches,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Could not save matching prompt", 500);
  }
}
