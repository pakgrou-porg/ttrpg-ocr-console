import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  adaptExistingPageRecord,
  assignStratifiedDatasetSplits,
  backfillAndAdaptCorpus,
  exportCorpusStageJsonl,
  detectMagazineJumpMarkers,
  normalizeRegionType,
  stableStringify,
  type CorpusPageRecord,
  type SplitCandidatePage,
} from "./corpusAdapter";
import * as db from "../db";
import * as runner from "./runner";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const magazineDoc = { id: 1, documentType: "magazine", title: "Dragon #12", filename: "dragon12.pdf" };

function legacyPage(overrides: Partial<CorpusPageRecord> = {}): CorpusPageRecord {
  return {
    id: 101,
    documentId: 1,
    pageNumber: 20,
    printedPageLabel: "18",
    layoutType: "two_column",
    layoutMetadata: null,
    nativeText: null,
    continuityFlags: null,
    contentRegions: [
      { sequence: 1, type: "header", text: "DRAGON #12 | The Ecology of the Beholder", bbox: { x: 0, y: 0, w: 100, h: 4 } },
      { sequence: 2, type: "text", text: "Body prose column one.", bbox: { x: 5, y: 12, w: 44, h: 35 } },
      { sequence: 3, type: "stat_line", text: "AC 15, HP 7 (2d6)", bbox: { x: 51, y: 13, w: 44, h: 35 } },
      { sequence: 4, type: "subheader", text: "Combat", bbox: { x: 51, y: 52, w: 44, h: 5 } },
      { sequence: 5, type: "image", text: "", bbox: { x: 5, y: 60, w: 44, h: 30 } },
      { sequence: 6, type: "footer", text: "Continued on page 74", bbox: { x: 0, y: 96, w: 45, h: 3 } },
      { sequence: 7, type: "page_number", text: "18", bbox: { x: 90, y: 96, w: 8, h: 3 } },
    ],
    ...overrides,
  } as CorpusPageRecord;
}

const emptyOcr = null;

// ─── Region & type normalization ─────────────────────────────────────────────

describe("normalizeRegionType (legacy → canonical 17-class set)", () => {
  it("maps legacy aliases and keeps canonical + envelope types", () => {
    expect(normalizeRegionType("text")).toBe("paragraph");
    expect(normalizeRegionType("image")).toBe("illustration");
    expect(normalizeRegionType("stat_line")).toBe("stat_block");
    expect(normalizeRegionType("subheader")).toBe("subheading");
    expect(normalizeRegionType("list_item")).toBe("list");
    expect(normalizeRegionType("diagram")).toBe("graphic");
    expect(normalizeRegionType("header")).toBe("header");
    expect(normalizeRegionType("footer")).toBe("footer");
    expect(normalizeRegionType("page_number")).toBe("page_number");
    expect(normalizeRegionType("TABLE")).toBe("table");
    expect(normalizeRegionType("nonsense")).toBe("unknown");
  });
});

describe("adaptExistingPageRecord — legacy synthesis & normalization", () => {
  it("synthesizes canonical layoutMetadata from a legacy two_column page", () => {
    const adapted = adaptExistingPageRecord(legacyPage(), emptyOcr, magazineDoc);

    expect(adapted.layoutMetadata.layout_type).toBe("body_text");
    expect(adapted.layoutMetadata.columns).toBe(2);
    expect(adapted.layoutMetadata.has_stat_block).toBe(true);
    expect(adapted.layoutMetadata.has_image_or_art).toBe(true);
    expect(adapted.layoutMetadata.has_table).toBe(false);
    expect(adapted.layoutMetadata.running_header).toBe("DRAGON #12 | The Ecology of the Beholder");
    expect(adapted.layoutMetadata.running_footer).toBe("Continued on page 74");
    expect(typeof adapted.layoutMetadata.reading_flow_notes).toBe("string");
    expect(adapted.layoutMetadata.confidence).toBe(80); // legacy synthesis, uncorrected
    expect(adapted.provenance.layoutSource).toBe("legacy_synthesis");
  });

  it("normalizes legacy region types while preserving envelope regions", () => {
    const adapted = adaptExistingPageRecord(legacyPage(), emptyOcr, magazineDoc);
    const types = adapted.contentRegions.map(r => r.type);

    expect(types).toEqual(["header", "paragraph", "stat_block", "subheading", "illustration", "footer", "page_number"]);
    expect(adapted.provenance.regionsNormalized).toBe(4);
    // No legacy regionType leftovers on canonical rows
    expect(adapted.contentRegions.every(r => r.regionType === undefined)).toBe(true);
  });

  it("prefers an existing canonical page.layoutMetadata over legacy synthesis", () => {
    const page = legacyPage({
      layoutType: "two_column",
      layoutMetadata: { layout_type: "periodical_mixed", columns: 3, has_sidebar: true, confidence: 88 },
    });
    const adapted = adaptExistingPageRecord(page, emptyOcr, magazineDoc);

    expect(adapted.provenance.layoutSource).toBe("page_metadata");
    expect(adapted.layoutMetadata.layout_type).toBe("periodical_mixed");
    expect(adapted.layoutMetadata.columns).toBe(3);
    expect(adapted.layoutMetadata.has_sidebar).toBe(true);
    expect(adapted.layoutMetadata.confidence).toBe(88);
  });
});

