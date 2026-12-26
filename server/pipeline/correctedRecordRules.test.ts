import { describe, expect, it } from "vitest";
import {
  BBOX_USER_INSTRUCTION,
  LAYOUT_USER_INSTRUCTION,
  bboxAssistantJson,
  buildCorrectedRecordText,
  buildLayoutAssistant,
  cleanRegions,
  forceFloat,
  humanChangedFields,
  parseJsonish,
  pyJsonStringify,
} from "./correctedRecordRules";

const prompts = {
  layout: "LAYOUT_SYS",
  bbox: "BBOX_SYS",
  layoutContext: (meta: Record<string, unknown>, cols: number) => `CTX(${cols})`,
};

describe("parseJsonish", () => {
  it("passes through objects", () => {
    expect(parseJsonish({ a: 1 })).toEqual({ a: 1 });
  });
  it("parses single-encoded JSON strings", () => {
    expect(parseJsonish('{"a":1}')).toEqual({ a: 1 });
  });
  it("parses double-encoded JSON strings (page 7886 case)", () => {
    expect(parseJsonish(JSON.stringify(JSON.stringify({ columns: 1 })))).toEqual({ columns: 1 });
  });
  it("leaves non-JSON strings alone", () => {
    expect(parseJsonish("not json")).toBe("not json");
  });
});

describe("layout rules", () => {
  const meta = { columns: 2, has_table: false, layout_type: "cover", confidence: 61 };
  const corr = { layout_type: "table_page", confidence: 95 };

  it("humanChangedFields returns sorted changed keys", () => {
    expect(humanChangedFields(corr, meta)).toEqual(["confidence", "layout_type"]);
  });
  it("unchanged fields are not listed", () => {
    expect(humanChangedFields({ columns: 2 }, meta)).toEqual([]);
  });
  it("assistant merges meta+correction with confidence forced to 100", () => {
    const a = buildLayoutAssistant(meta, corr);
    expect(a).toEqual({
      columns: 2,
      has_table: false,
      layout_type: "table_page",
      confidence: 100,
    });
  });
});

describe("serialization (Python json.dumps compatibility)", () => {
  it("uses ', ' / ': ' separators", () => {
    expect(pyJsonStringify({ b: 1, a: [true, null] })).toBe('{"b": 1, "a": [true, null]}');
  });
  it("escapes non-ASCII like ensure_ascii=True", () => {
    expect(pyJsonStringify({ s: "é" })).toBe('{"s": "\\u00e9"}');
  });
  it("keeps integers as integers", () => {
    expect(pyJsonStringify({ n: 100 })).toBe('{"n": 100}');
  });
  it("forceFloat renders ints with one decimal", () => {
    expect(forceFloat(0)).toBe("0.0");
    expect(forceFloat(16)).toBe("16.0");
    expect(forceFloat(99.74)).toBe("99.74");
  });
  it("bboxAssistantJson emits canonical 4-key regions with float coords, source key order", () => {
    const json = bboxAssistantJson([
      { sequence: 1, type: "paragraph", label: "", bbox: { x: 0, y: 1.5, w: 10, h: 20 } },
    ]);
    expect(json).toBe(
      '{"regions": [{"sequence": 1, "type": "paragraph", "label": "", ' +
        '"bbox": {"x": 0.0, "y": 1.5, "w": 10.0, "h": 20.0}}]}',
    );
  });
});

describe("cleanRegions", () => {
  it("falls back sequence/type/label and strips extra keys", () => {
    const [r] = cleanRegions([
      { reviewId: 9, regionType: "heading", label: null, bbox: { x: 1, y: 2, w: 3, h: 4 }, extra: true },
    ]);
    expect(r).toEqual({ sequence: 1, type: "heading", label: "", bbox: { x: 1, y: 2, w: 3, h: 4 } });
  });
  it("defaults type to paragraph", () => {
    const [r] = cleanRegions([{}]);
    expect(r.type).toBe("paragraph");
  });
});

describe("buildCorrectedRecordText", () => {
  const base = {
    documentId: 381,
    pageId: 100,
    pageNumber: 7,
    datasetSplit: "train",
    pageLayoutMetadata: { columns: 2, has_table: true, confidence: 55 },
  };

  it("layout: null when no layout_correction", () => {
    expect(buildCorrectedRecordText("layout_analysis", { ...base }, "data:,IMG", prompts)).toBeNull();
  });

  it("layout: builds stamped record", () => {
    const rec = buildCorrectedRecordText(
      "layout_analysis",
      { ...base, layoutCorrection: { layout_type: "table_page" } },
      "data:,IMG",
      prompts,
    );
    expect(rec).not.toBeNull();
    expect(rec!.messages[0].content).toBe("LAYOUT_SYS");
    const user = rec!.messages[1] as any;
    expect(user.content[0]).toEqual({ type: "image", image: "data:,IMG" });
    expect(user.content[1].text).toBe(LAYOUT_USER_INSTRUCTION);
    expect(rec!.messages[2].content).toBe(
      '{"columns": 2, "has_table": true, "confidence": 100, "layout_type": "table_page"}',
    );
    expect(rec!.metadata.humanCorrected).toBe(true);
    expect(rec!.metadata.layoutSource).toBe("hitl_layout_correction");
    expect(rec!.metadata.humanChangedFields).toEqual(["layout_type"]);
  });

  it("bbox: null for empty/missing regions_correction", () => {
    expect(
      buildCorrectedRecordText("bbox_detection", { ...base, regionsCorrection: [] }, "data:,IMG", prompts),
    ).toBeNull();
  });

  it("bbox: user context comes from MODEL-original layout metadata", () => {
    const rec = buildCorrectedRecordText(
      "bbox_detection",
      {
        ...base,
        regionsCorrection: [{ sequence: 1, type: "table", label: "T", bbox: { x: 0, y: 0, w: 1, h: 1 } }],
      },
      "data:,IMG",
      prompts,
    );
    const user = rec!.messages[1] as any;
    expect(user.content[1].text).toBe(`CTX(2)\n\n${BBOX_USER_INSTRUCTION}`);
    expect(rec!.messages[2].content).toBe(
      '{"regions": [{"sequence": 1, "type": "table", "label": "T", ' +
        '"bbox": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}}]}',
    );
    expect(rec!.metadata.regionSource).toBe("hitl_regions_correction");
  });
});
