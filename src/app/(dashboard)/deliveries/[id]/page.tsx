"use client";

import { use } from "react";
import { DeliveryDetail } from "../_components/delivery-detail";

// One detail screen for every delivery list; restores filtered queue via safe returnTo when present.
export default function DeliveryDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ returnTo?: string }>;
}) {
  const { id } = use(params);
  const sp = use(searchParams);
  const backHref = sp?.returnTo && sp.returnTo.startsWith("/deliveries") ? sp.returnTo : "/deliveries";
  return <DeliveryDetail id={id} backHref={backHref} />;
}
