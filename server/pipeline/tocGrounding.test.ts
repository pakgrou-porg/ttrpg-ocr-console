import { describe, expect, it } from "vitest";
import {
  FRONT_MATTER_TOC_MAX_PAGES,
  extractFrontMatterTocEntries,
  buildDocumentMasterTocSkeleton,
  formatPageMasterTocGrounding,
} from "./tocGrounding";

describe("tocGrounding (15-page front-matter scan + document heading skeleton)", () => {
  it("defaults FRONT_MATTER_TOC_MAX_PAGES to 15 pages for multi-page rulebook & magazine TOCs", () => {
    expect(FRONT_MATTER_TOC_MAX_PAGES).toBe(15);
  });

  it("extracts dotted-leader and magazine leading-number TOC entries across pages 1..15", () => {
    const pages = [
      {
        pageNumber: 3,
        rawText: "TABLE OF CONTENTS\nCHARACTER ABILITIES ........ 9\nCHARACTER CLASSES ........ 18\n",
      },
      {
        pageNumber: 12,
        rawText: "APPENDIX C: RANDOM MONSTER ENCOUNTERS ... 118\n34  THE SWARM\n",
      },
      {
        pageNumber: 19,
        rawText: "SHOULD NOT BE PARSED AS FRONT MATTER TOC ... 99\n",
      },
    ];
    const entries = extractFrontMatterTocEntries(pages);
    expect(entries.map((e) => e.title)).toEqual([
      "CHARACTER ABILITIES",
      "CHARACTER CLASSES",
      "APPENDIX C: RANDOM MONSTER ENCOUNTERS",
      "THE SWARM",
    ]);
    expect(entries[2].inferredLevel).toBe("appendix");
    expect(entries[2].targetPrintedPage).toBe("118");
  });

  it("builds a full-document heading skeleton and formats page Master TOC grounding context", () => {
    const skel = buildDocumentMasterTocSkeleton({
      documentId: 343,
      documentTitle: "Players Handbook - 1st Edition",
      documentType: "book",
      pages: [
        {
          pageNumber: 4,
          printedPageLabel: "4",
          rawText: "CHARACTER ABILITIES ........ 9\n",
        },
        {
          pageNumber: 10,
          printedPageLabel: "9",
          structuredData: {
            content_blocks: [
              { block_type: "heading", text: "CHARACTER ABILITIES", level: 1 },
              { block_type: "subheading", text: "Strength", level: 3 },
            ],
          },
          regions: [
            { type: "heading", bbox: { x: 4, y: 2, w: 40, h: 3.6 } },
            { type: "subheading", bbox: { x: 4, y: 8, w: 20, h: 1.8 } },
          ],
        },
        {
          pageNumber: 11,
          printedPageLabel: "10",
          structuredData: {
            content_blocks: [{ block_type: "heading", text: "INTELLIGENCE", level: 2 }],
          },
        },
      ],
    });

    const formatted = formatPageMasterTocGrounding(skel, 10, "9");
    expect(formatted).toContain("FRONT-MATTER 15-PAGE SCAN");
    expect(formatted).toContain('"CHARACTER ABILITIES" (chapter, p.9)');
    expect(formatted).toContain('>>> CURRENT PAGE (printed=9): [chapter] "CHARACTER ABILITIES"; [subsection] "Strength"');

    const nextFormatted = formatPageMasterTocGrounding(skel, 11, "10");
    expect(nextFormatted).toContain('Active Breadcrumb Entering Page 11: chapter="CHARACTER ABILITIES"');
  });
});
