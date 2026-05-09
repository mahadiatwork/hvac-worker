/**
 * Worker-side renderer — self-contained copy of lib/reports/render.ts.
 * No Next.js imports; uses plain Node.js and the packages listed in
 * worker/package.json.
 *
 * Keep in sync with lib/reports/render.ts (shared logic).
 * The only difference: this file imports _document and _docx via relative paths.
 */

import React from "react";
import { renderToBuffer } from "@react-pdf/renderer";
import type { SupabaseClient } from "@supabase/supabase-js";
// These are imported from the monorepo root — worker tsconfig paths resolve them
import { HvacDocument, type EquipmentUnit } from "../../app/api/reports/_document";
import { generateDocxReport } from "../../app/api/reports/_docx";

// ── Config ─────────────────────────────────────────────────────────────────────
const PDF_RENDER_TIMEOUT_MS = 120_000; // worker has no serverless 60s cap
const IMAGE_FETCH_TIMEOUT_MS = 10_000;
const IMAGE_MAX_PX = 700;
const IMAGE_JPEG_QUALITY = 72;
const SUPPORTED_REPORT_IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png"]);

// ── Types ──────────────────────────────────────────────────────────────────────
export interface ReportPayload {
  userId: string;
  siteId: string;
  format: "pdf" | "docx";
  isDraft: boolean;
  siteName?: string;
  clientName?: string;
  clientEmail?: string;
  clientPhone?: string;
  siteAddress?: string;
  contractor?: {
    name?: string;
    title?: string;
    phone?: string;
    email?: string;
    address?: string;
  };
}

export interface RenderResult {
  buffer: Buffer;
  filename: string;
  contentType: string;
}

/** Shape for passing pre-fetched image data to React-PDF <Image>. */
export type PdfImage = { data: Buffer; format: "jpg" | "png" };

// ── Helpers ────────────────────────────────────────────────────────────────────
const toText = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  const t = String(v);
  return t.trim().length > 0 ? t : "";
};

const getPathExtension = (storagePath: string): string => {
  const clean = storagePath.split(/[?#]/, 1)[0] ?? "";
  const segment = clean.split("/").pop() ?? "";
  const dotIdx = segment.lastIndexOf(".");
  if (dotIdx < 0 || dotIdx === segment.length - 1) return "";
  return segment.slice(dotIdx + 1).toLowerCase();
};

const supportsReportImageFormat = (p: string) =>
  SUPPORTED_REPORT_IMAGE_EXTENSIONS.has(getPathExtension(p));

type DetectedImageFormat = "jpeg" | "png";

const detectImageFormat = (buf: Buffer): DetectedImageFormat | null => {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return "png";
  return null;
};

const sanitizeJpeg = (buf: Buffer): Buffer | null => {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const out: Buffer[] = [Buffer.from([0xff, 0xd8])];
  let pos = 2;
  while (pos < buf.length - 1) {
    if (buf[pos] !== 0xff) return null;
    let marker = buf[pos + 1];
    while (marker === 0xff && pos + 2 < buf.length) { pos += 1; marker = buf[pos + 1]; }
    if ([0xd0,0xd1,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0x01].includes(marker)) {
      out.push(buf.slice(pos, pos + 2)); pos += 2; continue;
    }
    if (marker === 0xd9) { out.push(buf.slice(pos, pos + 2)); break; }
    if (marker === 0xda) { out.push(buf.slice(pos)); break; }
    if (pos + 4 > buf.length) return null;
    const segLen = (buf[pos + 2] << 8) | buf[pos + 3];
    if (segLen < 2 || pos + 2 + segLen > buf.length) return null;
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) { pos += 2 + segLen; continue; }
    out.push(buf.slice(pos, pos + 2 + segLen));
    pos += 2 + segLen;
  }
  const result = Buffer.concat(out as unknown as Uint8Array[]);
  if (result.length < 4 || result[0] !== 0xff || result[1] !== 0xd8) return null;
  return result;
};

const bufferToDataUrl = (buf: Buffer, format: DetectedImageFormat): string =>
  `data:${format === "jpeg" ? "image/jpeg" : "image/png"};base64,${buf.toString("base64")}`;

const resizeImage = async (raw: Buffer, format: DetectedImageFormat): Promise<{ buf: Buffer; format: DetectedImageFormat }> => {
  try {
    const sharp = (await import("sharp")).default;
    const resized = await sharp(raw)
      .resize(IMAGE_MAX_PX, IMAGE_MAX_PX, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: IMAGE_JPEG_QUALITY, mozjpeg: true })
      .toBuffer();
    return { buf: resized, format: "jpeg" };
  } catch {
    return { buf: raw, format };
  }
};

