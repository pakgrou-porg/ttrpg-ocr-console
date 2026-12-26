import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { selectOcrTrainingSource } from "./ocrTrainingSource";

const model = { content_blocks: [{ type: "paragraph", text: "model" }], confidence: 40 };
const review = { correctedBy: 7, correctedAt: "2026-01-01" };

describe("selectOcrTrainingSource", () => {
  it("falls back to model for empty, malformed, unrelated and unverified corrections", () => {
    for (const correctedStructuredData of [
      { json_correction: { content_blocks: [] } }, { json_correction: "{" },
      { layout_correction: "body_text", regions_correction: [{ type: "stat_block" }] },
      { structure_correction: { chapter: "foo", page_summary: "bar" } },
    ]) {
      const got = selectOcrTrainingSource({ ...review, correctedStructuredData, structuredData: model });
      assert.equal(got.source, "model_structured_data");
      assert.deepEqual(got.structured, model);
    }
    const unverified = selectOcrTrainingSource({ correctedText: "human?", correctedStructuredData: { json_correction: { content_blocks: [{ text: "x" }] } }, structuredData: model });
    assert.equal(unverified.source, "model_structured_data");
    assert.equal(unverified.correctionReviewerMetadata, false);
  });
  it("uses the text correction without combining possibly stale structures or confidence", () => {
    const got = selectOcrTrainingSource({ ...review, correctedText: "Reviewed text", correctedStructuredData: { layout_correction: { type: "body_text" } }, structuredData: model });
    assert.equal(got.source, "corrected_text_field");
    assert.deepEqual(got.structured, { content_blocks: [{ block_type: "paragraph", text: "Reviewed text" }] });
    assert.equal(Object.hasOwn(got.structured!, "confidence"), false);
  });
  it("prefers a usable structured correction, including JSON strings and table cells", () => {
    const json = { content_blocks: [{ type: "table", rows: [["HP", "7"]] }] };
    const input = { ...review, correctedText: " ", correctedStructuredData: { json_correction: JSON.stringify(json) }, structuredData: model };
    const before = JSON.stringify(input);
    assert.deepEqual(selectOcrTrainingSource(input).structured, json);
    assert.equal(selectOcrTrainingSource(input).source, "corrected_json_field");
    assert.equal(JSON.stringify(input), before);
    const structure = { content_blocks: [{ type: "rule_term", term: "AC", definition: "Armor Class" }] };
    assert.equal(selectOcrTrainingSource({ ...review, correctedStructuredData: { json_correction: { content_blocks: [] }, structure_correction: structure }, structuredData: model }).source, "corrected_structure_field");
  });
  it("refuses conflicting or partially invalid corrections instead of inventing field ordering", () => {
    const got = selectOcrTrainingSource({ ...review, correctedText: "updated text", correctedStructuredData: { json_correction: { content_blocks: [{ text: "old text" }] } }, structuredData: model });
    assert.equal(got.source, "conflicting_corrections");
    assert.equal(got.structured, null);
    const same = selectOcrTrainingSource({ ...review, correctedText: "same text", correctedStructuredData: { json_correction: { content_blocks: [{ type: "paragraph", text: "same text" }] } }, structuredData: model });
    assert.equal(same.source, "corrected_json_field");
    const partial = selectOcrTrainingSource({ ...review, correctedStructuredData: { json_correction: { content_blocks: [{ text: "valid" }, {}] } }, structuredData: model });
    assert.equal(partial.source, "invalid_corrected_blocks");
    assert.equal(partial.structured, null);
  });
  it("does not treat row-only stat blocks as supported OCR lines", () => {
    const got = selectOcrTrainingSource({ ...review, correctedStructuredData: { json_correction: { content_blocks: [{ type: "stat_block", rows: [["HP", "7"]] }] } }, structuredData: model });
    assert.equal(got.source, "invalid_corrected_blocks");
    assert.equal(got.structured, null);
    const blankTable = selectOcrTrainingSource({ ...review, correctedStructuredData: { json_correction: { content_blocks: [{ type: "table", caption: "caption", rows: [[" "]] }] } }, structuredData: model });
    assert.equal(blankTable.source, "invalid_corrected_blocks");
  });
  it("rejects JSON-string blocks that the exporter normalizer would discard", () => {
    const got = selectOcrTrainingSource({ ...review, correctedStructuredData: { json_correction: { content_blocks: [JSON.stringify({ type: "paragraph", text: "real text" })] } }, structuredData: model });
    assert.equal(got.source, "invalid_corrected_blocks");
    assert.equal(got.structured, null);
  });
  it("does not invent OCR for missing data", () => {
    assert.deepEqual(selectOcrTrainingSource(null), { structured: null, source: "none", correctionReviewerMetadata: false });
  });
});