// ─── HITL correction reconciliation ──────────────────────────────────────────

describe("adaptExistingPageRecord — HITL correction reconciliation", () => {
  it("applies layout_correction stored as a bare string and marks confidence 100", () => {
    const ocr = {
      rawText: "body text",
      correctedStructuredData: { layout_correction: "periodical_mixed" },
    };
    const adapted = adaptExistingPageRecord(legacyPage({ layoutMetadata: null }), ocr, magazineDoc);

    expect(adapted.provenance.layoutSource).toBe("hitl_correction");
    expect(adapted.layoutMetadata.layout_type).toBe("periodical_mixed");
    expect(adapted.layoutMetadata.confidence).toBe(100);
    expect(adapted.provenance.hitlApplied).toBe(true);
  });

  it("applies layout_correction stored as a JSON string object", () => {
    const ocr = {
      correctedStructuredData: {
        layout_correction: JSON.stringify({ layout_type: "table", columns: 1, has_table: true }),
      },
    };
    const adapted = adaptExistingPageRecord(legacyPage(), ocr, magazineDoc);

    expect(adapted.layoutMetadata.layout_type).toBe("table");
    expect(adapted.layoutMetadata.columns).toBe(1);
    expect(adapted.provenance.layoutSource).toBe("hitl_correction");
  });

  it("replaces stored regions with regions_correction when present", () => {
    const ocr = {
      correctedStructuredData: {
        regions_correction: JSON.stringify([
          { sequence: 1, type: "sidebar", bbox: { x: 51, y: 13, w: 44, h: 35 }, text: "Variant rules" },
        ]),
      },
    };
    const adapted = adaptExistingPageRecord(legacyPage(), ocr, magazineDoc);

    expect(adapted.contentRegions).toHaveLength(1);
    expect(adapted.contentRegions[0].type).toBe("sidebar");
    expect(adapted.layoutMetadata.has_sidebar).toBe(true);
    // Envelope-derived header/footer are gone with the replaced regions
    expect(adapted.layoutMetadata.running_header).toBeNull();
    expect(adapted.provenance.changes).toContain("regions_from_hitl_correction");
  });

  it("uses correctedText (over rawText) for jump-marker scanning", () => {
    const ocr = {
      rawText: "Continued on page 99",
      correctedText: "The beholder retreats into the shadows.",
    };
    const page = legacyPage({ contentRegions: [] }); // drop footer marker source
    const adapted = adaptExistingPageRecord(page, ocr, magazineDoc);

    expect(adapted.continuityFlags.continuesToPrintedPage).toBeNull();
  });
});

// ─── Table / stat_block region alignment ─────────────────────────────────────

