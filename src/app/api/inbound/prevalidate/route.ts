export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { errorResponse, successResponse } from "@/lib/api-utils";
import {
  prevalidateInboundInvoice,
  type PrevalidateInvoiceInput,
} from "@/lib/inward/invoice-prevalidate";

export async function POST(req: NextRequest) {
  try {
    await requireFeature("inbound", "create");
    const body = (await req.json()) as PrevalidateInvoiceInput;
    const result = await prevalidateInboundInvoice(body, req.signal);
    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(
      error instanceof Error ? error.message : "Could not pre-validate invoice",
      500
    );
  }
}
