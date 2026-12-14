import { redirect } from "next/navigation";

export default async function OutstationDeliveryDetailRedirectPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  redirect(`/deliveries/${id}`);
}
