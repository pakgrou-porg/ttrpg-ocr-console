/**
 * HITL guard helpers — protect human-reviewed page data from silent overwrite.
 *
 * Background: the bbox_detection and layout_analysis stages wrote
 * `contentRegions` / `layoutMetadata` unconditionally. Re-running either stage
 * on a document that had already been through HITL review silently destroyed
 * the reviewed corrections on every reviewed page (1,216 pages carried a
 * non-empty regions_correction when this guard was added). These helpers
 * detect the reviewed state so the pipeline can preserve it.
 *
 * Storage shapes (verified against the live DB 2026-12-25):
 *  - `ocr_results.corrected_structured_data` is a jsonb object.
 *  - `regions_correction` is normally a jsonb array of region objects.
 *  - `layout_correction` appears BOTH as a jsonb object AND as a double-encoded
 *    JSON string — every consumer must parse defensively.
 */

/** Parse a value that may be JSON-encoded, up to `maxPasses` times. Returns null on failure. */
export function parseMaybeJsonLoops(value: unknown, maxPasses = 3): unknown {
  let current = value;
  for (let i = 0; i < maxPasses && typeof current === "string"; i++) {
    try {
      current = JSON.parse(current);
    } catch {
      return null;
    }
  }
  return current;
}

function correctedStructuredDataOf(existingOcr: any): Record<string, unknown> | null {
  const csd = parseMaybeJsonLoops(
    existingOcr?.correctedStructuredData ?? existingOcr?.corrected_structured_data,
  );
  if (!csd || typeof csd !== "object" || Array.isArray(csd)) return null;
  return csd as Record<string, unknown>;
}

/**
 * Human-reviewed content regions for a page, or null when the page has no
 * non-empty `regions_correction`. A non-empty array means a human edited the
 * regions — machine output must not overwrite it.
 */
export function extractHitlReviewedRegions(existingOcr: any): any[] | null {
  const csd = correctedStructuredDataOf(existingOcr);
  if (!csd || !("regions_correction" in csd)) return null;
  const rc = parseMaybeJsonLoops(csd.regions_correction);
  return Array.isArray(rc) && rc.length > 0 ? rc : null;
}

/**
 * Human-reviewed layout metadata for a page, or null when the page has no
 * non-empty `layout_correction`.
 */
export function extractHitlReviewedLayout(existingOcr: any): Record<string, unknown> | null {
  const csd = correctedStructuredDataOf(existingOcr);
  if (!csd || !("layout_correction" in csd)) return null;
  const lc = parseMaybeJsonLoops(csd.layout_correction);
  if (lc && typeof lc === "object" && !Array.isArray(lc) && Object.keys(lc).length > 0) {
    return lc as Record<string, unknown>;
  }
  return null;
}
