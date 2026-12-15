export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { AuthError, requireFeature } from "@/lib/auth-helpers";
import { exchangeGrantToken, PROVIDERS, type ProviderKey } from "@/lib/integrations";
import { createLogger } from "@/lib/logger";

const log = createLogger("integrations:zoho-all-connect");

/**
 * POST /api/integrations/zoho-all/connect
 *
 * Exchanges ONE multi-scope Zoho Self-Client Grant Token (`https://api-console.zoho.in/`)
 * once, then stores the resulting OAuth tokens cleanly onto Zoho Books, Zoho Inventory, and
 * Zakya POS together (since a Zoho grant token is single-use and cannot be spent 3 times).
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("zoho", "edit");
    const body = await req.json().catch(() => null);
    const {
      clientId,
      clientSecret,
      grantToken,
      organizationId,
      organizationName,
      providers,
    } = body || {};

    const targetProviders: ProviderKey[] =
      Array.isArray(providers) && providers.length > 0
        ? providers.filter((p): p is ProviderKey => (PROVIDERS as readonly string[]).includes(p))
        : [...PROVIDERS];

    const existing = await prisma.integrationConfig.findFirst({
      where: { provider: { in: targetProviders }, clientId: { not: null } },
      select: { clientId: true, clientSecret: true, organizationId: true, organizationName: true },
    });

    const effectiveClientId = String(clientId || existing?.clientId || "").trim();
    const effectiveSecret = String(clientSecret || existing?.clientSecret || "").trim();
    const effectiveOrgId = String(organizationId || existing?.organizationId || "").trim() || null;
    const effectiveOrgName = String(organizationName || existing?.organizationName || "").trim() || null;

    if (!effectiveClientId || !effectiveSecret) {
      return errorResponse("Client ID and Client Secret are required", 400);
    }
    if (!grantToken || !String(grantToken).trim()) {
      return errorResponse("Grant Token from api-console.zoho.in is required", 400);
    }

    const tokens = await exchangeGrantToken(
      "ZOHO_INVENTORY",
      effectiveClientId,
      effectiveSecret,
      String(grantToken).trim(),
      effectiveOrgId
    );
    const expiresAt = new Date(Date.now() + tokens.expiresIn * 1000);

    const payload = {
      clientId: effectiveClientId,
      clientSecret: effectiveSecret,
      refreshToken: tokens.refreshToken,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: expiresAt,
      organizationId: effectiveOrgId,
      organizationName: effectiveOrgName,
      isConnected: true,
      lastAuthErrorAt: null,
    };

    await prisma.$transaction(
      targetProviders.map((provider) =>
        prisma.integrationConfig.upsert({
          where: { provider },
          update: payload,
          create: { provider, ...payload },
        })
      )
    );

    log.info("unified Zoho connect applied", {
      userId: user.id,
      providers: targetProviders,
      organizationId: effectiveOrgId,
    });

    return successResponse({
      connected: true,
      providers: targetProviders,
      organizationId: effectiveOrgId,
      organizationName: effectiveOrgName,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof Error && error.name === "IntegrationBlockedError") {
      return errorResponse(error.message, 403);
    }
    const message = error instanceof Error ? error.message : "Failed to connect Zoho";
    log.error("unified Zoho connect failed", { error: message });
    return errorResponse(message, 500);
  }
}
