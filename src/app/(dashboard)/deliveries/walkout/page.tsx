import { redirect } from "next/navigation";

export default function WalkoutDeliveriesRedirectPage() {
  redirect("/deliveries?channel=WALKOUT");
}
