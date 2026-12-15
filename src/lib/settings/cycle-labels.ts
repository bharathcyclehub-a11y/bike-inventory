import { z } from "zod";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import {
  DEFAULT_CYCLE_LABEL_SETTINGS,
  type CycleLabelSettings,
} from "./cycle-labels-types";

export {
  DEFAULT_CYCLE_LABEL_SETTINGS,
  type CycleLabelCopies,
  type CycleLabelFormat,
  type CycleLabelSettings,
} from "./cycle-labels-types";

const log = createLogger("settings:cycle-labels");
const SETTING_KEY = "cycle_label_settings";

export const cycleLabelSettingsSchema = z.object({
  format: z
    .enum(["silver_2up", "silver_4up", "roll_40x30_2ac", "a4_grid"])
    .transform((v) => (v === "silver_4up" ? "silver_2up" : v)),
  copiesPerCycle: z.union([
    z.literal(1),
    z.literal(2),
    z.literal(4),
    z.literal(6),
  ]),
  serviceLine: z.string().trim().min(1).max(60),
  promoLine: z
    .string()
    .trim()
    .max(80)
    .optional()
    .default(DEFAULT_CYCLE_LABEL_SETTINGS.promoLine),
  qrTargetUrl: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .default(DEFAULT_CYCLE_LABEL_SETTINGS.qrTargetUrl),
  customerQrEnabled: z.boolean().optional().default(false),
  brandLine1: z.string().trim().min(1).max(24),
  brandLine2: z.string().trim().max(24),
  showSku: z.boolean(),
});

export async function getCycleLabelSettings(): Promise<CycleLabelSettings> {
  try {
    const row = await prisma.appSetting.findUnique({ where: { key: SETTING_KEY } });
    if (!row) return DEFAULT_CYCLE_LABEL_SETTINGS;
    const raw = JSON.parse(row.value) as unknown;
    const parsed = cycleLabelSettingsSchema.safeParse(raw);
    if (!parsed.success) return DEFAULT_CYCLE_LABEL_SETTINGS;
    const data = parsed.data;
    if (/^Service:\s*88920\s*31492$/i.test(data.serviceLine.trim())) {
      data.serviceLine = DEFAULT_CYCLE_LABEL_SETTINGS.serviceLine;
    }
    return data;
  } catch (err) {
    log.warn("failed to read cycle label settings, falling back to default", {
      message: err instanceof Error ? err.message : String(err),
    });
    return DEFAULT_CYCLE_LABEL_SETTINGS;
  }
}

export async function setCycleLabelSettings(
  next: CycleLabelSettings
): Promise<CycleLabelSettings> {
  const valid = cycleLabelSettingsSchema.parse(next);
  await prisma.appSetting.upsert({
    where: { key: SETTING_KEY },
    update: { value: JSON.stringify(valid) },
    create: { key: SETTING_KEY, value: JSON.stringify(valid) },
  });
  return valid;
}
