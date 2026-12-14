import { redirect } from "next/navigation";

const DIRECT_MAP: Record<string, string> = {
  accounts: "/accounts",
  activity: "/activity",
  barcode: "/units/labels",
  deliveries: "/deliveries",
  inbound: "/inbound",
  reports: "/reports",
  stock: "/stock",
  team: "/team",
  vendors: "/vendors",
};

export default async function DesktopSlugRedirectPage({
  params,
}: {
  params: Promise<{ slug: string[] }>;
}) {
  const { slug } = await params;
  const [head, id] = slug ?? [];
  if (head && DIRECT_MAP[head]) {
    if (id && (head === "deliveries" || head === "inbound" || head === "stock" || head === "vendors")) {
      redirect(`${DIRECT_MAP[head]}/${id}`);
    }
    redirect(DIRECT_MAP[head]);
  }
  redirect("/");
}