describe("adaptExistingPageRecord — table region alignment", () => {
  it("backfills region.extractedTable via explicit region_sequence", () => {
    const page = legacyPage({
      contentRegions: [
        { sequence: 1, type: "table", label: "Spell levels", bbox: { x: 5, y: 33, w: 90, h: 45 } },
      ],
    });
    const ocr = {
      structuredData: {
        content_blocks: [
          { block_type: "paragraph", text: "intro" },
          { block_type: "table", region_sequence: 1, caption: "Spell levels", column_headers: ["Level", "Slots"], rows: [{ Level: "1", Slots: "2" }] },
        ],
      },
    };
    const adapted = adaptExistingPageRecord(page, ocr, magazineDoc);

    expect(adapted.contentRegions[0].extractedTable).toMatchObject({ block_type: "table", caption: "Spell levels" });
    expect(adapted.provenance.tablesAligned).toBe(1);
  });

  it("aligns by bbox IoU when blocks carry no region_sequence", () => {
    const page = legacyPage({
      contentRegions: [
        { sequence: 1, type: "table", bbox: { x: 5, y: 10, w: 40, h: 20 } },
        { sequence: 2, type: "stat_block", bbox: { x: 55, y: 40, w: 40, h: 30 } },
      ],
    });
    const ocr = {
      structuredData: {
        content_blocks: [
          { block_type: "stat_block", bbox: { x: 55, y: 40, w: 40, h: 30 }, caption: "Goblin", rows: [] },
          { block_type: "table", bbox: { x: 5, y: 10, w: 40, h: 20 }, caption: "Weapons", rows: [] },
        ],
      },
    };
    const adapted = adaptExistingPageRecord(page, ocr, magazineDoc);

    expect(adapted.contentRegions[0].extractedTable).toMatchObject({ caption: "Weapons" });
    expect(adapted.contentRegions[1].extractedTable).toMatchObject({ caption: "Goblin" });
  });

  it("falls back to reading-order pairing, then lets json_correction overwrite", () => {
    const page = legacyPage({
      contentRegions: [
        { sequence: 1, type: "table", bbox: { x: 5, y: 10, w: 40, h: 20 }, extractedTable: { caption: "stale raw guess" } },
      ],
    });
    const ocrRaw = {
      structuredData: { content_blocks: [{ block_type: "table", caption: "by-order table", rows: [] }] },
    };
    // Raw source only fills gaps — existing extractedTable survives.
    const filled = adaptExistingPageRecord(page, ocrRaw, magazineDoc);
    expect(filled.contentRegions[0].extractedTable).toEqual({ caption: "stale raw guess" });

    // Corrected source wins and overwrites.
    const ocrCorrected = {
      correctedStructuredData: {
        json_correction: { content_blocks: [{ block_type: "table", caption: "human table", rows: [{ a: "1" }] }] },
      },
    };
    const overwritten = adaptExistingPageRecord(page, ocrCorrected, magazineDoc);
    expect(overwritten.contentRegions[0].extractedTable).toMatchObject({ caption: "human table" });
  });
});

// ─── Continuity backfill ─────────────────────────────────────────────────────

describe("adaptExistingPageRecord — magazine jump continuity backfill", () => {
  it("backfills continuesToPrintedPage + marker text from a legacy footer region", () => {
    const adapted = adaptExistingPageRecord(legacyPage(), { rawText: "Ecology prose…" }, magazineDoc);

    expect(adapted.continuityFlags.continuesToPrintedPage).toBe("74");
    expect(adapted.continuityFlags.continuationMarkerText).toBe("Continued on page 74");
    expect(adapted.provenance.continuityBackfilled).toBe(true);
    expect(adapted.continuityFlags.continuesFromPreviousPage).toBe(false);
  });

  it("detects 'Continued from page 18' in the native PDF text layer", () => {
    const page = legacyPage({
      nativeText: "(Continued from page 18) within a 140-foot cone.",
      contentRegions: [],
    });
    const adapted = adaptExistingPageRecord(page, null, magazineDoc);

    expect(adapted.continuityFlags.continuedFromPrintedPage).toBe("18");
    expect(adapted.continuityFlags.continuesToPrintedPage).toBeNull();
  });

  it("never overwrites values already set by content_break_detect", () => {
    const page = legacyPage({
      contentRegions: [],
      continuityFlags: {
        continuesFromPreviousPage: true,
        continuesToNextPage: false,
        midSentenceBreakAtEnd: true,
        sectionContinuesFromPreviousPage: false,
        continuesToPrintedPage: "74",
        continuedFromPrintedPage: null,
        continuationMarkerText: "Continued on page 74",
      },
    });
    const ocr = { rawText: "Continued on page 80 for the rest." };
    const adapted = adaptExistingPageRecord(page, ocr, magazineDoc);

    expect(adapted.continuityFlags.continuesToPrintedPage).toBe("74");
    expect(adapted.provenance.continuityBackfilled).toBe(false);
  });

  it("detectMagazineJumpMarkers handles abbreviations, brackets, and roman numerals", () => {
    expect(detectMagazineJumpMarkers("[Cont. on p. IV]").continuesToPrintedPage).toBe("IV");
    expect(detectMagazineJumpMarkers("cont'd from page 12").continuedFromPrintedPage).toBe("12");
    expect(detectMagazineJumpMarkers("see page 33 for continuation").continuesToPrintedPage).toBe("33");
    expect(detectMagazineJumpMarkers("no jumps here").continuesToPrintedPage).toBeNull();
  });
});

