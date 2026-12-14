import { redirect } from "next/navigation";

export default async function BLRDeliveryDetailRedirectPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  redirect(`/deliveries/${id}`);
}
