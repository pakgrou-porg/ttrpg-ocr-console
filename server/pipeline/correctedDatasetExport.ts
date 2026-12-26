/**
 * User-initiated corrected-dataset export.
 *
 * Produces the canonical `<stage>_corrected_<split>.jsonl` SFT chat format from
 * live HITL corrections, with four user-facing scopes:
 *   - one          → a single page
 *   - selected     → an explicit set of pages
 *   - gameSystem   → every page of every document in one game version
 *   - all          → everything
 *
 * Record construction rules live in ./correctedRecordRules (byte-verified against
 * the 2026-12-08 corrected snapshot on 2026-12-22).
 */
import {
  getAllDocuments,
  getDocumentsByIds,
  getOcrResultsByPageIds,
  getPagesByDocumentId,
  getPagesByIds,
} from "../db";
import {
  buildLayoutContextForBbox,
  encodePageImageForTraining,
  PROMPT_BBOX_DETECTION,
  PROMPT_LAYOUT_ANALYSIS,
} from "./runner";
import { buildCorrectedRecordText, pyJsonStringify, type CorrectedStage } from "./correctedRecordRules";

export type CorrectedExportScope =
  | { kind: "one"; pageId: number }
  | { kind: "selected"; pageIds: number[] }
  | { kind: "gameSystem"; gameSystem: string }
  | { kind: "all" };

export interface CorrectedExportResult {
  jsonl: string;
  lineCount: number;
  skipped: Record<string, string>;
}

interface Target {
  page: any;
  doc: any;
}

async function pagesForDocs(docs: any[]): Promise<Target[]> {
  const out: Target[] = [];
  for (const doc of docs) {
    const pages = await getPagesByDocumentId(doc.id);
    out.push(
      ...pages
        .filter((p: any) => (p.partIndex ?? 0) === 0)
        .sort((a: any, b: any) => a.pageNumber - b.pageNumber)
        .map((p: any) => ({ page: p, doc })),
    );
  }
  return out;
}

export async function resolveCorrectedExportScope(scope: CorrectedExportScope): Promise<Target[]> {
  switch (scope.kind) {
    case "one":
    case "selected": {
      const ids = scope.kind === "one" ? [scope.pageId] : scope.pageIds;
      const pages = await getPagesByIds(ids);
      const docs = await getDocumentsByIds([...new Set(pages.map((p: any) => p.documentId))]);
      const docMap = new Map(docs.map((d: any) => [d.id, d]));
      return pages
        .filter((p: any) => (p.partIndex ?? 0) === 0)
        .map((p: any) => ({ page: p, doc: docMap.get(p.documentId) }))
        .filter((t: Target) => Boolean(t.doc));
    }
    case "gameSystem": {
      const docs = (await getAllDocuments()).filter((d: any) => d.gameSystem === scope.gameSystem);
      return pagesForDocs(docs);
    }
    case "all":
      return pagesForDocs(await getAllDocuments());
    default:
      throw new Error(`Unknown corrected-export scope: ${JSON.stringify(scope)}`);
  }
}

/** Format a Date the way the historical datasets stored postgres timestamps (local, ms precision). */
function pgTimestamp(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ` +
    `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}.${pad(value.getMilliseconds(), 3)}`
  );
}

export async function exportCorrectedStageJsonl(params: {
  stage: CorrectedStage;
  split?: "train" | "val" | "test";
  scope: CorrectedExportScope;
}): Promise<CorrectedExportResult> {
  const targets = await resolveCorrectedExportScope(params.scope);
  const ocrs = await getOcrResultsByPageIds(targets.map(t => t.page.id)).catch(() => [] as any[]);
  const ocrMap = new Map(ocrs.map((r: any) => [r.pageId, r]));

  const prompts = {
    layout: PROMPT_LAYOUT_ANALYSIS,
    bbox: PROMPT_BBOX_DETECTION,
    layoutContext: buildLayoutContextForBbox,
  };

  const lines: string[] = [];
  const skipped: Record<string, string> = {};

  for (const { page } of targets) {
    const split = (page.datasetSplit ?? "train") as string;
    if (params.split && split !== params.split) continue;
    if (!page.rawPngUrl) {
      skipped[String(page.id)] = "no_image";
      continue;
    }
    let imageDataUrl: string;
    try {
      imageDataUrl = await encodePageImageForTraining(page.rawPngUrl);
    } catch {
      skipped[String(page.id)] = "image_encode_failed";
      continue;
    }
    const ocr = ocrMap.get(page.id) as any;
    const csd = (ocr?.correctedStructuredData ?? {}) as Record<string, unknown>;
    const record = buildCorrectedRecordText(
      params.stage,
      {
        documentId: page.documentId,
        pageId: page.id,
        pageNumber: page.pageNumber,
        datasetSplit: split,
        pageLayoutMetadata: (page.layoutMetadata as Record<string, unknown> | null) ?? null,
        layoutCorrection: "layout_correction" in csd ? csd.layout_correction : undefined,
        regionsCorrection: "regions_correction" in csd ? csd.regions_correction : undefined,
        correctedBy: ocr?.correctedBy ?? null,
        correctedAt: pgTimestamp(ocr?.correctedAt),
      },
      imageDataUrl,
      prompts,
    );
    if (!record) continue;
    lines.push(pyJsonStringify(record));
  }

  return {
    jsonl: lines.length ? lines.join("\n") + "\n" : "",
    lineCount: lines.length,
    skipped,
  };
}