// ─── Stratified dataset splits ───────────────────────────────────────────────

describe("assignStratifiedDatasetSplits", () => {
  function makePages(n: number, startId: number, overrides: Partial<SplitCandidatePage> = {}): SplitCandidatePage[] {
    return Array.from({ length: n }, (_, i) => ({
      id: startId + i,
      documentType: "magazine",
      layoutType: "periodical_mixed",
      datasetSplit: null,
      ...overrides,
    }));
  }

  it("assigns 80/10/10 within a stratum of 20 pages", () => {
    const assignments = assignStratifiedDatasetSplits(makePages(20, 1));
    const counts = { train: 0, val: 0, test: 0 } as Record<string, number>;
    for (const a of assignments) counts[a.datasetSplit]++;

    expect(counts).toEqual({ train: 16, val: 2, test: 2 });
  });

  it("prioritizes human-approved pages into train and early val/test slots", () => {
    const pages = makePages(9, 2); // ids 2..10
    for (const p of pages) p.annotatedForTraining = true;
    // One unapproved page with the LOWEST id — approved-first ordering must
    // still place it after all approved pages in the assignment walk.
    pages.push({ id: 1, documentType: "magazine", layoutType: "periodical_mixed", datasetSplit: null });

    const byId = new Map(assignStratifiedDatasetSplits(pages).map(a => [a.pageId, a]));
    // Ordered walk: [2..10 (positions 0..8 → train×8 + val), 1 (position 9 → test)]
    expect(byId.get(1)!.approved).toBe(false);
    expect(byId.get(1)!.datasetSplit).toBe("test");
    expect(byId.get(10)!.datasetSplit).toBe("val"); // last approved claims the val slot
    expect(byId.get(5)!.datasetSplit).toBe("train");
    const counts = { train: 0, val: 0, test: 0 } as Record<string, number>;
    for (const a of byId.values()) counts[a.datasetSplit]++;
    expect(counts).toEqual({ train: 8, val: 1, test: 1 });
  });

  it("stratifies independently per documentType:layoutType key", () => {
    const pages: SplitCandidatePage[] = [
      ...makePages(10, 1),
      ...makePages(10, 11, { documentType: "rulebook", layoutType: "two_column" } as any),
    ];
    const assignments = assignStratifiedDatasetSplits(pages);
    const mag = assignments.filter(a => a.stratumKey === "magazine:periodical_mixed");
    const book = assignments.filter(a => a.stratumKey === "rulebook:two_column");

    expect(mag).toHaveLength(10);
    expect(book).toHaveLength(10);
    expect(mag.filter(a => a.datasetSplit === "train")).toHaveLength(8);
    expect(book.filter(a => a.datasetSplit === "train")).toHaveLength(8);
    expect(mag.filter(a => a.datasetSplit === "val")).toHaveLength(1);
    expect(book.filter(a => a.datasetSplit === "test")).toHaveLength(1);
  });

  it("keeps existing splits (no leakage between reruns) unless reassignExisting", () => {
    const pages = makePages(10, 1);
    pages[0].datasetSplit = "test"; // manually locked golden page
    pages[1].datasetSplit = "val";

    const kept = assignStratifiedDatasetSplits(pages);
    const keptById = new Map(kept.map(a => [a.pageId, a]));
    expect(keptById.get(1)!.datasetSplit).toBe("test");
    expect(keptById.get(1)!.changed).toBe(false);
    expect(keptById.get(2)!.datasetSplit).toBe("val");

    const forced = assignStratifiedDatasetSplits(pages, { reassignExisting: true });
    const forcedById = new Map(forced.map(a => [a.pageId, a]));
    expect(forcedById.get(1)!.datasetSplit).toBe("train");
    expect(forcedById.get(1)!.changed).toBe(true);
  });

  it("is deterministic across calls and input-order permutations", () => {
    const pages = makePages(23, 1);
    const a1 = assignStratifiedDatasetSplits(pages);
    const shuffled = [...pages].reverse();
    const a2 = assignStratifiedDatasetSplits(shuffled);
    const map = (as: typeof a1) => new Map(as.map(x => [x.pageId, x.datasetSplit]));
    expect([...map(a2).entries()].sort((x, y) => x[0] - y[0]))
      .toEqual([...map(a1).entries()].sort((x, y) => x[0] - y[0]));
  });

  it("handles an empty page list", () => {
    expect(assignStratifiedDatasetSplits([])).toEqual([]);
  });
});

