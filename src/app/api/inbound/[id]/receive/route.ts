export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextRequest } from "next/server";
import { z } from "zod";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import {
  executeInboundPhysicalScan,
  ReceiveScanError,
} from "@/lib/inbound/receive-scan";
import { createLogger } from "@/lib/logger";

const log = createLogger("inbound:receive");

const receiveScanBodySchema = z.object({
  rawCode: z.string().max(120).optional().nullable(),
  binId: z.string().max(80).optional().nullable(),
  confirmCartonSerials: z.array(z.string().min(1).max(120)).max(2).optional().nullable(),
  allowSingleFromCarton: z.boolean().optional(),
  clientScanId: z.string().max(120).optional().nullable(),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let shipmentId = "";
  try {
    const user = await requireFeature("inbound", "edit");
    const { id } = await params;
    shipmentId = id;

    const parsed = receiveScanBodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid scan request", 400);
    }

    const result = await executeInboundPhysicalScan({
      shipmentId: id,
      user,
      rawCode: parsed.data.rawCode,
      binId: parsed.data.binId,
      confirmCartonSerials: parsed.data.confirmCartonSerials,
      allowSingleFromCarton: parsed.data.allowSingleFromCarton,
      clientScanId: parsed.data.clientScanId,
    });

    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) {
      return errorResponse(error.message, error.status);
    }
    if (error instanceof ReceiveScanError) {
      return Response.json(
        {
          success: false,
          error: error.message,
          errorCode: error.errorCode,
          ...(error.meta ? { meta: error.meta } : {}),
        },
        { status: error.status }
      );
    }
    log.error("physical receiving scan failed", {
      shipmentId,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Scan failed", 500);
  }
}
