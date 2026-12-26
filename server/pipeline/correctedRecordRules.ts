/**
 * Corrected-dataset record rules — the canonical HITL → SFT chat-format transform.
 *
 * These rules were derived on 2026-12-22 by byte-level comparison of the
 * 2026-12-08 `*_corrected_*.jsonl` snapshot against the live HITL database:
 *
 *  - layout_analysis assistant = { ...page.layout_metadata, ...layout_correction }
 *    with `confidence` forced to 100 (human-verified).
 *  - humanChangedFields = sorted keys where the correction value differs from
 *    the page's model layout metadata.
 *  - bbox_detection assistant = { regions: [...] } cleaned from regions_correction
 *    to exactly {sequence, type, label, bbox}; bbox coordinates are rendered as
 *    floats (0 -> 0.0) as the historical writer did.
 *  - bbox user context is built from the MODEL-original page.layout_metadata
 *    (buildLayoutContextForBbox), never the human-corrected layout.
 *  - Corrections may be double-encoded (JSON string of JSON text) — parse in a loop.
 *  - Serialization is Python-json.dumps-compatible (", " / ": " separators,
 *    non-ASCII escaped) so regenerated files are byte-compatible with the
 *    historical datasets and do not shift the training output distribution.
 */

export type CorrectedStage = "layout_analysis" | "bbox_detection";

export const LAYOUT_USER_INSTRUCTION =
  "Classify the layout type and structure of this page. Reply with ONLY a JSON object — start with { and end with }.";

export const BBOX_USER_INSTRUCTION =
  "Identify all distinct content regions on this page. Reply with ONLY a JSON object — start with { and end with }.";

