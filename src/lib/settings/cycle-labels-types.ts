export type CycleLabelFormat = "silver_2up" | "roll_40x30_2ac" | "a4_grid";

export type CycleLabelCopies = 1 | 2 | 4 | 6;

export interface CycleLabelSettings {
  format: CycleLabelFormat;
  copiesPerCycle: CycleLabelCopies;
  serviceLine: string;
  promoLine: string;
  qrTargetUrl: string;
  brandLine1: string;
  brandLine2: string;
  showSku: boolean;
}

export const DEFAULT_CYCLE_LABEL_SETTINGS: CycleLabelSettings = {
  format: "roll_40x30_2ac",
  copiesPerCycle: 6,
  serviceLine: "Service: 88920 31492",
  promoLine: "",
  qrTargetUrl: "https://bharathcyclehub.store",
  brandLine1: "Free Gift",
  brandLine2: "",
  showSku: false,
};
