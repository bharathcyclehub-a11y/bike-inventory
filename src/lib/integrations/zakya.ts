// Zakya POS.
//
// Zakya runs on the same Zoho Inventory API (same paths, same payloads) — only the base URL
// and the stored credentials differ. It extends InventoryClient so it can create / update items
// and read serial numbers as well as bills and invoices.
//
// Why that matters (9 Dec 2026): Zakya and Zoho Inventory open the SAME organization
// (60025709765, BHARATH CYCLE HUB), but `GET /organizations` reports plan PAID through Zakya
// and FREE through Zoho Inventory. Creating a serial-tracked item through Zoho Inventory is
// refused with code 9210 ("you need a higher plan ... serial number tracking"); through Zakya
// the paid plan applies. Inward therefore prefers this client for serial-tracked cycles.
import { type ProviderKey } from "./base";
import { InventoryClient } from "./inventory";

export class ZakyaClient extends InventoryClient {
  protected readonly provider: ProviderKey = "ZAKYA_POS";
  protected readonly apiBase: string = "https://api.zakya.in/inventory/v1";
}
