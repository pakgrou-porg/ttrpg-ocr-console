import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../db";
import { exportStageDatasetAsJsonl } from "./runner";

describe("OCR stage export correction selection", () => {
  afterEach(() => vi.restoreAllMocks());
  it("exports the selected target and record-level provenance, retaining split filtering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kodex-ocr-export-"));
    try {
      const image = join(dir, "page.png");
      await writeFile(image, "invalid image: fallback reads bytes");
      const page = (id: number, datasetSplit: string) => ({ id, documentId: 397, pageNumber: id, partIndex: 0, datasetSplit, rawPngUrl: image, wasPreprocessed: false });
      vi.spyOn(db, "getDocumentById").mockResolvedValue({ id: 397, title: "Example" } as any);
      vi.spyOn(db, "getPagesByDocumentId").mockResolvedValue([page(1, "train"), page(2, "train"), page(3, "val"), page(4, "train")] as any);
      const model = { content_blocks: [{ type: "paragraph", text: "model target" }] };
      const review = { correctedBy: 3, correctedAt: new Date("2026-01-01") };
      vi.spyOn(db, "getOcrResultsByPageIds").mockResolvedValue([
        { pageId: 1, structuredData: model, ...review, correctedStructuredData: { json_correction: { content_blocks: [] } } },
        { pageId: 2, structuredData: model, ...review, correctedText: "Corrected OCR" },
        { pageId: 3, structuredData: model, ...review, correctedStructuredData: { json_correction: JSON.stringify({ content_blocks: [{ type: "paragraph", text: "Corrected JSON" }] }) } },
        { pageId: 4 },
      ] as any);
      const read = async (split: "train" | "val") => (await exportStageDatasetAsJsonl({ documentId: 397, stage: "ocr_extraction", split })).split("\n").filter(Boolean).map(line => JSON.parse(line));
      const train = await read("train");
      expect(train).toHaveLength(2);
      expect(train[0].metadata.ocrTargetSource).toBe("model_structured_data");
      expect(JSON.parse(train[0].messages[2].content).content_blocks[0].text).toBe("model target");
      expect(train[1].metadata.ocrTargetSource).toBe("corrected_text_field");
      expect(train[1].metadata.ocrApprovalRecordedAt).toBeNull();
      expect(JSON.parse(train[1].messages[2].content).content_blocks[0].text).toBe("Corrected OCR");
      const val = await read("val");
      expect(val).toHaveLength(1);
      expect(val[0].metadata.ocrTargetSource).toBe("corrected_json_field");
      expect(JSON.parse(val[0].messages[2].content).content_blocks[0].text).toBe("Corrected JSON");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
