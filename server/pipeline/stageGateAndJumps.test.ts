import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  PRIMARY_PIPELINE_STAGES,
  resolveActiveStages,
  getNextPrimaryStage,
} from "./runner";
import { parseJsonResponse } from "./invoke";
import { assembleDocumentContent } from "./contentAssembly";
import * as db from "../db";

describe("Google Gemini & Reasoning Model JSON Parsing", () => {
  it("cleanly parses markdown-fenced JSON even if a leading brace or <think> block is present", () => {
    const geminiFenced = "```json\n{\"layout_type\":\"periodical_mixed\",\"columns\":3}\n```";
    expect(parseJsonResponse(geminiFenced)).toEqual({
      layout_type: "periodical_mixed",
      columns: 3,
    });

    const withThinkAndFence = "<think>Analyzing layout columns...</think>\n```json\n{\"layout_type\":\"body_text\",\"columns\":2}\n```";
    expect(parseJsonResponse(withThinkAndFence)).toEqual({
      layout_type: "body_text",
      columns: 2,
    });
  });
});

describe("Stage-Gated Execution Helpers", () => {
  it("resolves all primary stages when no targetStages or stopAfterStage is provided", () => {
    expect(resolveActiveStages(null, null)).toEqual([...PRIMARY_PIPELINE_STAGES]);
  });

  it("slices stages up to stopAfterStage when stopAfterStage is specified", () => {
    expect(resolveActiveStages(null, "layout_analysis")).toEqual(["layout_analysis"]);
    expect(resolveActiveStages(null, "bbox_detection")).toEqual([
      "layout_analysis",
      "bbox_detection",
    ]);
    expect(resolveActiveStages(null, "tabular_extraction")).toEqual([
      "layout_analysis",
      "bbox_detection",
      "ocr_extraction",
      "tabular_extraction",
    ]);
  });

  it("filters to explicit targetStages in canonical order", () => {
    expect(resolveActiveStages(["bbox_detection"], "bbox_detection")).toEqual(["bbox_detection"]);
    expect(resolveActiveStages(["content_break_detect", "ocr_extraction"], null)).toEqual([
      "ocr_extraction",
      "content_break_detect",
    ]);
  });

  it("advances to the next primary stage in sequence", () => {
    expect(getNextPrimaryStage(null)).toBe("layout_analysis");
    expect(getNextPrimaryStage("layout_analysis")).toBe("bbox_detection");
    expect(getNextPrimaryStage("bbox_detection")).toBe("ocr_extraction");
    expect(getNextPrimaryStage("ocr_extraction")).toBe("tabular_extraction");
    expect(getNextPrimaryStage("tabular_extraction")).toBe("content_break_detect");
    expect(getNextPrimaryStage("content_break_detect")).toBeNull();
  });
});

describe("Magazine Non-Contiguous Jump Stitching in assembleDocumentContent", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("parks an open block at a magazine jump ('Continued on page 74') and stitches it onto printed page 74 without merging into page 19", async () => {
    vi.spyOn(db, "getPagesByDocumentId").mockResolvedValue([
      {
        id: 101,
        documentId: 1,
        pageNumber: 20,
        printedPageLabel: "18",
        continuityFlags: {
          continuesFromPreviousPage: false,
          continuesToNextPage: false,
          continuesToPrintedPage: "74",
          continuedFromPrintedPage: null,
          continuationMarkerText: "Continued on page 74",
          midSentenceBreakAtEnd: true,
          sectionContinuesFromPreviousPage: false,
        },
      } as any,
      {
        id: 102,
        documentId: 1,
        pageNumber: 21,
        printedPageLabel: "19",
        continuityFlags: {
          continuesFromPreviousPage: false,
          continuesToNextPage: false,
          midSentenceBreakAtEnd: false,
          sectionContinuesFromPreviousPage: false,
        },
      } as any,
      {
        id: 150,
        documentId: 1,
        pageNumber: 76,
        printedPageLabel: "74",
        continuityFlags: {
          continuesFromPreviousPage: false,
          continuesToNextPage: false,
          continuesToPrintedPage: null,
          continuedFromPrintedPage: "18",
          continuationMarkerText: "Continued from page 18",
          midSentenceBreakAtEnd: false,
          sectionContinuesFromPreviousPage: false,
        },
      } as any,
    ]);

    vi.spyOn(db, "getOcrResultsByPageIds").mockResolvedValue([
      {
        id: 201,
        pageId: 101,
        structuredData: {
          content_blocks: [
            { block_type: "heading", level: 1, text: "The Ecology of the Beholder" },
            { block_type: "paragraph", text: "The central eye emits an anti-magic ray that suppresses all spells (Continued on page 74)" },
          ],
        },
      } as any,
      {
        id: 202,
        pageId: 102,
        structuredData: {
          content_blocks: [
            { block_type: "heading", level: 1, text: "Unrelated Intervening Article" },
            { block_type: "paragraph", text: "This article on page 19 must not be merged into the Beholder article." },
          ],
        },
      } as any,
      {
        id: 250,
        pageId: 150,
        structuredData: {
          content_blocks: [
            { block_type: "heading", level: 2, text: "The Ecology of the Beholder (Continued from page 18)" },
            { block_type: "paragraph", text: "(Continued from page 18) within a 140-foot cone in front of the creature." },
          ],
        },
      } as any,
    ]);

    vi.spyOn(db, "deleteContentBlocksByDocumentId").mockResolvedValue(undefined as any);
    let capturedBlocks: any[] = [];
    vi.spyOn(db, "createDocumentContentBlocks").mockImplementation(async (blocks: any[]) => {
      capturedBlocks = blocks;
      return undefined as any;
    });

    await assembleDocumentContent(1, 999);

    expect(capturedBlocks.length).toBe(4);
    const stitchedBlock = capturedBlocks.find(b => b.isCrossPage === true);
    expect(stitchedBlock).toBeDefined();
    expect(stitchedBlock.startPageNumber).toBe(20);
    expect(stitchedBlock.endPageNumber).toBe(76);
    expect(stitchedBlock.content).toBe(
      "The central eye emits an anti-magic ray that suppresses all spells within a 140-foot cone in front of the creature.",
    );
    expect(stitchedBlock.metadata.isMagazineJump).toBe(true);
    expect(stitchedBlock.sourceRegions).toEqual([
      { pageId: 101, pageNumber: 20, blockIdx: 1 },
      { pageId: 150, pageNumber: 76, blockIdx: 1 },
    ]);
  });
});
