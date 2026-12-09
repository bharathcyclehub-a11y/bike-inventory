export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAuth, requireFeature, AuthError } from "@/lib/auth-helpers";
import {
  cycleLabelSettingsSchema,
  getCycleLabelSettings,
  setCycleLabelSettings,
} from "@/lib/settings/cycle-labels";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:settings:cycle-labels");

export async function GET() {
  try {
    await requireAuth();
    const settings = await getCycleLabelSettings();
    return successResponse(settings);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const message = error instanceof Error ? error.message : "Failed to read cycle label settings";
    log.error("cycle label settings read failed", { message });
    return errorResponse(message, 500);
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = await requireFeature("settings", "edit");
    const body = await req.json();
    const parsed = cycleLabelSettingsSchema.parse(body);
    const saved = await setCycleLabelSettings(parsed);
    log.info("cycle label settings updated", { userId: user.id, ...saved });
    return successResponse(saved);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid cycle label settings", 400);
    }
    const message = error instanceof Error ? error.message : "Failed to save cycle label settings";
    log.error("cycle label settings write failed", { message });
    return errorResponse(message, 400);
  }
}
