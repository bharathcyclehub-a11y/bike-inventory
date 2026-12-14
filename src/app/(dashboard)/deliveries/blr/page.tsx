import { redirect } from "next/navigation";

export default function BLRDeliveriesRedirectPage() {
  redirect("/deliveries?channel=BLR");
}