// ─── backfillAndAdaptCorpus (mocked DB) ──────────────────────────────────────

describe("backfillAndAdaptCorpus", () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("dryRun computes everything without touching the database", async () => {
    const updateSpy = vi.spyOn(db, "updateDocumentPage").mockResolvedValue(undefined as any);
    vi.spyOn(db, "getAllDocuments").mockResolvedValue([magazineDoc] as any);
    vi.spyOn(db, "getPagesByDocumentId").mockResolvedValue([legacyPage()] as any);
    vi.spyOn(db, "getOcrResultsByPageIds").mockResolvedValue([{ id: 1, pageId: 101, rawText: "prose" }] as any);

    const summary = await backfillAndAdaptCorpus({ dryRun: true });

    expect(updateSpy).not.toHaveBeenCalled();
    expect(summary.dryRun).toBe(true);
    expect(summary.documentsScanned).toBe(1);
    expect(summary.pagesScanned).toBe(1);
    expect(summary.pagesUpdated).toBe(1); // would update
    expect(summary.regionsNormalized).toBe(4);
    expect(summary.continuityBackfilled).toBe(1);
    expect(summary.layoutsSynthesized).toBe(1);
    expect(summary.splitsAssigned).toBe(1); // null → train
    expect(summary.perDocument[0]).toEqual({ documentId: 1, pagesScanned: 1, pagesUpdated: 1 });
  });

  it("writes canonical layoutMetadata, regions, continuityFlags and datasetSplit", async () => {
    const updateSpy = vi.spyOn(db, "updateDocumentPage").mockResolvedValue(undefined as any);
    vi.spyOn(db, "getDocumentById").mockResolvedValue(magazineDoc as any);
    vi.spyOn(db, "getPagesByDocumentId").mockResolvedValue([legacyPage()] as any);
    vi.spyOn(db, "getOcrResultsByPageIds").mockResolvedValue([
      {
        id: 1,
        pageId: 101,
        rawText: "The central eye emits an anti-magic ray.",
        correctedStructuredData: { layout_correction: { layout_type: "periodical_mixed", columns: 2 } },
      },
    ] as any);

    const summary = await backfillAndAdaptCorpus({ documentIds: [1] });

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const [pageId, updates] = updateSpy.mock.calls[0] as [number, Record<string, any>];
    expect(pageId).toBe(101);
    expect(updates.layoutMetadata.layout_type).toBe("periodical_mixed");
    expect(updates.layoutMetadata.confidence).toBe(100);
    expect(updates.contentRegions[2].type).toBe("stat_block");
    expect(updates.continuityFlags.continuesToPrintedPage).toBe("74");
    expect(updates.datasetSplit).toBe("train");
    expect(summary.hitlReconciled).toBe(1);
    expect(summary.pagesFailed).toBe(0);
  });

  it("skips writes for pages already canonical (idempotent rerun)", async () => {
    const first = adaptExistingPageRecord(legacyPage(), { rawText: "prose" }, magazineDoc);
    const alreadyCanonical = legacyPage({
      layoutMetadata: first.layoutMetadata,
      contentRegions: first.contentRegions,
      continuityFlags: first.continuityFlags,
      datasetSplit: "train",
    });

    const updateSpy = vi.spyOn(db, "updateDocumentPage").mockResolvedValue(undefined as any);
    vi.spyOn(db, "getDocumentById").mockResolvedValue(magazineDoc as any);
    vi.spyOn(db, "getPagesByDocumentId").mockResolvedValue([alreadyCanonical] as any);
    vi.spyOn(db, "getOcrResultsByPageIds").mockResolvedValue([{ id: 1, pageId: 101, rawText: "prose" }] as any);

    const summary = await backfillAndAdaptCorpus({ documentIds: [1] });

    expect(updateSpy).not.toHaveBeenCalled();
    expect(summary.pagesUpdated).toBe(0);
    expect(summary.splitsAssigned).toBe(0);
  });

  it("ignores split part pages (partIndex > 0)", async () => {
    vi.spyOn(db, "getDocumentById").mockResolvedValue(magazineDoc as any);
    vi.spyOn(db, "getPagesByDocumentId").mockResolvedValue([
      legacyPage(),
      legacyPage({ id: 102, partIndex: 1 }),
    ] as any);
    vi.spyOn(db, "getOcrResultsByPageIds").mockResolvedValue([] as any);
    const updateSpy = vi.spyOn(db, "updateDocumentPage").mockResolvedValue(undefined as any);

    const summary = await backfillAndAdaptCorpus({ documentIds: [1] });

    expect(summary.pagesScanned).toBe(1);
    const writtenIds = updateSpy.mock.calls.map(c => c[0]);
    expect(writtenIds).toEqual([101]);
  });
});

