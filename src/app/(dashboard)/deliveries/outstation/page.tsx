import { redirect } from "next/navigation";

export default function OutstationDeliveriesRedirectPage() {
  redirect("/deliveries?channel=OUTSTATION");
}
