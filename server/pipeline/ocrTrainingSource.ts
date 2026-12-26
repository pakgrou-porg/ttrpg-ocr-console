/** OCR export selection. Correction metadata identifies the record, not field-level
 * review or approval; keep those concepts separate in emitted metadata. */
type RecordObject = Record<string, unknown>;
type OcrSource = {
  correctedText?: string | null;
  correctedStructuredData?: unknown;
  correctedBy?: number | null;
  correctedAt?: Date | string | null;
  structuredData?: unknown;
};
export type OcrTrainingSelection = {
  structured: RecordObject | null;
  source: "corrected_text_field" | "corrected_json_field" | "corrected_structure_field" | "model_structured_data" | "conflicting_corrections" | "invalid_corrected_blocks" | "none";
  correctionReviewerMetadata: boolean;
};

function objectValue(value: unknown): RecordObject | null {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordObject : null;
}

function nonblank(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function populatedCell(value: unknown): boolean {
  return nonblank(value) || (typeof value === "number" && Number.isFinite(value));
}

const TEXT_BLOCKS = new Set([
  "text", "heading", "subheading", "subheader", "sub_heading", "paragraph", "list", "list-item", "list_item", "bullet",
  "sidebar", "callout", "caption", "stat_line", "stat_block", "stat-block", "footnote", "header", "footer",
  "page_number", "page-number", "running_header", "running_footer", "box", "boxed_text",
]);

function usableBlock(value: unknown): boolean {
  // Normalization handles objects only; do not accept JSON-string blocks that it would drop.
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const b = value as RecordObject;
  const type = typeof (b.block_type ?? b.type) === "string" ? String(b.block_type ?? b.type).toLowerCase().trim() : "paragraph";
  if (type === "table") {
    const rows = Array.isArray(b.rows) ? b.rows : Array.isArray(b.data) ? b.data : [];
    const hasCells = rows.some(row => Array.isArray(row)
      ? row.some(populatedCell)
      : !!row && typeof row === "object" && Object.values(row).some(populatedCell));
    if (hasCells) return true;
  }
  if (type === "rule_term") return nonblank(b.term) && nonblank(b.definition);
  return TEXT_BLOCKS.has(type) && (nonblank(b.text) || nonblank(b.content));
}

function structuredState(value: unknown): { object: RecordObject | null; state: "usable" | "empty" | "invalid" } {
  const obj = objectValue(value);
  if (!obj || !Array.isArray(obj.content_blocks) || obj.content_blocks.length === 0) return { object: null, state: "empty" };
  const valid = obj.content_blocks.filter(usableBlock).length;
  if (valid === obj.content_blocks.length) return { object: obj, state: "usable" };
  // Nonempty but unusable corrected OCR needs review, not silent model substitution.
  return { object: null, state: "invalid" };
}

function comparableText(obj: RecordObject): string | null {
  const blocks = obj.content_blocks as unknown[];
  const parts: string[] = [];
  for (const item of blocks) {
    const b = objectValue(item);
    if (!b || typeof (b.text ?? b.content) !== "string") return null;
    parts.push(String(b.text ?? b.content));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** A record-level reviewer/time is evidence that a correction was saved, not
 * that a particular block or inherited confidence was verified. When separate
 * text and structured corrections coexist, refuse a mismatch: the schema has
 * no per-field revision timestamps. */
export function selectOcrTrainingSource(ocr: OcrSource | null | undefined): OcrTrainingSelection {
  const reviewedRecord = ocr?.correctedBy != null && ocr?.correctedAt != null;
  if (reviewedRecord) {
    const correction = objectValue(ocr?.correctedStructuredData);
    const json = structuredState(correction?.json_correction);
    const structure = structuredState(correction?.structure_correction);
    if (json.state === "invalid" || (json.state === "empty" && structure.state === "invalid")) {
      return { structured: null, source: "invalid_corrected_blocks", correctionReviewerMetadata: true };
    }
    const selected = json.object ?? structure.object;
    const selectedSource = json.object ? "corrected_json_field" : "corrected_structure_field";
    if (nonblank(ocr?.correctedText)) {
      if (selected) {
        const structuredText = comparableText(selected);
        const correctedText = ocr!.correctedText!.replace(/\s+/g, " ").trim();
        if (structuredText !== correctedText) return { structured: null, source: "conflicting_corrections", correctionReviewerMetadata: true };
        return { structured: selected, source: selectedSource, correctionReviewerMetadata: true };
      }
      return { structured: { content_blocks: [{ block_type: "paragraph", text: ocr!.correctedText }] }, source: "corrected_text_field", correctionReviewerMetadata: true };
    }
    if (selected) return { structured: selected, source: selectedSource, correctionReviewerMetadata: true };
  }
  const model = objectValue(ocr?.structuredData);
  return { structured: model, source: model ? "model_structured_data" : "none", correctionReviewerMetadata: reviewedRecord };
}