// ─── exportCorpusStageJsonl ──────────────────────────────────────────────────

describe("exportCorpusStageJsonl", () => {
  const line = (pageId: number, split: string) => JSON.stringify({
    messages: [{ role: "assistant", content: "{}" }],
    metadata: { documentId: 1, pageId, stage: "layout_analysis", split },
  });

  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("aggregates across all documents when documentIds is omitted", async () => {
    vi.spyOn(db, "getAllDocuments").mockResolvedValue([{ id: 1 }, { id: 2 }] as any);
    const exportSpy = vi.spyOn(runner, "exportStageDatasetAsJsonl").mockImplementation(async ({ documentId }) =>
      [line(documentId * 100, "train")].join("\n"));

    const result = await exportCorpusStageJsonl({ stage: "layout_analysis" });

    expect(exportSpy.mock.calls.map(c => c[0].documentId)).toEqual([1, 2]);
    expect(result.recordCount).toBe(2);
    expect(result.documentIds).toEqual([1, 2]);
  });

  it("filters by metadata.split and defaults untagged records to train", async () => {
    vi.spyOn(db, "getAllDocuments").mockResolvedValue([{ id: 7 }] as any);
    const untaged = JSON.stringify({ messages: [], metadata: { documentId: 7, pageId: 1 } });
    vi.spyOn(runner, "exportStageDatasetAsJsonl").mockResolvedValue(
      [line(1, "train"), line(2, "val"), line(3, "test"), untaged, "}{ broken"].join("\n"));

    const val = await exportCorpusStageJsonl({ stage: "bbox_detection", documentIds: [7], split: "val" });
    expect(val.recordCount).toBe(1);
    expect(JSON.parse(val.jsonl).metadata.pageId).toBe(2);

    const train = await exportCorpusStageJsonl({ stage: "bbox_detection", documentIds: [7], split: "train" });
    expect(train.recordCount).toBe(2); // explicit train + untagged default
    expect(train.skippedMalformed).toBe(1);
  });

  it("passes approvedOnly through to the per-document exporter", async () => {
    vi.spyOn(db, "getAllDocuments").mockResolvedValue([{ id: 5 }] as any);
    const exportSpy = vi.spyOn(runner, "exportStageDatasetAsJsonl").mockResolvedValue("");

    const result = await exportCorpusStageJsonl({ stage: "tabular_extraction", approvedOnly: true });

    expect(exportSpy).toHaveBeenCalledWith({
      documentId: 5,
      stage: "tabular_extraction",
      approvedOnly: true,
    });
    expect(result.jsonl).toBe("");
    expect(result.recordCount).toBe(0);
  });
});

// ─── stableStringify sanity ──────────────────────────────────────────────────

describe("stableStringify", () => {
  it("treats key-ordered JSONB variants as equal and Dates canonically", () => {
    expect(stableStringify({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe(stableStringify({ a: [2, { c: 3, d: 4 }], b: 1 }));
    expect(stableStringify({ t: new Date("2026-01-01T00:00:00Z") })).toBe(stableStringify({ t: "2026-01-01T00:00:00.000Z" }));
    expect(stableStringify(null)).not.toBe(stableStringify({}));
  });
});
