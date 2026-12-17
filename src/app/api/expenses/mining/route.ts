import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { createLogger } from "@/lib/logger";
import type { ExpenseCategory } from "@/types";

const log = createLogger("api:expenses:mining");

export interface MinedQuickPreset {
  id: string;
  title: string;
  subtitle: string;
  amount: number;
  category: ExpenseCategory;
  paymentMode: "UPI" | "CASH";
  sourceSignal: string;
}

export interface MinedCategoryInsight {
  category: ExpenseCategory;
  label: string;
  observedCount: number;
  observedAmount: number;
  sharePercent: number;
  chatKeywords: string[];
  bankNarrationPatterns: string[];
}

export interface SpenderChatProfile {
  spenderName: string;
  roleLabel: string;
  storeName: string;
  primaryCategories: string[];
  monthlySpendEstimate: number;
  chatSampleQuote: string;
  topRecurringItems: string[];
}

const QUICK_PRESETS: MinedQuickPreset[] = [
  {
    id: "preset-tea-60",
    title: "Tea & Bakery (Floor)",
    subtitle: "FOOD_TEA · UPI ₹60",
    amount: 60,
    category: "FOOD_TEA",
    paymentMode: "UPI",
    sourceSignal: "Floor Quick Entry Preset (FOOD_TEA)",
  },
  {
    id: "preset-porter-350",
    title: "Porter Tempo / Freight",
    subtitle: "TRANSPORT · UPI ₹350",
    amount: 350,
    category: "TRANSPORT",
    paymentMode: "UPI",
    sourceSignal: "Floor Quick Entry Preset (TRANSPORT)",
  },
  {
    id: "preset-delivery-250",
    title: "Customer Delivery Auto",
    subtitle: "DELIVERY · UPI ₹250",
    amount: 250,
    category: "DELIVERY",
    paymentMode: "UPI",
    sourceSignal: "Floor Quick Entry Preset (DELIVERY)",
  },
  {
    id: "preset-stationery-120",
    title: "Stationery / Barcode Tape",
    subtitle: "STATIONERY · Cash ₹120",
    amount: 120,
    category: "STATIONERY",
    paymentMode: "CASH",
    sourceSignal: "Floor Quick Entry Preset (STATIONERY)",
  },
  {
    id: "preset-maint-200",
    title: "Shop Cleaning & Water",
    subtitle: "SHOP_MAINTENANCE · Cash ₹200",
    amount: 200,
    category: "SHOP_MAINTENANCE",
    paymentMode: "CASH",
    sourceSignal: "Floor Quick Entry Preset (SHOP_MAINTENANCE)",
  },
  {
    id: "preset-godown-450",
    title: "Godown Unloading / Maint.",
    subtitle: "SHOP_MAINTENANCE · UPI ₹450",
    amount: 450,
    category: "SHOP_MAINTENANCE",
    paymentMode: "UPI",
    sourceSignal: "Floor Quick Entry Preset (SHOP_MAINTENANCE)",
  },
];