/**
 * Fetch an image as a PdfImage (Buffer + format) for React-PDF.
 *
 * If an optimized_storage_path is available, downloads that directly
 * from Supabase Storage (no resize, no base64). Otherwise falls back
 * to the original path via signed URL + sharp resize.
 * (backward compatible during migration).
 */
const fetchImageAsBuffer = async (
  supabase: SupabaseClient,
  optimizedPath: string | null | undefined,
  originalPath: string,
  label: string,
): Promise<PdfImage | null> => {
  // ── Optimized path: download directly from Storage (no resize, no base64) ──
  if (optimizedPath) {
    try {
      const { data: blob, error: dlError } = await supabase.storage
        .from("equipment-photos")
        .download(optimizedPath);
      if (dlError || !blob) {
        console.warn(`[render/photos] ${label}: optimized download failed, falling back: ${dlError?.message}`);
      } else {
        const buf = Buffer.from(await blob.arrayBuffer());
        return { data: buf, format: "jpg" };
      }
    } catch (err) {
      console.warn(`[render/photos] ${label}: optimized download error, falling back`, err);
    }
  }

  // ── Fallback: original via signed URL + sharp resize ──
  const { data: signedRows, error: signError } = await supabase.storage
    .from("equipment-photos")
    .createSignedUrls([originalPath], 60 * 60);
  if (signError || !signedRows?.[0]?.signedUrl) {
    console.warn(`[render/photos] ${label}: could not sign original URL`);
    return null;
  }

  const url = signedRows[0].signedUrl;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) { console.warn(`[render/photos] ${label}: HTTP ${res.status}`); return null; }
    const raw = Buffer.from(await res.arrayBuffer());
    const format = detectImageFormat(raw);
    if (!format) { console.warn(`[render/photos] ${label}: unrecognized format`); return null; }
    const { buf, format: finalFormat } = await resizeImage(raw, format);
    if (finalFormat === "jpeg") {
      return { data: buf, format: "jpg" };
    }
    return { data: buf, format: finalFormat };
  } catch (err) {
    console.warn(`[render/photos] ${label}: fetch failed`, err);
    return null;
  }
};

const isTransientNetworkError = (err: unknown) => {
  const blob = `${(err as any)?.message ?? ""}\n${(err as any)?.details ?? ""}`.toLowerCase();
  return blob.includes("fetch failed") || blob.includes("econnreset") ||
    blob.includes("etimedout") || blob.includes("timeout") ||
    blob.includes("tls connection was established");
};

const withRetry = async <T>(label: string, fn: () => Promise<T>, retries = 2): Promise<T> => {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try { return await fn(); } catch (err) {
      lastErr = err;
      if (!isTransientNetworkError(err) || attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      console.warn(`[render/retry] ${label} attempt ${attempt + 1}`);
    }
  }
  throw lastErr;
};

const pickFinalField = (final: unknown, path: string): unknown => {
  const parts = path.split(".");
  let cur: unknown = final;
  for (const p of parts) cur = (cur as any)?.[p];
  return cur;
};

