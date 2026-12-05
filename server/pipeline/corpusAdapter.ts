/**
 * corpusAdapter.ts — Retrofit, backfill, and adapt existing ingested PostgreSQL
 * records (`document_pages`, `ocr_results`, `hitl_queue`, `content_summaries`)
 * into canonical training datasets for each purpose-specific TTRPG OCR stage.
 *
 * Responsibilities (Kanban card t_9c57d537):
 *   1. `adaptExistingPageRecord(page, ocr, doc)` — pure per-page adapter:
 *        - synthesizes canonical `layoutMetadata` (layout_type, columns, has_* flags,
 *          running_header, running_footer, reading_flow_notes, confidence),
 *        - reconciles HITL corrections from `ocr.correctedStructuredData`
 *          (`layout_correction`, `regions_correction`, `json_correction`,
 *          `structure_correction`) and `ocr.correctedText`,
 *        - normalizes legacy region types to the canonical 17-class region set,
 *        - aligns `table` / `stat_block` bboxes to their structured counterparts and
 *          backfills `region.extractedTable`,
 *        - backfills magazine-jump `continuityFlags` from a deterministic regex scan.
 *   2. `assignStratifiedDatasetSplits(pages)` — deterministic 80/10/10 stratified
 *      train/val/test assignment keyed by `${documentType}:${layoutType}`,
 *      prioritizing human-approved pages.
 *   3. `backfillAndAdaptCorpus(options)` — DB driver that loads documents/pages/OCR
 *      rows, runs (1) and (2), and updates `document_pages`
 *      (`layoutMetadata`, `contentRegions`, `continuityFlags`, `datasetSplit`).
 *   4. `exportCorpusStageJsonl(options)` — aggregate `exportStageDatasetAsJsonl`
 *      across documents, filtering records by `metadata.split`.
 *
 * NOTE: The canonical LAYOUT/REGION sets and jump-marker regex below are synced
 * copies of module-private helpers in `runner.ts` (validateLayoutData,
 * REGION_TYPE_ALIASES, detectMagazineJumpMarkers). They are duplicated here on
 * purpose so this adapter stays the only file this card owns; if runner.ts's
 * canonical sets change, mirror them here.
 */
import {
  getAllDocuments,
  getDocumentById,
  getPagesByDocumentId,
  getOcrResultsByPageIds,
  updateDocumentPage,
} from "../db";
import { exportStageDatasetAsJsonl, type PrimaryPipelineStage } from "./runner";

// ─── Canonical vocabularies (synced with runner.ts) ──────────────────────────

/** Canonical layout_type values emitted by layout_analysis. */
const CANONICAL_LAYOUT_TYPES = new Set([
  "cover",
  "title_page",
  "toc",
  "chapter_header",
  "body_text",
  "stat_block",
  "table",
  "illustration_full",
  "illustration_with_text",
  "index",
  "appendix",
  "periodical_mixed",
  "mixed",
]);

/** Legacy/DB layout_type strings → canonical layout_analysis vocabulary. */
const LAYOUT_TYPE_ALIASES: Record<string, string> = {
  one_column: "body_text",
  single_column: "body_text",
  two_column: "body_text",
  three_column: "body_text",
  multi_column: "body_text",
  contents: "toc",
  table_of_contents: "toc",
  title: "title_page",
  full_page_art: "illustration_full",
  full_page_image: "illustration_full",
  table_dominant: "table",
  illustration: "illustration_with_text",
  unknown: "mixed",
};

/** The canonical 17-class region vocabulary used by bbox_detection training. */
const CANONICAL_REGION_TYPES = new Set([
  "heading", "subheading",
  "paragraph", "list", "sidebar", "callout", "caption",
  "table", "stat_block",
  "illustration", "map", "graphic",
  "advertisement", "header", "footer", "page_number",
  "unknown",
]);

/** Legacy region type aliases → canonical types (preserves envelope regions as-is). */
const REGION_TYPE_ALIASES: Record<string, string> = {
  text: "paragraph",        // old OCR schema alias
  image: "illustration",    // generic image → illustration
  list_item: "list",        // sub-item granularity not needed at region level
  stat_line: "stat_block",  // stat_line is an OCR block concept, not a region type
  subheader: "subheading",  // legacy DB enum name for sub-section headings
  diagram: "graphic",       // folded into the canonical 17-class set
};

/** Page-furniture envelope region types — never remapped away from. */
const ENVELOPE_REGION_TYPES = new Set(["header", "footer", "page_number"]);

/** Visual region types counted towards has_image_or_art. */
const VISUAL_REGION_TYPES = new Set(["illustration", "map", "graphic"]);

// ─── Input record shapes (structural — unit-testable without a live DB) ─────

