export const dynamic = "force-dynamic";

import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:catalog:scraper");

const ActionSchema = z.object({
  action: z.enum(["start", "pause", "resume", "retry_failed"]),
  mode: z.enum(["ALL", "MISSING", "RETRY_FAILED", "BRAND"]).optional(),
  brandFilter: z.string().max(120).optional(),
  force: z.boolean().optional(),
});

function isProcessAlive(pid?: number | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function resolvePythonExecutable(): string {
  const candidates: string[] = [];
  if (process.env.BCH_SCRAPER_PYTHON) {
    candidates.push(process.env.BCH_SCRAPER_PYTHON);
  }
  try {
    const out = execSync("uv python find 3.12", { encoding: "utf8", timeout: 3000 }).trim();
    if (out) candidates.push(out);
  } catch {
    /* ignore */
  }
  const userProfile = process.env.USERPROFILE || "";
  if (userProfile) {
    candidates.push(
      path.join(userProfile, "AppData", "Roaming", "uv", "python", "cpython-3.12.16-windows-x86_64-none", "python.exe")
    );
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return "python";
}

function spawnDetachedScraper(jobId: string, mode: string, brandFilter?: string | null, force?: boolean) {
  const cwd = process.cwd();
  const scraperDir = path.join(cwd, "scraper");
  const scriptPath = path.join(scraperDir, "product_scraper.py");
  const sitePackages = path.join(scraperDir, "site-packages");
  const py = resolvePythonExecutable();

  const args = [scriptPath, "--job-id", jobId, "--mode", mode];
  if (brandFilter) args.push("--brand", brandFilter);
  if (force) args.push("--force");

  const child = spawn(py, args, {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONPATH: `${scraperDir}${path.delimiter}${sitePackages}`,
      PYTHONUNBUFFERED: "1",
    },
  });
  child.unref();
  return child.pid ?? null;
}

/**
 * GET /api/catalog/scraper
 * Returns latest standalone Python scraper job status & brand-wise progress.
 */
export async function GET() {
  try {
    await requireFeature("product_catalog", "view");
    const latest = await prisma.catalogScraperJob.findFirst({
      orderBy: { createdAt: "desc" },
    });

    if (
      latest &&
      (latest.status === "RUNNING" || latest.status === "PAUSING") &&
      !isProcessAlive(latest.pid) &&
      Date.now() - new Date(latest.updatedAt).getTime() > 90_000
    ) {
      const reconciled = await prisma.catalogScraperJob.update({
        where: { id: latest.id },
        data: {
          status: "PAUSED",
          pausedAt: new Date(),
          lastError: latest.lastError || "Worker process stopped; click Resume to continue.",
        },
      });
      return successResponse({ job: reconciled, workerAlive: false });
    }

    return successResponse({
      job: latest,
      workerAlive: latest ? isProcessAlive(latest.pid) : false,
    });
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    log.error("GET /api/catalog/scraper failed", err);
    return errorResponse("Failed to load scraper status", 500);
  }
}

/**
 * POST /api/catalog/scraper
 * Start, Pause, Resume, or Retry Failed on the standalone Python scraper.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("product_catalog", "fetch");
    const body = await req.json().catch(() => ({}));
    const parsed = ActionSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid scraper action", 400);
    }

    const { action, mode, brandFilter, force } = parsed.data;
    const active = await prisma.catalogScraperJob.findFirst({
      where: { status: { in: ["RUNNING", "PAUSING"] } },
      orderBy: { createdAt: "desc" },
    });

    if (action === "pause") {
      if (!active) {
        return errorResponse("No running scraper job to pause", 400);
      }
      const updated = await prisma.catalogScraperJob.update({
        where: { id: active.id },
        data: { status: "PAUSING" },
      });
      return successResponse({ job: updated, message: "Pause requested; worker will stop cleanly after current batch." });
    }

    if (active && isProcessAlive(active.pid)) {
      return errorResponse("A scraper job is already running. Pause it before starting a new one.", 409);
    }

    if (action === "resume") {
      const paused = await prisma.catalogScraperJob.findFirst({
        where: { status: { in: ["PAUSED", "FAILED", "PAUSING"] } },
        orderBy: { createdAt: "desc" },
      });
      if (!paused) {
        return errorResponse("No paused or interrupted scraper job found to resume", 400);
      }
      const resumeMode = paused.mode === "ALL" ? "MISSING" : paused.mode;
      const pid = spawnDetachedScraper(paused.id, resumeMode, paused.brandFilter, false);
      const updated = await prisma.catalogScraperJob.update({
        where: { id: paused.id },
        data: { status: "RUNNING", pid, pausedAt: null, lastError: null },
      });
      return successResponse({ job: updated, message: "Standalone Python scraper resumed." });
    }

    const runMode = action === "retry_failed" ? "RETRY_FAILED" : mode || "MISSING";
    const job = await prisma.catalogScraperJob.create({
      data: {
        status: "RUNNING",
        mode: runMode,
        brandFilter: brandFilter?.trim() || null,
        startedById: user.id,
        startedAt: new Date(),
      },
    });

    const pid = spawnDetachedScraper(job.id, runMode, job.brandFilter, Boolean(force));
    const updated = await prisma.catalogScraperJob.update({
      where: { id: job.id },
      data: { pid },
    });

    return successResponse({ job: updated, message: `Standalone Python scraper started (${runMode}).` });
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    log.error("POST /api/catalog/scraper failed", err);
    return errorResponse("Failed to control scraper", 500);
  }
}
