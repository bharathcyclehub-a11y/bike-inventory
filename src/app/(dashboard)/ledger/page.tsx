import { redirect } from "next/navigation";

export default function LedgerIndexRedirectPage() {
  redirect("/accounts/vendor-ledger");
}