// ── Main ───────────────────────────────────────────────────────────────────────
export async function renderReportToBuffer(
  payload: ReportPayload,
  supabase: SupabaseClient,
): Promise<RenderResult> {
  const t0 = Date.now();
  const {
    siteId, format, isDraft,
    clientName: overrideClientName,
    clientEmail: overrideEmail,
    clientPhone: overridePhone,
    siteAddress: overrideSiteAddress,
    contractor: contractorOverride,
  } = payload;

  const [
    { data: site, error: siteError },
    { data: equipmentRows, error: equipmentError },
    { data: typeRows },
  ] = await withRetry("phase1-db", () =>
    Promise.all([
      supabase.from("sites").select("id, client_id, name, address, site_photo_path, map_image_path, optimized_storage_path").eq("id", siteId).single(),
      supabase.from("equipment").select("*").eq("site_id", siteId).order("tag", { ascending: true }),
      supabase.from("equipment_types").select("id, code, display_name, category"),
    ]).then((results) => {
      if (isTransientNetworkError(results[0].error)) throw results[0].error;
      if (isTransientNetworkError(results[1].error)) throw results[1].error;
      return results;
    })
  );

  if (siteError || !site) throw new Error(siteError?.message ?? "Site not found");
  if (equipmentError) throw new Error(equipmentError.message ?? "Failed to fetch equipment");

  const rows = (equipmentRows ?? []) as any[];
  const eqIds = rows.map((r) => String(r.id)).filter(Boolean);

  const hasAllClientOverrides =
    typeof overrideClientName === "string" && typeof overrideEmail === "string" && typeof overridePhone === "string";

  const [{ data: client, error: clientError }, { data: photoRows }] = await Promise.all([
    hasAllClientOverrides
      ? Promise.resolve({ data: { id: "", name: overrideClientName!, email: overrideEmail!, phone: overridePhone! }, error: null })
      : supabase.from("clients").select("id, name, email, phone").eq("id", site.client_id).single(),
    eqIds.length > 0
      ? supabase.from("equipment_photos").select("id, equipment_id, photo_type, storage_path, optimized_storage_path, created_at").in("equipment_id", eqIds).order("created_at", { ascending: false })
      : Promise.resolve({ data: [] as any[] }),
  ]);

  if (!hasAllClientOverrides && (clientError || !client)) throw new Error("Client not found");

  const clientName = overrideClientName?.trim() || client?.name || "Client";
  const clientEmail = typeof overrideEmail === "string" ? overrideEmail.trim() : toText(client?.email);
  const clientPhone = typeof overridePhone === "string" ? overridePhone.trim() : toText(client?.phone);
  const siteName = site?.name ?? "Site";
  const siteAddressLine = overrideSiteAddress?.trim() || site?.address || "";

  const typeInfoById: Record<string, { displayName: string; code?: string; category?: string }> =
    (typeRows ?? []).reduce((acc: any, t: any) => {
      if (!t?.id) return acc;
      acc[String(t.id)] = {
        displayName: String(t.display_name ?? "Equipment"),
        code: t.code != null ? String(t.code) : undefined,
        category: t.category != null ? String(t.category) : undefined,
      };
      return acc;
    }, {});

  const sitePhotoStoragePath = (() => {
    const raw = toText((site as any)?.site_photo_path);
    return raw && supportsReportImageFormat(raw) ? raw : "";
  })();
  const mapImageStoragePath = (() => {
    const raw = toText((site as any)?.map_image_path);
    return raw && supportsReportImageFormat(raw) ? raw : "";
  })();
  // sites.optimized_storage_path is for the aerial/map image
  const aerialOptPath = toText((site as any)?.optimized_storage_path) || null;

  const unitStorageByEq: Record<string, string> = {};
  const unitOptByEq: Record<string, string | null> = {};
  for (const p of (photoRows ?? []) as any[]) {
    const eqId = String(p.equipment_id ?? "");
    if (!eqId) continue;
    const storagePath = toText(p.storage_path);
    if (!storagePath || !supportsReportImageFormat(storagePath)) continue;
    if (p.photo_type === "unit" && unitStorageByEq[eqId] === undefined) {
      unitStorageByEq[eqId] = storagePath;
      unitOptByEq[eqId] = toText(p.optimized_storage_path) || null;
    }
  }

  // ── Phase 3: parallel image fetch (optimized-first, fallback to original) ──
  const t3 = Date.now();
  const unitPhotoEntries = Object.entries(unitStorageByEq)
    .map(([eqId, path]) => ({ eqId, optPath: unitOptByEq[eqId] ?? null, origPath: path }))
    .filter((e) => !!e.origPath) as { eqId: string; optPath: string | null; origPath: string }[];

  const [sitePhotoImage, mapImageImage, ...unitPhotoResults] = await Promise.all([
    sitePhotoStoragePath
      ? fetchImageAsBuffer(supabase, null, sitePhotoStoragePath, "site photo") : Promise.resolve(null),
    mapImageStoragePath
      ? fetchImageAsBuffer(supabase, aerialOptPath, mapImageStoragePath, "map image") : Promise.resolve(null),
    ...unitPhotoEntries.map(({ eqId, optPath, origPath }) =>
      fetchImageAsBuffer(supabase, optPath, origPath, `unit ${eqId}`).then((img) => ({ eqId, img }))
    ),
  ]);

  const unitPhotoImageByEq: Record<string, PdfImage | null> = {};
  for (const r of unitPhotoResults as { eqId: string; img: PdfImage | null }[]) {
    unitPhotoImageByEq[r.eqId] = r.img;
  }
  console.log(`[render/perf] Phase 3 (image fetch): ${Date.now() - t3}ms`);

  const equipment: EquipmentUnit[] = rows.map((row) => {
    const eqId = String(row.id ?? "");
    const final = row.final ?? row.extracted ?? null;
    const condRaw = row.condition_final ?? row.condition_auto;
    const condStr = condRaw == null ? "Unknown" : String(condRaw);
    const allowed: Array<EquipmentUnit["condition"]> = ["Good", "Fair", "Poor", "End of Life", "Unknown"];
    const condition = (allowed.includes(condStr as any) ? condStr : "Unknown") as EquipmentUnit["condition"];
    const voltageV = toText(pickFinalField(final, "electrical.voltage.value") || pickFinalField(final, "voltage"));
    const phase = toText(pickFinalField(final, "electrical.phase.value") || pickFinalField(final, "phase"));
    const freq = toText(pickFinalField(final, "electrical.frequency.value") || pickFinalField(final, "frequency") || pickFinalField(final, "hertz"));
    const capVal = pickFinalField(final, "capacity.value");
    const capUnit = pickFinalField(final, "capacity.units");
    const capValText = capVal != null ? String(capVal).trim() : "";
    const capUnitText = capUnit != null ? String(capUnit).trim() : "";
    return {
      id: eqId,
      unitTag: toText(row.tag),
      equipmentType: typeInfoById[String(row.type_id)]?.displayName ?? "Equipment",
      equipmentTypeCode: typeInfoById[String(row.type_id)]?.code,
      equipmentTypeCategory: typeInfoById[String(row.type_id)]?.category,
      make: toText(row.make),
      model: toText(row.model),
      serial: toText(row.serial),
      mfgYear: toText(row.mfg_year),
      electricalVoltageV: voltageV,
      electricalPhase: phase,
      electricalFrequencyHz: freq,
      capacityText: capValText ? (capUnitText ? `${capValText} ${capUnitText}` : capValText) : "",
      refrigerantText: toText(pickFinalField(final, "refrigerant.value")),
      gasInputText: "",
      ageYears: toText(row.age_years),
      expectedLifeYears: toText(row.expected_life_years),
      remainingLifeYears: toText(row.remaining_years),
      condition,
      unitPhoto: unitPhotoImageByEq[eqId] ?? null,
      nameplatePhotoUrl: null,
      roofX: row.roof_x != null ? Number(row.roof_x) : null,
      roofY: row.roof_y != null ? Number(row.roof_y) : null,
      roofLabelX: row.roof_label_x != null ? Number(row.roof_label_x) : null,
      roofLabelY: row.roof_label_y != null ? Number(row.roof_label_y) : null,
    };
  });

  const today = new Date().toLocaleDateString("en-US", { year: "numeric", month: "short", day: "2-digit" });
  const addressSlug = siteAddressLine
    ? siteAddressLine.split(",")[0].trim().replace(/[^a-z0-9 ]/gi, "").replace(/\s+/g, " ").trim()
    : siteName.replace(/[^a-z0-9 ]/gi, "").trim();
  const baseFilename = `HVAC Report - ${addressSlug}.${format}`;
  const safeFilename = (isDraft ? `DRAFT - ${baseFilename}` : baseFilename).replace(/[^a-z0-9 .\-_]/gi, "_");

  console.log(`[render/perf] Total pre-render time: ${Date.now() - t0}ms`);

  const docProps = {
    clientName, siteName, siteAddress: siteAddressLine, clientEmail, clientPhone,
    sitePhotoImage, today, equipment, mapImageImage,
    contractor: contractorOverride, isDraft,
  };

  if (format === "docx") {
    const docxBuffer = await generateDocxReport(docProps);
    return {
      buffer: Buffer.isBuffer(docxBuffer) ? docxBuffer : Buffer.from(docxBuffer as Uint8Array),
      filename: safeFilename,
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };
  }

  const doc = React.createElement(HvacDocument as any, docProps) as any;
  const pdfBuffer = await Promise.race([
    renderToBuffer(doc),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`PDF rendering timed out after ${PDF_RENDER_TIMEOUT_MS}ms`)), PDF_RENDER_TIMEOUT_MS)
    ),
  ]);

  return {
    buffer: Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer as Uint8Array),
    filename: safeFilename,
    contentType: "application/pdf",
  };
}