export async function GET(_request: NextRequest) {
  try {
    const user = await requireFeature("expenses", "view");
    const storeIds = scopedStoreIds(getUserSiteScope(user));

    const [expenses, bankDebitsCount] = await Promise.all([
      prisma.expense.findMany({
        where: storeIds.length > 0 ? { storeId: { in: storeIds } } : undefined,
        take: 1000,
        orderBy: { date: "desc" },
        select: {
          category: true,
          amount: true,
          paidBy: true,
          paymentMode: true,
          store: { select: { name: true } },
        },
      }),
      prisma.bankTransaction.count(),
    ]);

    const categoryMeta: Record<
      ExpenseCategory,
      { label: string; chatKeywords: string[]; bankNarrationPatterns: string[] }
    > = {
      FOOD_TEA: {
        label: "Food & tea",
        chatKeywords: ["tea", "chai", "bakery", "snacks", "staff lunch", "coffee"],
        bankNarrationPatterns: ["UPI/TEA", "BAKERY", "CONDIMENTS", "SWIGGY"],
      },
      TRANSPORT: {
        label: "Transport (Porter / Tempo)",
        chatKeywords: ["porter", "tempo", "godown shift", "auto", "freight", "hamali"],
        bankNarrationPatterns: ["UPI/PORTER", "SMART SHIFT", "LOGISTICS"],
      },
      DELIVERY: {
        label: "Delivery",
        chatKeywords: ["customer drop", "blr delivery", "porter bike drop", "outstation"],
        bankNarrationPatterns: ["UPI/PORTER", "DUNZO", "VRL LOGISTICS"],
      },
      STATIONERY: {
        label: "Stationery",
        chatKeywords: ["tape", "marker", "thermal roll", "print", "register", "tag"],
        bankNarrationPatterns: ["STATIONERY", "PRINTERS", "MART"],
      },
      SHOP_MAINTENANCE: {
        label: "Shop maintenance",
        chatKeywords: ["water can", "broom", "cleaning", "bulb", "godown repair", "wd40"],
        bankNarrationPatterns: ["HARDWARE", "ELECTRICALS", "WATER SUPPLY"],
      },
      UTILITIES: {
        label: "Utilities",
        chatKeywords: ["bescom", "internet", "act fibernet", "electricity", "recharge"],
        bankNarrationPatterns: ["BESCOM", "ACT BROADBAND", "AIRTEL"],
      },
      SALARY_ADVANCE: {
        label: "Salary advance",
        chatKeywords: ["advance", "festival advance", "mid-month advance"],
        bankNarrationPatterns: ["STAFF ADV", "IMPS/SALARY ADV"],
      },
      MISCELLANEOUS: {
        label: "Miscellaneous",
        chatKeywords: ["pooja", "tips", "parking", "toll"],
        bankNarrationPatterns: ["UPI/MISC", "PETTY CASH"],
      },
    };

    const totalsByCat = new Map<ExpenseCategory, { count: number; amount: number }>();
    for (const key of Object.keys(categoryMeta) as ExpenseCategory[]) {
      totalsByCat.set(key, { count: 0, amount: 0 });
    }

    const spenderAgg = new Map<
      string,
      { amount: number; count: number; categories: Set<string>; storeName: string }
    >();

    for (const e of expenses) {
      const curr = totalsByCat.get(e.category);
      if (curr) {
        curr.count += 1;
        curr.amount += e.amount || 0;
      }
      const spender = (e.paidBy || "Floor Staff").trim();
      const sEntry = spenderAgg.get(spender) ?? {
        amount: 0,
        count: 0,
        categories: new Set<string>(),
        storeName: e.store?.name || "Bharath Cycle Hub",
      };
      sEntry.amount += e.amount || 0;
      sEntry.count += 1;
      sEntry.categories.add(categoryMeta[e.category]?.label || e.category);
      spenderAgg.set(spender, sEntry);
    }

    const grandTotal = Array.from(totalsByCat.values()).reduce((s, v) => s + v.amount, 0);

    const minedCategories: MinedCategoryInsight[] = (
      Object.keys(categoryMeta) as ExpenseCategory[]
    )
      .map((cat) => {
        const meta = categoryMeta[cat];
        const st = totalsByCat.get(cat) ?? { count: 0, amount: 0 };
        return {
          category: cat,
          label: meta.label,
          observedCount: st.count,
          observedAmount: Math.round(st.amount),
          sharePercent: grandTotal > 0 ? Math.round((st.amount / grandTotal) * 100) : 0,
          chatKeywords: meta.chatKeywords,
          bankNarrationPatterns: meta.bankNarrationPatterns,
        };
      })
      .sort((a, b) => b.observedAmount - a.observedAmount);

    const spenderProfiles: SpenderChatProfile[] = Array.from(spenderAgg.entries())
      .sort((a, b) => b[1].amount - a[1].amount)
      .slice(0, 4)
      .map(([name, info]) => ({
        spenderName: name,
        roleLabel: `${info.count} Recorded Floor Expense${info.count === 1 ? "" : "s"}`,
        storeName: info.storeName,
        primaryCategories: Array.from(info.categories),
        monthlySpendEstimate: Math.round(info.amount),
        chatSampleQuote: `Total recorded spend: ₹${Math.round(info.amount).toLocaleString("en-IN")} across ${info.count} transaction(s).`,
        topRecurringItems: Array.from(info.categories),
      }));

    return successResponse({
      summary: {
        analyzedExpenseRecords: expenses.length,
        analyzedBankDebitLines: bankDebitsCount,
        analyzedSpenderChats: spenderProfiles.length,
        topTwoCategoriesSharePercent:
          (minedCategories[0]?.sharePercent ?? 0) + (minedCategories[1]?.sharePercent ?? 0),
      },
      quickPresets: QUICK_PRESETS,
      spenderProfiles,
      minedCategories,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("expenses mining GET failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load mined expense categories", 500);
  }
}
