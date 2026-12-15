"use client";

import { use, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { SkeletonList } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { usePermissions } from "@/lib/use-permissions";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { ScanFirstAuditFlow } from "./_components/scan-first-audit-flow";
import { LegacyAuditDetail } from "./_components/legacy-audit-detail";
import type { AuditDetailSummary } from "./_components/types";

const log = createLogger("stock-audit:detail-entry");

export default function StockAuditDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const { data: session } = useSession();
  const { canApprove: canApproveCheck, canDelete } = usePermissions();

  const currentUserId = (session?.user as { userId?: string } | undefined)?.userId;
  const canApprove = canApproveCheck("stock_audit");
  const canDeleteAudit = canDelete("stock_audit");

  const [summary, setSummary] = useState<AuditDetailSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const loadSummary = useCallback(async () => {
    const { data, error } = await apiTry<AuditDetailSummary>(`/api/stock-counts/${id}`, {
      cacheTtlMs: 0,
    });
    if (error || !data) {
      log.error("audit detail load failed", { countId: id, message: error ?? "empty" });
      setLoadError(error ?? "Could not load stock audit");
      setLoading(false);
      return;
    }
    setLoadError("");
    setSummary(data);
    setLoading(false);
  }, [id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadSummary();
  }, [loadSummary]);

  if (loading) {
    return <SkeletonList count={4} type="card" />;
  }

  if (loadError || !summary) {
    return (
      <div className="space-y-3 py-6">
        <ErrorBanner
          message={loadError || "Stock audit not found"}
          onRetry={() => {
            setLoading(true);
            void loadSummary();
          }}
        />
        <Link href="/stock-audit" className="inline-block text-xs font-semibold text-[#185ad8]">
          ← Back to Stock Audits
        </Link>
      </div>
    );
  }

  if (summary.isMultiBin) {
    return (
      <ScanFirstAuditFlow
        summary={summary}
        currentUserId={currentUserId}
        canApprove={canApprove}
        canDeleteAudit={canDeleteAudit || canApprove}
        onReload={loadSummary}
      />
    );
  }

  return <LegacyAuditDetail id={id} />;
}
