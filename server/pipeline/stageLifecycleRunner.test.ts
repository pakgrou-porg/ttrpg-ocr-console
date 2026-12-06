import { describe, expect, it, vi } from "vitest";
import {
  STAGE_LIFECYCLE_MODELS,
  StageModelLifecycleCoordinator,
  buildStageLifecyclePlan,
  canHotSwapBetweenStages,
} from "./stageLifecycleRunner";

describe("On-Demand Stage Model Lifecycle Runner", () => {
  it("identifies shared base model families for hot-swapping across Stages 3, 4, and 5", () => {
    expect(canHotSwapBetweenStages("layout_analysis", "bbox_detection")).toBe(false);
    expect(canHotSwapBetweenStages("bbox_detection", "tabular_extraction")).toBe(false);
    expect(canHotSwapBetweenStages("tabular_extraction", "ocr_extraction")).toBe(true);
    expect(canHotSwapBetweenStages("ocr_extraction", "content_break_detect")).toBe(true);
    expect(canHotSwapBetweenStages("tabular_extraction", "content_break_detect")).toBe(true);
  });

  it("builds a deterministic stage-phased ingestion plan with cold loads, hot-swaps, and VRAM unloads", () => {
    const plan = buildStageLifecyclePlan([
      "layout_analysis",
      "bbox_detection",
      "tabular_extraction",
      "ocr_extraction",
      "content_break_detect",
    ]);

    expect(plan).toHaveLength(5);
    expect(plan[0]).toMatchObject({
      stage: "layout_analysis",
      adapterId: "kodex-layout-lora",
      activationStrategy: "cold_load",
      deactivationAfterStage: "unload_vram",
    });
    expect(plan[1]).toMatchObject({
      stage: "bbox_detection",
      adapterId: "kodex-vision-bbox-detector",
      activationStrategy: "cold_load",
      deactivationAfterStage: "unload_vram",
    });
    expect(plan[2]).toMatchObject({
      stage: "tabular_extraction",
      adapterId: "kodex-tabular-lora",
      activationStrategy: "cold_load",
      deactivationAfterStage: "keep_base_for_hot_swap",
    });
    expect(plan[3]).toMatchObject({
      stage: "ocr_extraction",
      adapterId: "kodex-ocr-lora",
      activationStrategy: "hot_swap_adapter",
      deactivationAfterStage: "keep_base_for_hot_swap",
    });
    expect(plan[4]).toMatchObject({
      stage: "content_break_detect",
      adapterId: "kodex-breaks-lora",
      activationStrategy: "hot_swap_adapter",
      deactivationAfterStage: "unload_vram",
    });
  });

  it("executes batch stage-phased ingestion: activates once per stage, hot-swaps shared base, and unloads VRAM", async () => {
    const hookEvents: string[] = [];
    const coordinator = new StageModelLifecycleCoordinator({
      daemonEndpointUrl: null,
      backendHook: {
        onActivate: async (desc, _mode, action) => {
          hookEvents.push(`${action}:${desc.stage}:${desc.adapterId}`);
        },
        onDeactivate: async (desc, reason) => {
          hookEvents.push(`${reason}:${desc.stage}:${desc.adapterId}`);
        },
      },
    });

    const pages = [{ pageNumber: 1 }, { pageNumber: 2 }, { pageNumber: 3 }];
    const pageCalls: string[] = [];

    await coordinator.runStagePhasedIngestion(
      [
        "layout_analysis",
        "bbox_detection",
        "tabular_extraction",
        "ocr_extraction",
        "content_break_detect",
      ],
      pages,
      async (stage, page) => {
        pageCalls.push(`${stage}:p${page.pageNumber}`);
      },
    );

    // Every stage ran all 3 pages before moving to the next stage
    expect(pageCalls).toEqual([
      "layout_analysis:p1",
      "layout_analysis:p2",
      "layout_analysis:p3",
      "bbox_detection:p1",
      "bbox_detection:p2",
      "bbox_detection:p3",
      "tabular_extraction:p1",
      "tabular_extraction:p2",
      "tabular_extraction:p3",
      "ocr_extraction:p1",
      "ocr_extraction:p2",
      "ocr_extraction:p3",
      "content_break_detect:p1",
      "content_break_detect:p2",
      "content_break_detect:p3",
    ]);

    // Verify lifecycle transitions:
    // Stage 1 activate -> deactivate
    // Stage 2 activate -> deactivate
    // Stage 3 activate -> Stage 4 hot_swap -> Stage 5 hot_swap -> deactivate
    expect(hookEvents).toEqual([
      "activate:layout_analysis:kodex-layout-lora",
      "deactivate:layout_analysis:kodex-layout-lora",
      "activate:bbox_detection:kodex-vision-bbox-detector",
      "deactivate:bbox_detection:kodex-vision-bbox-detector",
      "activate:tabular_extraction:kodex-tabular-lora",
      "hot_swap_adapter:ocr_extraction:kodex-ocr-lora",
      "hot_swap_adapter:content_break_detect:kodex-breaks-lora",
      "deactivate:content_break_detect:kodex-breaks-lora",
    ]);

    expect(coordinator.getStatus().state).toBe("inactive");
    expect(coordinator.getStatus().estimatedVramMb).toBe(0);
  });

  it("maintains a keep-warm lease during interactive HITL retries and auto-deactivates on idle timeout", async () => {
    vi.useFakeTimers();
    try {
      const hookEvents: string[] = [];
      const coordinator = new StageModelLifecycleCoordinator({
        daemonEndpointUrl: null,
        backendHook: {
          onActivate: async (desc, _mode, action) => {
            hookEvents.push(`${action}:${desc.stage}`);
          },
          onDeactivate: async (desc, reason) => {
            hookEvents.push(`${reason}:${desc.stage}`);
          },
        },
      });

      // Reviewer clicks "Save + OCR" on Page 101
      await coordinator.withHitlStageLease(
        "ocr_extraction",
        async desc => {
          expect(desc.adapterId).toBe(STAGE_LIFECYCLE_MODELS.ocr_extraction.adapterId);
        },
        { keepWarmTtlMs: 1_000 },
      );

      expect(coordinator.getStatus().state).toBe("active");
      expect(coordinator.getStatus().activeStage).toBe("ocr_extraction");

      // Reviewer clicks "Save + OCR" on Page 102 400ms later -> reuses warm model without cold load
      await vi.advanceTimersByTimeAsync(400);
      await coordinator.withHitlStageLease(
        "ocr_extraction",
        async () => {},
        { keepWarmTtlMs: 1_000 },
      );

      expect(hookEvents).toEqual([
        "activate:ocr_extraction",
        "reuse_active:ocr_extraction",
      ]);

      // Reviewer finishes reviewing -> after 1000ms idle, lease expires and unloads VRAM
      await vi.advanceTimersByTimeAsync(1_100);
      expect(coordinator.getStatus().state).toBe("inactive");
      expect(hookEvents).toEqual([
        "activate:ocr_extraction",
        "reuse_active:ocr_extraction",
        "hitl_lease_expired:ocr_extraction",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