/** Loop-parse values that may be JSON strings of JSON text (double-encoding seen in DB). */
export function parseJsonish(value: unknown): unknown {
  let v = value;
  for (let i = 0; i < 3 && typeof v === "string"; i++) {
    try {
      v = JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

/** Sorted list of fields the human actually changed vs the model's layout metadata. */
export function humanChangedFields(
  correction: Record<string, unknown>,
  pageMeta: Record<string, unknown>,
): string[] {
  return Object.keys(correction)
    .filter(k => pageMeta[k] !== correction[k])
    .sort();
}

/** Human-corrected layout assistant payload: page meta overridden by correction, confidence := 100. */
export function buildLayoutAssistant(
  pageMeta: Record<string, unknown>,
  correction: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...pageMeta, ...correction };
  merged.confidence = 100;
  return merged;
}

export interface CleanRegion {
  sequence: number;
  type: string;
  label: string;
  bbox: { x: number; y: number; w: number; h: number };
}

/** Normalize raw regions_correction entries to the canonical 4-key shape. */
export function cleanRegions(raw: unknown[]): CleanRegion[] {
  return raw.map((entry, i) => {
    const r = (entry ?? {}) as Record<string, any>;
    return {
      sequence: r.sequence ?? i + 1,
      type: r.type ?? r.regionType ?? "paragraph",
      label: r.label ?? "",
      bbox: r.bbox,
    };
  });
}

// ─── Python-json.dumps-compatible serialization ────────────────────────────────

function escapeNonAscii(s: string): string {
  // Mirror Python json.dumps ensure_ascii=True for chars outside BMP-safe ASCII range.
  return s.replace(/[\u007f-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function escStr(s: string): string {
  return escapeNonAscii(JSON.stringify(s));
}

/** Force a number to render with at least one decimal (0 -> "0.0"), like Python float repr. */
export function forceFloat(v: unknown): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new Error(`non-finite bbox coordinate: ${String(v)}`);
  return Number.isInteger(n) ? n.toFixed(1) : String(n);
}

/** Python-style compact JSON for the layout assistant (insertion order preserved). */
export function pyJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in payload");
    return String(value);
  }
  if (typeof value === "string") return escStr(value);
  if (Array.isArray(value)) return "[" + value.map(pyJsonStringify).join(", ") + "]";
  if (typeof value === "object") {
    const parts = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => escStr(k) + ": " + pyJsonStringify(v),
    );
    return "{" + parts.join(", ") + "}";
  }
  return "null";
}

/** Canonical bbox assistant payload string: {"regions": [...]} with float bbox coords.
 *  Bbox key order is preserved from the source (jsonb order h,w,x,y for single-encoded
 *  rows; x,y,w,h for double-encoded console strings) — matching the promoted files. */
export function bboxAssistantJson(regions: CleanRegion[]): string {
  const items = regions.map(r => {
    const bb = (r.bbox ?? {}) as Record<string, unknown>;
    const bbJson =
      "{" + Object.entries(bb).map(([k, v]) => escStr(k) + ": " + forceFloat(v)).join(", ") + "}";
    return (
      `{"sequence": ${r.sequence}, "type": ${escStr(r.type)}, "label": ${escStr(r.label)}, ` +
      `"bbox": ${bbJson}}`
    );
  });
  return `{"regions": [${items.join(", ")}]}`;
}

export interface CorrectedPageInput {
  documentId: number;
  pageId: number;
  pageNumber: number;
  datasetSplit?: string | null;
  pageLayoutMetadata?: Record<string, unknown> | null;
  layoutCorrection?: unknown;
  regionsCorrection?: unknown;
  correctedBy?: number | null;
  correctedAt?: string | null;
}

export interface CorrectedRecord {
  messages: Array<
    | { role: "system"; content: string }
    | { role: "user"; content: Array<{ type: "text"; text: string } | { type: "image"; image: string }> }
    | { role: "assistant"; content: string }
  >;
  metadata: Record<string, unknown>;
}

/**
 * Build the corrected-record for one page/stage WITHOUT the image payload.
 * `imageDataUrl` is injected by the caller (file IO lives in the orchestration layer).
 * Returns null when the page does not qualify for this stage.
 */
export function buildCorrectedRecordText(
  stage: CorrectedStage,
  input: CorrectedPageInput,
  imageDataUrl: string,
  prompts: { layout: string; bbox: string; layoutContext: (meta: Record<string, unknown>, cols: number) => string | undefined },
): CorrectedRecord | null {
  const split = input.datasetSplit || "train";
  const pmeta = input.pageLayoutMetadata ?? {};

  if (stage === "layout_analysis") {
    const corr = parseJsonish(input.layoutCorrection);
    if (corr === null || corr === undefined || typeof corr !== "object" || Array.isArray(corr)) return null;
    const correction = corr as Record<string, unknown>;
    const assistant = pyJsonStringify(buildLayoutAssistant(pmeta, correction));
    return {
      messages: [
        { role: "system", content: prompts.layout },
        {
          role: "user",
          content: [
            { type: "image", image: imageDataUrl },
            { type: "text", text: LAYOUT_USER_INSTRUCTION },
          ],
        },
        { role: "assistant", content: assistant },
      ],
      metadata: {
        documentId: input.documentId,
        pageId: input.pageId,
        pageNumber: input.pageNumber,
        stage: "layout_analysis",
        split,
        humanCorrected: true,
        layoutSource: "hitl_layout_correction",
        correctedBy: input.correctedBy ?? null,
        correctedAt: input.correctedAt ?? null,
        humanChangedFields: humanChangedFields(correction, pmeta),
      },
    };
  }

  // bbox_detection
  const corr = parseJsonish(input.regionsCorrection);
  if (!Array.isArray(corr) || corr.length === 0) return null;
  const regions = cleanRegions(corr);
  const assistant = bboxAssistantJson(regions);
  const ctx = prompts.layoutContext(pmeta, Number(pmeta.columns ?? 1));
  const userText = [ctx, BBOX_USER_INSTRUCTION].filter(Boolean).join("\n\n");
  return {
    messages: [
      { role: "system", content: prompts.bbox },
      {
        role: "user",
        content: [
          { type: "image", image: imageDataUrl },
          { type: "text", text: userText },
        ],
      },
      { role: "assistant", content: assistant },
    ],
    metadata: {
      documentId: input.documentId,
      pageId: input.pageId,
      pageNumber: input.pageNumber,
      stage: "bbox_detection",
      split,
      humanCorrected: true,
      correctedBy: input.correctedBy ?? null,
      correctedAt: input.correctedAt ?? null,
      regionSource: "hitl_regions_correction",
    },
  };
}
