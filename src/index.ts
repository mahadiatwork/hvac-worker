/**
 * HVAC Report Worker
 *
 * Polls the report_jobs table via the claim_next_report_job RPC,
 * renders each PDF/DOCX, uploads to Supabase Storage, and inserts
 * a notification for the requesting user.
 *
 * Required env vars:
 *   SUPABASE_URL               — e.g. https://xhltotufcmzktpievkzf.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY  — service role JWT (full database access)
 *   WORKER_ID                  — unique identifier for this worker instance
 *   PORT                       — HTTP server port (set by Render automatically)
 *   NEXT_PUBLIC_APP_URL        — base URL of the Next.js app (for notification links)
 */

import http from "http";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { renderReportToBuffer, type ReportPayload } from "./render";
import { optimizationPollLoop } from "./optimize";

// ── Config ─────────────────────────────────────────────────────────────────────
const SUPABASE_URL = process.env.SUPABASE_URL ?? "";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
const WORKER_ID = process.env.WORKER_ID ?? `worker-${process.pid}`;
const PORT = parseInt(process.env.PORT ?? "3001", 10);
const APP_URL = (process.env.NEXT_PUBLIC_APP_URL ?? "").replace(/\/$/, "");
const POLL_INTERVAL_MS = 2_000;
const MAX_ATTEMPTS = 3;
const STORAGE_BUCKET = "reports";

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("[worker] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
  process.exit(1);
}

// ── Supabase admin client (service-role — bypasses RLS for writes) ─────────────
const adminClient: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

// ── Helpers ────────────────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function markReport(
  reportId: string,
  status: "processing" | "ready" | "failed",
  extra: {
    storage_path?: string;
    file_size_bytes?: number;
    error_message?: string;
  } = {}
) {
  const now = new Date().toISOString();
  const update: Record<string, unknown> = { status };
  if (status === "processing") update.started_at = now;
  if (status === "ready" || status === "failed") update.completed_at = now;
  if (extra.storage_path) update.storage_path = extra.storage_path;
  if (extra.file_size_bytes != null) update.file_size_bytes = extra.file_size_bytes;
  if (extra.error_message) update.error_message = extra.error_message;

  const { error } = await adminClient.from("reports").update(update).eq("id", reportId);
  if (error) console.error(`[worker] Failed to mark report ${reportId} as ${status}:`, error.message);
}

async function insertNotification(userId: string, notification: {
  type: string;
  title: string;
  body: string;
  link?: string;
}) {
  const { error } = await adminClient.from("notifications").insert({
    user_id: userId,
    type: notification.type,
    title: notification.title,
    body: notification.body,
    link: notification.link ?? null,
  });
  if (error) console.error("[worker] Failed to insert notification:", error.message);
}

async function requeueJob(jobId: string, reportId: string, attempts: number, lastError: string) {
  if (attempts >= MAX_ATTEMPTS) {
    console.warn(`[worker] Job ${jobId} exhausted ${MAX_ATTEMPTS} attempts — giving up`);
    return;
  }
  // Unlock the job so it can be claimed again on the next poll
  const { error } = await adminClient
    .from("report_jobs")
    .update({ locked_at: null, locked_by: null, last_error: lastError })
    .eq("id", jobId);
  if (error) console.error("[worker] Failed to requeue job:", error.message);
}

// ── Job processor ──────────────────────────────────────────────────────────────
async function processJob(job: {
  id: string;
  report_id: string;
  payload: ReportPayload & { siteName?: string };
  attempts: number;
}) {
  const { id: jobId, report_id: reportId, payload, attempts } = job;
  const { userId, format, isDraft } = payload;
  const siteName = payload.siteName ?? payload.siteAddress ?? "your site";

  console.log(`[worker] Processing job ${jobId} for report ${reportId} (attempt ${attempts})`);
  await markReport(reportId, "processing");

  try {
    // Render using service-role client (can read all tables needed)
    const { buffer, filename, contentType } = await renderReportToBuffer(payload, adminClient);

    // Upload to Storage
    const storagePath = `${userId}/${reportId}.${format}`;
    const { error: uploadError } = await adminClient.storage
      .from(STORAGE_BUCKET)
      .upload(storagePath, buffer, { contentType, upsert: true });

    if (uploadError) throw new Error(`Storage upload failed: ${uploadError.message}`);

    await markReport(reportId, "ready", {
      storage_path: storagePath,
      file_size_bytes: buffer.length,
    });

    await insertNotification(userId, {
      type: "report_ready",
      title: "Report ready",
      body: `Your HVAC report for ${siteName} is ready to download.`,
      link: `${APP_URL}/reports/${reportId}`,
    });

    console.log(`[worker] Job ${jobId} completed — ${filename} (${buffer.length} bytes)`);
  } catch (err: unknown) {
    const errorMessage = String((err as any)?.message ?? err);
    console.error(`[worker] Job ${jobId} failed:`, errorMessage);

    await markReport(reportId, "failed", { error_message: errorMessage });
    await insertNotification(userId, {
      type: "report_failed",
      title: "Report generation failed",
      body: `We could not generate the HVAC report for ${siteName}. Please try again.`,
      link: `${APP_URL}/reports`,
    });

    // Unlock for retry if within attempt limit
    await requeueJob(jobId, reportId, attempts, errorMessage);
  }
}

// ── Poll loop ──────────────────────────────────────────────────────────────────
let polling = false;
let shouldStop = false;

async function pollLoop() {
  if (polling) return; // Prevent overlapping runs from /wake calls
  polling = true;

  console.log("[worker] Poll loop started");

  while (!shouldStop) {
    try {
      const { data: jobs, error } = await adminClient.rpc("claim_next_report_job", {
        p_worker_id: WORKER_ID,
      });

      if (error) {
        console.error("[worker] claim_next_report_job error:", error.message);
        await sleep(POLL_INTERVAL_MS);
        continue;
      }

      const job = (jobs as any[] | null)?.[0];
      if (!job) {
        await sleep(POLL_INTERVAL_MS);
        continue;
      }

      await processJob(job);
      // No sleep after a successful claim — immediately check for more
    } catch (err) {
      console.error("[worker] Unexpected poll error:", err);
      await sleep(POLL_INTERVAL_MS);
    }
  }

  polling = false;
  console.log("[worker] Poll loop stopped");
}

// ── HTTP server (/wake + /healthz) ─────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const url = req.url ?? "/";
  const method = req.method ?? "GET";

  if (url === "/healthz" && method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", workerId: WORKER_ID, uptime: process.uptime() }));
    return;
  }

  if (url === "/wake" && method === "POST") {
    // Trigger the poll loop if not already running
    if (!polling) {
      void pollLoop();
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "woken" }));
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(PORT, () => {
  console.log(`[worker] HTTP server listening on port ${PORT}`);
  // Start report poll loop on startup
  void pollLoop();
  // Start image optimization poll loop (runs concurrently)
  void optimizationPollLoop(adminClient, WORKER_ID, POLL_INTERVAL_MS, () => shouldStop);
});

// ── Graceful shutdown ──────────────────────────────────────────────────────────
const shutdown = () => {
  console.log("[worker] Shutting down...");
  shouldStop = true;
  server.close(() => process.exit(0));
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