export interface CorpusPageRecord {
  id: number;
  documentId: number;
  pageNumber: number;
  printedPageLabel?: string | null;
  layoutType?: string | null;
  layoutMetadata?: Record<string, unknown> | null;
  contentRegions?: Array<Record<string, any>> | null;
  continuityFlags?: Record<string, unknown> | null;
  structuralBreaks?: Array<Record<string, unknown>> | null;
  nativeText?: string | null;
  ocrConfidence?: number | null;
  annotatedForTraining?: boolean | null;
  datasetSplit?: "train" | "val" | "test" | null;
  partIndex?: number | null;
  [key: string]: unknown;
}

export interface CorpusOcrRecord {
  rawText?: string | null;
  correctedText?: string | null;
  structuredData?: Record<string, unknown> | null;
  layoutMetadata?: Record<string, unknown> | null;
  correctedStructuredData?: Record<string, unknown> | null;
  confidence?: number | null;
  ocrApprovedAt?: Date | string | null;
  correctedAt?: Date | string | null;
  [key: string]: unknown;
}

export interface CorpusDocRecord {
  id?: number;
  documentType?: string | null;
  title?: string | null;
  filename?: string | null;
  [key: string]: unknown;
}

export interface AdaptProvenance {
  /** Which source supplied the winning layout_type for the canonical metadata. */
  layoutSource: "hitl_correction" | "page_metadata" | "ocr_metadata" | "legacy_synthesis";
  /** True when any HITL correction (layout/regions/json/structure/text) was applied. */
  hitlApplied: boolean;
  regionsNormalized: number;
  tablesAligned: number;
  continuityBackfilled: boolean;
  /** Short human-readable list of what this adapter changed for the page. */
  changes: string[];
}

export interface AdaptedPageRecord {
  pageId: number;
  layoutMetadata: Record<string, unknown>;
  contentRegions: Array<Record<string, any>>;
  continuityFlags: Record<string, unknown>;
  provenance: AdaptProvenance;
}

// ─── Generic helpers ─────────────────────────────────────────────────────────

/** Parse a jsonb value that a HITL editor may have stored as a JSON string. */
function parseMaybeJson<T = unknown>(value: unknown): T | null {
  if (value == null) return null;
  if (typeof value === "object") return value as T;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      // Mirrors routers.ts parseReviewValue: a non-JSON string (e.g. a bare
      // layout type like "periodical_mixed") is the value itself.
      return trimmed as unknown as T;
    }
  }
  return null;
}

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Deterministic regex scan for magazine/periodical jump markers
 * ("Continued on page 74", "Continued from page 18").
 * Synced with runner.ts detectMagazineJumpMarkers.
 */
