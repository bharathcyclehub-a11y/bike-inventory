export const dynamic = "force-dynamic";

import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { errorResponse } from "@/lib/api-utils";
import { generateStandardVendorLedgerTemplateBuffer } from "@/lib/brand-ledger/deterministic-ledger-parser";

export async function GET() {
  try {
    await requireAnyFeature([
      { module: "vendor_ledgers", action: "view" },
      { module: "vendors", action: "view" },
      { module: "brand_ledger", action: "view" },
      { module: "bills", action: "view" },
    ]);

    const buffer = generateStandardVendorLedgerTemplateBuffer();
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition":
          'attachment; filename="BCH_Standard_Vendor_Ledger_Template_FY26-27.xlsx"',
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse("Failed to generate ledger Excel template", 500);
  }
}
