/**
 * Image Optimization Worker
 *
 * Processes jobs from image_optimization_jobs: downloads the original image,
 * resizes with sharp, uploads the optimized variant to Storage, and updates
 * the corresponding equipment_photos.optimized_storage_path or
 * sites.optimized_storage_path column.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

// ── Config ─────────────────────────────────────────────────────────────────────
const OPT_EQUIPMENT_MAX_PX = 900;
const OPT_EQUIPMENT_QUALITY = 78;
const OPT_AERIAL_MAX_W = 1200;
const OPT_AERIAL_MAX_H = 800;
const OPT_AERIAL_QUALITY = 82;
const MAX_ATTEMPTS = 3;

// ── Types ──────────────────────────────────────────────────────────────────────
interface OptimizationJob {
  id: string;
  kind: "equipment_photo" | "aerial";
  photo_id: string | null;
  site_id: string | null;
  source_path: string;
  attempts: number;
  last_error: string | null;
  locked_at: string | null;
  locked_by: string | null;
  created_at: string;
  completed_at: string | null;
}

// ── Helpers ────────────────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function markJobComplete(
  supabase: SupabaseClient,
  jobId: string,
) {
  const { error } = await supabase
    .from("image_optimization_jobs")
    .update({ completed_at: new Date().toISOString() })
    .eq("id", jobId);
  if (error) console.error(`[optimize] Failed to mark job ${jobId} complete:`, error.message);
}

async function markJobFailed(
  supabase: SupabaseClient,
  jobId: string,
  attempts: number,
  lastError: string,
) {
  if (attempts >= MAX_ATTEMPTS) {
    // Give up — leave locked so it won't be retried, but record the error
    const { error } = await supabase
      .from("image_optimization_jobs")
      .update({ last_error: lastError })
      .eq("id", jobId);
    if (error) console.error(`[optimize] Failed to update failed job ${jobId}:`, error.message);
    console.warn(`[optimize] Job ${jobId} exhausted ${MAX_ATTEMPTS} attempts — giving up`);
    return;
  }
  // Unlock for retry
  const { error } = await supabase
    .from("image_optimization_jobs")
    .update({ locked_at: null, locked_by: null, last_error: lastError })
    .eq("id", jobId);
  if (error) console.error(`[optimize] Failed to requeue job ${jobId}:`, error.message);
}

// ── Job processor ──────────────────────────────────────────────────────────────
export async function processOptimizationJob(
  job: OptimizationJob,
  supabase: SupabaseClient,
): Promise<void> {
  const { id: jobId, kind, photo_id, site_id, source_path, attempts } = job;
  console.log(`[optimize] Processing job ${jobId} (kind=${kind}, attempt ${attempts})`);

  try {
    // 1. Download original from Storage
    const { data: blob, error: downloadError } = await supabase.storage
      .from("equipment-photos")
      .download(source_path);

    if (downloadError || !blob) {
      throw new Error(`Download failed: ${downloadError?.message ?? "no data"}`);
    }

    const raw = Buffer.from(await blob.arrayBuffer());

    // 2. Resize with sharp
    const sharp = (await import("sharp")).default;
    let optBuffer: Buffer;

    if (kind === "aerial") {
      optBuffer = await sharp(raw)
        .rotate()
        .resize(OPT_AERIAL_MAX_W, OPT_AERIAL_MAX_H, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: OPT_AERIAL_QUALITY, mozjpeg: true })
        .toBuffer();
    } else {
      optBuffer = await sharp(raw)
        .rotate()
        .resize(OPT_EQUIPMENT_MAX_PX, OPT_EQUIPMENT_MAX_PX, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: OPT_EQUIPMENT_QUALITY, mozjpeg: true })
        .toBuffer();
    }

    // 3. Determine optimized storage path
    let optimizedPath: string;
    if (kind === "aerial" && site_id) {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      optimizedPath = `optimized/aerial/${site_id}/${ts}.jpg`;
    } else if (kind === "equipment_photo" && photo_id) {
      optimizedPath = `optimized/equipment/${photo_id}.jpg`;
    } else {
      throw new Error(`Missing reference id for kind=${kind}`);
    }

    // 4. Upload optimized variant
    const { error: uploadError } = await supabase.storage
      .from("equipment-photos")
      .upload(optimizedPath, optBuffer, {
        upsert: true,
        contentType: "image/jpeg",
      });

    if (uploadError) {
      throw new Error(`Optimized upload failed: ${uploadError.message}`);
    }

    // 5. Update the source row with the optimized path
    if (kind === "equipment_photo" && photo_id) {
      const { error: updateErr } = await supabase
        .from("equipment_photos")
        .update({ optimized_storage_path: optimizedPath })
        .eq("id", photo_id);
      if (updateErr) throw new Error(`equipment_photos update failed: ${updateErr.message}`);
    } else if (kind === "aerial" && site_id) {
      const { error: updateErr } = await supabase
        .from("sites")
        .update({ optimized_storage_path: optimizedPath })
        .eq("id", site_id);
      if (updateErr) throw new Error(`sites update failed: ${updateErr.message}`);
    }

    // 6. Mark job complete
    await markJobComplete(supabase, jobId);
    console.log(`[optimize] Job ${jobId} complete — ${optimizedPath} (${optBuffer.length} bytes)`);
  } catch (err: unknown) {
    const errorMessage = String((err as any)?.message ?? err);
    console.error(`[optimize] Job ${jobId} failed:`, errorMessage);
    await markJobFailed(supabase, jobId, attempts, errorMessage);
  }
}

// ── Poll loop ──────────────────────────────────────────────────────────────────
let polling = false;

export async function optimizationPollLoop(
  supabase: SupabaseClient,
  workerId: string,
  intervalMs: number,
  shouldStop: () => boolean,
) {
  if (polling) return;
  polling = true;

  console.log("[optimize] Poll loop started");

  while (!shouldStop()) {
    try {
      const { data: jobs, error } = await supabase.rpc("claim_next_optimization_job", {
        p_worker_id: workerId,
      });

      if (error) {
        console.error("[optimize] claim_next_optimization_job error:", error.message);
        await sleep(intervalMs);
        continue;
      }

      const job = (jobs as OptimizationJob[] | null)?.[0];
      if (!job) {
        await sleep(intervalMs);
        continue;
      }

      await processOptimizationJob(job, supabase);
      // No sleep after a successful claim — immediately check for more
    } catch (err) {
      console.error("[optimize] Unexpected poll error:", err);
      await sleep(intervalMs);
    }
  }

  polling = false;
  console.log("[optimize] Poll loop stopped");
}
