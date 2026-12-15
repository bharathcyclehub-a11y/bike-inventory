import { redirect } from "next/navigation";

export default async function ScannerRedirectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const next = new URLSearchParams();
  next.set("tab", "details");
  if (typeof sp.code === "string" && sp.code.trim()) {
    next.set("code", sp.code.trim());
  }
  redirect(`/barcode?${next.toString()}`);
}