export function detectMagazineJumpMarkers(text: string | null | undefined): {
  continuesToPrintedPage: string | null;
  continuedFromPrintedPage: string | null;
  continuationMarkerText: string | null;
} {
  if (!text) {
    return { continuesToPrintedPage: null, continuedFromPrintedPage: null, continuationMarkerText: null };
  }
  const toMatch = text.match(/[\[(]?\b(?:continued|cont(?:'d|\.)?)\s+(?:on|to)\s+(?:page|p\.?)\s*([0-9ivxlcdm]+)\b[\])]?/i)
    ?? text.match(/\bsee\s+page\s+([0-9ivxlcdm]+)\s+for\s+continuation\b/i);
  const fromMatch = text.match(/[\[(]?\b(?:continued|cont(?:'d|\.)?)\s+from\s+(?:page|p\.?)\s*([0-9ivxlcdm]+)\b[\])]?/i);

  return {
    continuesToPrintedPage: toMatch ? toMatch[1] : null,
    continuedFromPrintedPage: fromMatch ? fromMatch[1] : null,
    continuationMarkerText: (toMatch?.[0] ?? fromMatch?.[0] ?? null)?.trim() ?? null,
  };
}

/** Map any legacy or corrected region type to the canonical vocabulary. */
export function normalizeRegionType(raw: unknown): string {
  const t = String(raw ?? "").trim().toLowerCase();
  if (!t) return "unknown";
  const aliased = REGION_TYPE_ALIASES[t];
  if (aliased) return aliased;
  return CANONICAL_REGION_TYPES.has(t) ? t : "unknown";
}

/** Map legacy/canonical layout strings; returns null when unresolvable. */
function canonicalLayoutType(raw: unknown): { layoutType: string; impliedColumns: number } | null {
  const t = String(raw ?? "").trim().toLowerCase();
  if (!t) return null;
  const impliedColumns = t === "two_column" ? 2 : t === "three_column" ? 3 : t === "four_column" ? 4 : 1;
  const mapped = LAYOUT_TYPE_ALIASES[t] ?? t;
  if (!CANONICAL_LAYOUT_TYPES.has(mapped)) return null;
  return { layoutType: mapped, impliedColumns };
}

interface Box { x: number; y: number; w: number; h: number }

/** Coerce bbox variants ({x,y,w,h}, {x,y,width,height}, {x1,y1,x2,y2}, [x,y,w,h]). */
function toBox(b: unknown): Box | null {
  if (!b) return null;
  if (Array.isArray(b) && b.length >= 4) {
    return { x: Number(b[0]), y: Number(b[1]), w: Number(b[2]), h: Number(b[3]) };
  }
  if (typeof b !== "object") return null;
  const o = b as Record<string, any>;
  const num = (v: unknown) => (typeof v === "number" || typeof v === "string" ? Number(v) : NaN);
  if ([o.x, o.y, o.w, o.h].every(v => Number.isFinite(num(v)))) {
    return { x: num(o.x), y: num(o.y), w: num(o.w), h: num(o.h) };
  }
  if ([o.x, o.y, o.width, o.height].every(v => Number.isFinite(num(v)))) {
    return { x: num(o.x), y: num(o.y), w: num(o.width), h: num(o.height) };
  }
  if ([o.x1, o.y1, o.x2, o.y2].every(v => Number.isFinite(num(v)))) {
    return { x: num(o.x1), y: num(o.y1), w: num(o.x2) - num(o.x1), h: num(o.y2) - num(o.y1) };
  }
  return null;
}

function bboxIoU(a: Box, b: Box): number {
  if (a.w <= 0 || a.h <= 0 || b.w <= 0 || b.h <= 0) return 0;
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/** True when both boxes live in the same coordinate space (both 0–100 % or both larger). */
function comparableSpaces(a: Box, b: Box): boolean {
  const aMax = Math.max(a.x + a.w, a.y + a.h);
  const bMax = Math.max(b.x + b.w, b.y + b.h);
  return (aMax <= 101 && bMax <= 101) || (aMax > 101 && bMax > 101);
}

/** Recursive key-sorted stringify so JSONB field reordering isn't seen as a change. */
export function stableStringify(value: unknown): string {
  const walk = (v: unknown): string => {
    if (v === null || v === undefined) return "null";
    if (v instanceof Date) return JSON.stringify(v.toISOString());
    if (Array.isArray(v)) return `[${v.map(walk).join(",")}]`;
    if (typeof v === "object") {
      const keys = Object.keys(v as Record<string, unknown>).sort();
      return `{${keys.map(k => `${JSON.stringify(k)}:${walk((v as any)[k])}`).join(",")}}`;
    }
    return JSON.stringify(v);
  };
  return walk(value);
}

// ─── 1. adaptExistingPageRecord ──────────────────────────────────────────────

/**
 * Pure per-page adapter. Produces the canonical `layoutMetadata`,
 * normalized `contentRegions` (with backfilled `extractedTable`), and
 * backfilled `continuityFlags` for one page from legacy DB row shapes.
 * Never mutates its inputs.
 */
export function adaptExistingPageRecord(
  page: CorpusPageRecord,
  ocr: CorpusOcrRecord | null | undefined,
  doc: CorpusDocRecord | null | undefined,
): AdaptedPageRecord {
  const changes: string[] = [];
  const csd = (ocr?.correctedStructuredData as Record<string, unknown> | null) ?? {};
  const hitlApplied =
    parseMaybeJson(csd.layout_correction) != null ||
    parseMaybeJson(csd.regions_correction) != null ||
    parseMaybeJson(csd.json_correction) != null ||
    parseMaybeJson(csd.structure_correction) != null ||
    (typeof ocr?.correctedText === "string" && ocr.correctedText.trim().length > 0);

  // ── Regions: HITL regions_correction wins; normalize legacy types. ──
  const rawRegions = asArray(page.contentRegions);
  let regionsInput = rawRegions;
  const correctedRegions = parseMaybeJson<any>(csd.regions_correction);
  if (Array.isArray(correctedRegions) && correctedRegions.length > 0) {
    regionsInput = correctedRegions;
    changes.push("regions_from_hitl_correction");
  }

  let regionsNormalized = 0;
  const contentRegions = regionsInput.map((r: any, idx: number) => {
    const rawType = r?.type ?? r?.regionType;
    const type = normalizeRegionType(rawType);
    const out: Record<string, any> = { ...r };
    out.sequence = Number.isFinite(Number(r?.sequence)) ? Number(r.sequence) : idx + 1;
    if (out.type !== type || out.regionType !== undefined) {
      out.type = type;
      delete out.regionType; // canonical rows carry a single `type` field
      if (String(rawType ?? "").trim().toLowerCase() !== type) regionsNormalized++;
    }
    return out;
  });
  if (regionsNormalized > 0) changes.push(`regions_normalized:${regionsNormalized}`);

  // ── Structured block source (corrected wins over raw). ──
  const correctedJson =
    asObjectOrNull(parseMaybeJson(csd.json_correction)) ??
    asObjectOrNull(parseMaybeJson(csd.structure_correction));
  const structuredSource: Record<string, unknown> | null =
    correctedJson ?? (ocr?.structuredData as Record<string, unknown> | null) ?? null;
  if (correctedJson) changes.push("json_from_hitl_correction");

  // ── Table/stat_block alignment → region.extractedTable backfill. ──
  const tablesAligned = alignTableRegions(contentRegions, structuredSource, !!correctedJson, changes);

  // ── Envelope text (running header/footer) from regions. ──
  const regionText = (r: any): string =>
    String(r?.text ?? r?.content ?? "").replace(/\s+/g, " ").trim();
  const headerTexts = contentRegions.filter(r => r.type === "header").map(regionText).filter(Boolean);
  const footerTexts = contentRegions.filter(r => r.type === "footer").map(regionText).filter(Boolean);

function inferColumnsFromRegions(regions: any[]): number | null {
  const bodyCands = regions.filter(r => {
    const b = r?.bbox;
    if (!b || typeof b.x !== "number" || typeof b.w !== "number") return false;
    const t = String(r.type ?? "").toLowerCase();
    if (t === "page_number" || t === "header" || t === "footer" || t === "illustration" || t === "map" || t === "graphic") {
      return false;
    }
    return b.w >= 15 && b.w <= 56 && (b.h ?? 0) >= 2.0;
  });
  if (bodyCands.length < 2) return null;

  const col3Blocks = bodyCands.filter(r => {
    const t = String(r.type ?? "").toLowerCase();
    return r.bbox.w >= 16 && r.bbox.w <= 34 && ["paragraph", "list", "stat_block", "sidebar", "callout"].includes(t);
  });
  const col2Blocks = bodyCands.filter(r => r.bbox.w >= 35 && r.bbox.w <= 55);

  if (col3Blocks.length >= 3 && col3Blocks.length > col2Blocks.length) {
    const hasLeft3 = col3Blocks.some(r => r.bbox.x + r.bbox.w / 2 < 34);
    const hasMid3 = col3Blocks.some(r => {
      const cx = r.bbox.x + r.bbox.w / 2;
      return cx >= 34 && cx <= 66;
    });
    const hasRight3 = col3Blocks.some(r => r.bbox.x + r.bbox.w / 2 > 66);
    if (hasLeft3 && hasMid3 && hasRight3) return 3;
  }

  const hasLeft2 = bodyCands.some(r => r.bbox.x + r.bbox.w / 2 < 48);
  const hasRight2 = bodyCands.some(r => r.bbox.x + r.bbox.w / 2 > 52);
  if (hasLeft2 && hasRight2) return 2;

  return 1;
}
  // ── Canonical layoutMetadata synthesis. ──
  const correctedLayout = normalizeLayoutCorrection(csd.layout_correction);
  const candidateBases: Array<[Record<string, unknown> | null, AdaptProvenance["layoutSource"]]> = [
    [correctedLayout, "hitl_correction"],
    [isPlainObject(page.layoutMetadata) ? page.layoutMetadata : null, "page_metadata"],
    [isPlainObject(ocr?.layoutMetadata) ? ocr?.layoutMetadata : null, "ocr_metadata"],
  ];
  let base = candidateBases.find(([b]) => b && canonicalLayoutType(b.layout_type)) ?? null;
  let layoutSource: AdaptProvenance["layoutSource"] = base?.[1] ?? "legacy_synthesis";

  const legacyType =
    canonicalLayoutType(base?.[0]?.layout_type) ??
    canonicalLayoutType(correctedLayout?.layout_type) ??
    canonicalLayoutType(page.layoutType);
  const layoutType = legacyType?.layoutType ?? "body_text";

  const has = (flag: string, evidence: boolean) =>
    base?.[0]?.[flag] === true || evidence || layoutType === flag;

  const tableRegionSeen = contentRegions.some(r => r.type === "table");
  const statRegionSeen = contentRegions.some(r => r.type === "stat_block");
  const sidebarRegionSeen = contentRegions.some(r => r.type === "sidebar" || r.type === "callout");
  const adRegionSeen = contentRegions.some(r => r.type === "advertisement");
  const visualRegionSeen = contentRegions.some(r => VISUAL_REGION_TYPES.has(r.type) || r.type === "diagram");
  const listRegionSeen =
    contentRegions.some(r => r.type === "list") ||
    asArray((structuredSource as any)?.content_blocks).some(b => String(b?.block_type ?? b?.type) === "list");

  const inferredCols = inferColumnsFromRegions(contentRegions);
  const explicitHitlColumns = Number(correctedLayout?.columns);
  const rawBaseColumns = Number(base?.[0]?.columns);
  const columns = Number.isFinite(explicitHitlColumns) && explicitHitlColumns >= 1
    ? Math.max(1, Math.min(4, Math.round(explicitHitlColumns)))
    : Number.isFinite(rawBaseColumns) && rawBaseColumns >= 2
      ? Math.max(1, Math.min(4, Math.round(rawBaseColumns)))
      : legacyType?.impliedColumns
        ? legacyType.impliedColumns
        : inferredCols !== null
          ? inferredCols
          : Number.isFinite(rawBaseColumns) && rawBaseColumns >= 1
            ? Math.max(1, Math.min(4, Math.round(rawBaseColumns)))
            : 1;

  const baseNotes = typeof base?.[0]?.reading_flow_notes === "string" ? (base![0].reading_flow_notes as string) : null;
  const baseNotesAlt = typeof base?.[0]?.notes === "string" ? (base![0].notes as string) : null;
  const envelopeHeader =
    typeof base?.[0]?.running_header === "string" && base![0].running_header
      ? (base![0].running_header as string)
      : headerTexts.join(" | ") || null;
  const envelopeFooter =
    typeof base?.[0]?.running_footer === "string" && base![0].running_footer
      ? (base![0].running_footer as string)
      : footerTexts.join(" | ") || null;

  const confidence = resolveConfidence(base?.[0], ocr, page, hitlApplied, layoutSource);

  const layoutMetadata: Record<string, unknown> = {
    ...(base?.[0] ?? {}),
    layout_type: layoutType,
    columns,
    has_table: has("table", tableRegionSeen),
    has_stat_block: has("stat_block", statRegionSeen),
    has_sidebar: sidebarRegionSeen || base?.[0]?.has_sidebar === true,
    has_advertisement: adRegionSeen || base?.[0]?.has_advertisement === true,
    has_image_or_art:
      visualRegionSeen || base?.[0]?.has_image_or_art === true ||
      layoutType === "illustration_full" || layoutType === "illustration_with_text",
    has_list: listRegionSeen || base?.[0]?.has_list === true,
    running_header: envelopeHeader,
    running_footer: envelopeFooter,
    reading_flow_notes:
      baseNotes || baseNotesAlt ||
      (columns >= 2
        ? `${contentRegions.length} regions; read ${columns} columns left-to-right, top-to-bottom within each column.`
        : `${contentRegions.length} regions; single-column top-to-bottom reading order.`),
    confidence,
  };
  if (layoutSource === "legacy_synthesis") changes.push("layout_from_legacy_synthesis");

  // ── Continuity flag backfill (never overwrites existing non-null values). ──
  const existingFlags = isPlainObject(page.continuityFlags) ? (page.continuityFlags as Record<string, unknown>) : {};
  const continuityFlags: Record<string, unknown> = {
    continuesFromPreviousPage: Boolean(existingFlags.continuesFromPreviousPage),
    continuesToNextPage: Boolean(existingFlags.continuesToNextPage),
    midSentenceBreakAtEnd: Boolean(existingFlags.midSentenceBreakAtEnd),
    sectionContinuesFromPreviousPage: Boolean(existingFlags.sectionContinuesFromPreviousPage),
    continuesToPrintedPage: existingFlags.continuesToPrintedPage ?? null,
    continuedFromPrintedPage: existingFlags.continuedFromPrintedPage ?? null,
    continuationMarkerText: existingFlags.continuationMarkerText ?? null,
  };

  const scanText = [
    // Human-corrected text is the authority when present.
    ocr?.correctedText ?? ocr?.rawText ?? "",
    typeof layoutMetadata.running_header === "string" ? layoutMetadata.running_header : "",
    typeof layoutMetadata.running_footer === "string" ? layoutMetadata.running_footer : "",
    page.nativeText ?? "",
  ].join("\n");
  const hints = detectMagazineJumpMarkers(scanText);
  let continuityBackfilled = false;
  if (!continuityFlags.continuesToPrintedPage && hints.continuesToPrintedPage) {
    continuityFlags.continuesToPrintedPage = hints.continuesToPrintedPage;
    continuityBackfilled = true;
  }
  if (!continuityFlags.continuedFromPrintedPage && hints.continuedFromPrintedPage) {
    continuityFlags.continuedFromPrintedPage = hints.continuedFromPrintedPage;
    continuityBackfilled = true;
  }
  if (continuityBackfilled && !continuityFlags.continuationMarkerText && hints.continuationMarkerText) {
    continuityFlags.continuationMarkerText = hints.continuationMarkerText;
  }
  if (continuityBackfilled) changes.push("continuity_backfilled");

  void doc; // document context kept in the signature for stratum hints / future provenance

  return {
    pageId: page.id,
    layoutMetadata,
    contentRegions,
    continuityFlags,
    provenance: {
      layoutSource,
      hitlApplied,
      regionsNormalized,
      tablesAligned,
      continuityBackfilled,
      changes,
    },
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asObjectOrNull(v: unknown): Record<string, unknown> | null {
  return isPlainObject(v) ? v : null;
}

/** layout_correction may be an object, a JSON string, or a bare layout-type string. */
function normalizeLayoutCorrection(value: unknown): Record<string, unknown> | null {
  const parsed = parseMaybeJson<unknown>(value);
  if (typeof parsed === "string") return { layout_type: parsed };
  if (isPlainObject(parsed)) {
    const raw = parsed.layout_type ?? parsed.layoutType ?? parsed.page_layout ?? parsed.pageLayout;
    if (typeof raw === "string") return { ...parsed, layout_type: raw };
  }
  return isPlainObject(parsed) ? parsed : null;
}

function resolveConfidence(
  base: Record<string, unknown> | null | undefined,
  ocr: CorpusOcrRecord | null | undefined,
  page: CorpusPageRecord,
  hitlApplied: boolean,
  layoutSource: AdaptProvenance["layoutSource"],
): number {
  if (hitlApplied) return 100; // human-verified record
  for (const c of [base?.confidence, ocr?.confidence, page.ocrConfidence]) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return Math.max(0, Math.min(100, Math.round(n)));
  }
  return layoutSource === "legacy_synthesis" ? 80 : 95;
}

/**
 * Align each `table`/`stat_block` region bbox to its structured counterpart in
 * the corrected (preferred) or raw `content_blocks`, backfilling
 * `region.extractedTable`. Matching priority:
 *   1. explicit `block.region_sequence === region.sequence`,
 *   2. best bbox IoU ≥ 0.25 when both live in the same coordinate space,
 *   3. leftover pairing by reading order.
 * Corrected-source tables overwrite existing extractedTable; raw-source tables
 * only fill gaps. Returns the number of regions touched.
 */
function alignTableRegions(
  contentRegions: Array<Record<string, any>>,
  structuredSource: Record<string, unknown> | null,
  fromCorrection: boolean,
  changes: string[],
): number {
  const tableRegions = contentRegions.filter(r => (r.type === "table" || r.type === "stat_block") && toBox(r.bbox));
  if (tableRegions.length === 0) return 0;
  const blocks = asArray((structuredSource as any)?.content_blocks);
  const tableBlocks = blocks.filter(b => {
    const bt = String(b?.block_type ?? b?.type ?? "");
    return bt === "table" || bt === "stat_block";
  });
  if (tableBlocks.length === 0) return 0;

  const used = new Set<number>();
  const assignments = new Map<number, number>(); // region array index → block index
  const regionIdx = new Map(tableRegions.map((r, i) => [r as object, i] as const));

  // Pass 1 — explicit region_sequence references.
  for (const block of tableBlocks) {
    const seq = Number(block?.region_sequence ?? block?.sequence);
    if (!Number.isFinite(seq)) continue;
    const region = tableRegions.find(r => Number(r.sequence) === seq);
    if (!region) continue;
    const ri = regionIdx.get(region)!;
    const bi = tableBlocks.indexOf(block);
    if (!assignments.has(ri) && !used.has(bi)) {
      assignments.set(ri, bi);
      used.add(bi);
    }
  }

  // Pass 2 — best IoU above threshold.
  for (const region of tableRegions) {
    const ri = regionIdx.get(region)!;
    if (assignments.has(ri)) continue;
    const rBox = toBox(region.bbox)!;
    let bestBi = -1;
    let bestIou = 0.25;
    tableBlocks.forEach((block: any, bi: number) => {
      if (used.has(bi)) return;
      const bBox = toBox(block?.bbox);
      if (!bBox || !comparableSpaces(rBox, bBox)) return;
      const iou = bboxIoU(rBox, bBox);
      if (iou > bestIou) {
        bestIou = iou;
        bestBi = bi;
      }
    });
    if (bestBi >= 0) {
      assignments.set(ri, bestBi);
      used.add(bestBi);
    }
  }

  // Pass 3 — remaining pairs by reading order.
  const spareBlocks = tableBlocks
    .map((b: any, bi: number) => bi)
    .filter(bi => !used.has(bi));
  for (const region of tableRegions) {
    const ri = regionIdx.get(region)!;
    if (assignments.has(ri)) continue;
    const bi = spareBlocks.shift();
    if (bi === undefined) break;
    assignments.set(ri, bi);
    used.add(bi);
  }

  let aligned = 0;
  for (const [ri, bi] of assignments) {
    const region = tableRegions[ri];
    const block = tableBlocks[bi];
    if (!block || typeof block !== "object") continue;
    if (region.extractedTable && !fromCorrection) continue; // raw source only fills gaps
    region.extractedTable = block as Record<string, unknown>;
    aligned++;
  }
  if (aligned > 0) changes.push(`tables_aligned:${aligned}`);
  return aligned;
}

// ─── 2. assignStratifiedDatasetSplits ────────────────────────────────────────

export interface SplitCandidatePage {
  id: number;
  documentType?: string | null;
  /** Canonical layout_type (prefer `adapted.layoutMetadata.layout_type`). */
  layoutType?: string | null;
  datasetSplit?: "train" | "val" | "test" | null;
  annotatedForTraining?: boolean | null;
  ocrApprovedAt?: Date | string | null;
  correctedAt?: Date | string | null;
  [key: string]: unknown;
}

export interface SplitAssignment {
  pageId: number;
  stratumKey: string;
  approved: boolean;
  datasetSplit: "train" | "val" | "test";
  previousSplit: "train" | "val" | "test" | null;
  changed: boolean;
}

const SPLIT_PATTERN: Array<"train" | "val" | "test"> = [
  "train", "train", "train", "train", "train", "train", "train", "train",
  "val",
  "test",
];

/**
 * Deterministic stratified 80 % train / 10 % val / 10 % test assignment keyed by
 * `${documentType}:${layoutType}`. Within each stratum, human-approved pages
 * (`annotatedForTraining`, `ocrApprovedAt`, or `correctedAt`) are ordered first
 * (then by page id), and the 8/1/1 cycle walks that ordering — so approved pages
 * are the first to claim train slots and the first eligible for val/test.
 *
 * Pages that already carry a `datasetSplit` keep it (stable across reruns, no
 * train→test leakage between export batches) unless `reassignExisting: true`.
 */
export function assignStratifiedDatasetSplits(
  pages: SplitCandidatePage[],
  options?: { reassignExisting?: boolean },
): SplitAssignment[] {
  const strata = new Map<string, SplitCandidatePage[]>();
  for (const page of pages) {
    const key = `${page.documentType ?? "unknown"}:${page.layoutType ?? "unknown"}`;
    (strata.get(key) ?? strata.set(key, []).get(key)!).push(page);
  }

  const assignments: SplitAssignment[] = [];
  for (const [stratumKey, members] of [...strata.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ordered = [...members].sort((a, b) => {
      const ap = isHumanApproved(a) ? 0 : 1;
      const bp = isHumanApproved(b) ? 0 : 1;
      if (ap !== bp) return ap - bp;
      return a.id - b.id;
    });
    ordered.forEach((page, i) => {
      const target = SPLIT_PATTERN[i % SPLIT_PATTERN.length];
      const previous = page.datasetSplit ?? null;
      const keep = previous && !options?.reassignExisting;
      const datasetSplit = keep ? previous : target;
      assignments.push({
        pageId: page.id,
        stratumKey,
        approved: isHumanApproved(page),
        datasetSplit,
        previousSplit: previous,
        changed: previous !== datasetSplit,
      });
    });
  }
  return assignments;
}

export function isHumanApproved(page: {
  annotatedForTraining?: boolean | null;
  ocrApprovedAt?: Date | string | null;
  correctedAt?: Date | string | null;
}): boolean {
  return Boolean(page.annotatedForTraining || page.ocrApprovedAt || page.correctedAt);
}

// ─── 3. backfillAndAdaptCorpus ───────────────────────────────────────────────

export interface BackfillOptions {
  documentIds?: number[];
  dryRun?: boolean;
}

export interface BackfillSummary {
  dryRun: boolean;
  documentsScanned: number;
  pagesScanned: number;
  pagesUpdated: number;
  pagesFailed: number;
  regionsNormalized: number;
  tablesAligned: number;
  continuityBackfilled: number;
  layoutsSynthesized: number;
  hitlReconciled: number;
  splitsAssigned: number;
  perDocument: Array<{ documentId: number; pagesScanned: number; pagesUpdated: number }>;
}

/**
 * Loads existing documents/pages/OCR rows, adapts every primary page
 * (`partIndex === 0`) via {@link adaptExistingPageRecord}, computes stratified
 * splits globally, and writes changed fields back to `document_pages`
 * (`layoutMetadata`, `contentRegions`, `continuityFlags`, `datasetSplit`).
 * Idempotent: reruns detect unchanged rows via stable-stringify comparison.
 */
export async function backfillAndAdaptCorpus(options: BackfillOptions = {}): Promise<BackfillSummary> {
  const dryRun = options.dryRun ?? false;
  const documents = options.documentIds?.length
    ? (await Promise.all(options.documentIds.map(id => getDocumentById(id)))).filter((d): d is NonNullable<typeof d> => !!d)
    : await getAllDocuments();

  const summary: BackfillSummary = {
    dryRun,
    documentsScanned: documents.length,
    pagesScanned: 0,
    pagesUpdated: 0,
    pagesFailed: 0,
    regionsNormalized: 0,
    tablesAligned: 0,
    continuityBackfilled: 0,
    layoutsSynthesized: 0,
    hitlReconciled: 0,
    splitsAssigned: 0,
    perDocument: [],
  };

  const splitRows: Array<SplitCandidatePage & { _page: any; _adapted: AdaptedPageRecord }> = [];

  for (const doc of documents) {
    const pages = (await getPagesByDocumentId(doc.id)).filter(p => (p.partIndex ?? 0) === 0);
    const pageIds = pages.map(p => p.id);
    const ocrs = await getOcrResultsByPageIds(pageIds).catch(() => [] as Awaited<ReturnType<typeof getOcrResultsByPageIds>>);
    const ocrMap = new Map(ocrs.map(r => [r.pageId, r]));

    let updatedHere = 0;
    for (const page of pages) {
      summary.pagesScanned++;
      const ocr = ocrMap.get(page.id);
      const adapted = adaptExistingPageRecord(
        page as unknown as CorpusPageRecord,
        ocr as unknown as CorpusOcrRecord | null,
        doc as unknown as CorpusDocRecord | null,
      );
      if (adapted.provenance.hitlApplied) summary.hitlReconciled++;
      if (adapted.provenance.layoutSource === "legacy_synthesis") summary.layoutsSynthesized++;
      summary.regionsNormalized += adapted.provenance.regionsNormalized;
      summary.tablesAligned += adapted.provenance.tablesAligned;
      if (adapted.provenance.continuityBackfilled) summary.continuityBackfilled++;

      splitRows.push({
        ...(page as unknown as SplitCandidatePage),
        documentType: doc.documentType ?? null,
        layoutType: String(adapted.layoutMetadata.layout_type ?? "unknown"),
        // Approval signals live on the ocr_results row, not document_pages.
        ocrApprovedAt: (ocr as { ocrApprovedAt?: Date | null } | undefined)?.ocrApprovedAt ?? null,
        correctedAt: (ocr as { correctedAt?: Date | null } | undefined)?.correctedAt ?? null,
        _page: page,
        _adapted: adapted,
      });
    }
    summary.perDocument.push({ documentId: doc.id, pagesScanned: pages.length, pagesUpdated: updatedHere });
  }

  // Global stratified pass so ratios respect the whole corpus, not one doc at a time.
  const assignments = assignStratifiedDatasetSplits(splitRows);
  const assignMap = new Map(assignments.map(a => [a.pageId, a]));

  const summaryByDoc = new Map(summary.perDocument.map(d => [d.documentId, d]));
  for (const row of splitRows) {
    const assignment = assignMap.get(row.id);
    if (assignment?.changed) summary.splitsAssigned++;

    const updates: Record<string, unknown> = {};
    if (stableStringify(row.layoutMetadata ?? null) !== stableStringify(row._adapted.layoutMetadata)) {
      updates.layoutMetadata = row._adapted.layoutMetadata;
    }
    if (stableStringify(row.contentRegions ?? null) !== stableStringify(row._adapted.contentRegions)) {
      updates.contentRegions = row._adapted.contentRegions;
    }
    if (stableStringify(row.continuityFlags ?? null) !== stableStringify(row._adapted.continuityFlags)) {
      updates.continuityFlags = row._adapted.continuityFlags;
    }
    if (assignment?.changed) updates.datasetSplit = assignment.datasetSplit;
    if (Object.keys(updates).length === 0) continue;

    if (!dryRun) {
      try {
        await updateDocumentPage(row.id, updates as any);
      } catch (err) {
        summary.pagesFailed++;
        console.warn(`[CorpusAdapter] update failed for page ${row.id}: ${(err as Error)?.message ?? err}`);
        continue;
      }
    }
    summary.pagesUpdated++;
    const perDoc = summaryByDoc.get(Number(row.documentId));
    if (perDoc) perDoc.pagesUpdated++;
  }

  return summary;
}

// ─── 4. exportCorpusStageJsonl ───────────────────────────────────────────────

export interface CorpusStageExportOptions {
  stage: PrimaryPipelineStage;
  split?: "train" | "val" | "test";
  documentIds?: number[];
  approvedOnly?: boolean;
}

export interface CorpusStageExportResult {
  jsonl: string;
  recordCount: number;
  documentIds: number[];
  skippedMalformed: number;
}

/**
 * Aggregate stage-specific training JSONL across all matching documents via
 * `exportStageDatasetAsJsonl`, filtering records by `metadata.split` when a
 * split is requested. Records missing a split tag default to "train", matching
 * the exporter's own `datasetSplit ?? "train"` convention.
 */
export async function exportCorpusStageJsonl(options: CorpusStageExportOptions): Promise<CorpusStageExportResult> {
  const documentIds = options.documentIds?.length
    ? [...options.documentIds]
    : (await getAllDocuments()).map(d => d.id);

  const kept: string[] = [];
  let skippedMalformed = 0;

  for (const documentId of documentIds) {
    const raw = await exportStageDatasetAsJsonl({
      documentId,
      stage: options.stage,
      approvedOnly: options.approvedOnly ?? false,
      split: options.split,
    });
    if (!raw || !raw.trim()) continue;

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!options.split) {
        kept.push(trimmed);
        continue;
      }
      try {
        const record = JSON.parse(trimmed);
        const split = record?.metadata?.split ?? "train";
        if (split === options.split) kept.push(trimmed);
      } catch {
        skippedMalformed++;
      }
    }
  }

  return {
    jsonl: kept.join("\n"),
    recordCount: kept.length,
    documentIds,
    skippedMalformed,
  };
}
