import { describe, expect, it } from "vitest";
import {
  extractHitlReviewedLayout,
  extractHitlReviewedRegions,
  parseMaybeJsonLoops,
} from "./hitlGuard";

describe("parseMaybeJsonLoops", () => {
  it("passes through non-strings", () => {
    expect(parseMaybeJsonLoops({ a: 1 })).toEqual({ a: 1 });
    expect(parseMaybeJsonLoops(null)).toBe(null);
  });
  it("unwraps double-encoded JSON", () => {
    expect(parseMaybeJsonLoops(JSON.stringify(JSON.stringify({ a: 1 })))).toEqual({ a: 1 });
  });
  it("returns null on malformed JSON", () => {
    expect(parseMaybeJsonLoops("{oops")).toBe(null);
  });
});

describe("extractHitlReviewedRegions", () => {
  it("null when no ocr row / no corrections", () => {
    expect(extractHitlReviewedRegions(undefined)).toBe(null);
    expect(extractHitlReviewedRegions({})).toBe(null);
    expect(extractHitlReviewedRegions({ correctedStructuredData: { ocr_correction: "x" } })).toBe(null);
  });
  it("null for empty regions_correction array", () => {
    expect(extractHitlReviewedRegions({ correctedStructuredData: { regions_correction: [] } })).toBe(null);
  });
  it("returns native jsonb array", () => {
    const regions = [{ type: "heading", bbox: { x: 1, y: 2, w: 3, h: 4 } }];
    expect(extractHitlReviewedRegions({ correctedStructuredData: { regions_correction: regions } })).toEqual(regions);
  });
  it("returns regions from double-encoded string", () => {
    const regions = [{ type: "stat_block", bbox: { x: 0, y: 0, w: 10, h: 10 } }];
    const row = { correctedStructuredData: JSON.stringify({ regions_correction: JSON.stringify(regions) }) };
    expect(extractHitlReviewedRegions(row)).toEqual(regions);
  });
  it("snake_case row shape also works", () => {
    const regions = [{ type: "list" }];
    expect(extractHitlReviewedRegions({ corrected_structured_data: { regions_correction: regions } })).toEqual(regions);
  });
});

describe("extractHitlReviewedLayout", () => {
  it("null when absent or empty", () => {
    expect(extractHitlReviewedLayout(undefined)).toBe(null);
    expect(extractHitlReviewedLayout({ correctedStructuredData: { layout_correction: {} } })).toBe(null);
  });
  it("returns object shape", () => {
    const layout = { layout_type: "two_column", columns: 2, has_table: true };
    expect(extractHitlReviewedLayout({ correctedStructuredData: { layout_correction: layout } })).toEqual(layout);
  });
  it("returns double-encoded string shape", () => {
    const layout = { layout_type: "body_text", columns: 2 };
    const row = { correctedStructuredData: { layout_correction: JSON.stringify(layout) } };
    expect(extractHitlReviewedLayout(row)).toEqual(layout);
  });
});
