import { describe, it, expect } from "vitest";
import {
  STAGE_PROFILES,
  FLEET_ENDPOINTS,
  FLEET_MODELS,
  getStageProfile,
  listFleetPresets,
  buildStageInscriptionPreset,
  type CanonicalProfileStage,
} from "./stageProfiles";

const REQUIRED_ACTIVE_STAGES: readonly CanonicalProfileStage[] = [
  "document_intelligence",
  "layout_analysis",
  "bbox_detection",
  "ocr_extraction",
  "tabular_extraction",
  "content_break_detect",
  "summarisation",
  "embedding_generation",
  "arkanum_search",
  "referee",
  "voice_of_arkanum",
];

describe("STAGE_PROFILES Registry (E5)", () => {
  it("defines every required active Kodex pipeline and console stage", () => {
    for (const stage of REQUIRED_ACTIVE_STAGES) {
      const profile = STAGE_PROFILES[stage];
      expect(profile, `Missing profile for stage ${stage}`).toBeDefined();
      expect(profile.stage).toBe(stage);
      expect(profile.displayName.length).toBeGreaterThan(2);
      expect(profile.description.length).toBeGreaterThan(10);
      expect(["vision", "text", "embedding"]).toContain(profile.modality);
      expect(profile.canonicalPrompt.length).toBeGreaterThan(20);
    }
  });

  it("enforces presence_penalty <= 1.05 and repetition_penalty <= 1.05 across all JSON, OCR, table, and code stages", () => {
    for (const profile of Object.values(STAGE_PROFILES)) {
      const { temperature, maxTokens, llmSettings } = profile.recommendedSampling;
      expect(temperature).toBeGreaterThanOrEqual(0);
      expect(temperature).toBeLessThanOrEqual(1);
      expect(maxTokens).toBeGreaterThanOrEqual(512);
      expect(llmSettings.top_p).toBeGreaterThan(0);
      expect(llmSettings.top_p).toBeLessThanOrEqual(1);
      expect(llmSettings.min_p).toBeGreaterThanOrEqual(0);
      expect(llmSettings.min_p).toBeLessThanOrEqual(0.5);
      expect(
        llmSettings.presence_penalty,
        `Stage ${profile.stage} has presence_penalty > 1.05`,
      ).toBeLessThanOrEqual(1.05);
      expect(
        llmSettings.repetition_penalty,
        `Stage ${profile.stage} has repetition_penalty > 1.05`,
      ).toBeLessThanOrEqual(1.05);
    }

    // Specifically verify OCR and tabular extraction keep exact 1.0 penalties so repeated keys & abbreviations aren't penalized
    expect(STAGE_PROFILES.ocr_extraction.recommendedSampling.llmSettings.presence_penalty).toBe(1.0);
    expect(STAGE_PROFILES.tabular_extraction.recommendedSampling.llmSettings.presence_penalty).toBe(1.0);
    expect(STAGE_PROFILES.content_break_detect.recommendedSampling.llmSettings.presence_penalty).toBe(1.0);
    expect(STAGE_PROFILES.arkanum_search.recommendedSampling.llmSettings.presence_penalty).toBe(1.0);
  });

  it("maps vision stages to Asus (.56:11434) and Susa (.92:11434) Gemma 4 31B endpoints", () => {
    const visionStages: CanonicalProfileStage[] = [
      "document_intelligence",
      "layout_analysis",
      "bbox_detection",
      "ocr_extraction",
      "tabular_extraction",
    ];
    for (const stage of visionStages) {
      const profile = STAGE_PROFILES[stage];
      expect(profile.modality).toBe("vision");
      expect([FLEET_ENDPOINTS.ASUS_VISION, FLEET_ENDPOINTS.SUSA_VISION]).toContain(
        profile.recommendedModels.localPrimary.endpointUrl,
      );
      expect(profile.recommendedModels.localPrimary.modelId).toBe(
        "google/gemma-4-31B-it-qat-w4a16-ct",
      );
    }
  });

  it("maps fast deterministic JSON stages to Susa (.103:8000 & .120:8000) qwen3.8-flash-next", () => {
    for (const stage of ["content_break_detect", "arkanum_search"] as const) {
      const profile = STAGE_PROFILES[stage];
      expect(profile.modality).toBe("text");
      expect(profile.recommendedModels.localPrimary.endpointUrl).toBe(
        "http://10.116.2.103:8000/v1",
      );
      expect(profile.recommendedModels.localPrimary.secondaryEndpointUrl).toBe(
        "http://10.116.2.120:8000/v1",
      );
      expect(profile.recommendedModels.localPrimary.modelId).toBe("qwen3.8-flash-next");
    }
  });

  it("maps Pipboy (.145:1234) to qwopus3.6-27b-v2-mtp for synthesis/referee and text-embedding-nomic-embed-text-v1.5 for embeddings", () => {
    for (const stage of ["summarisation", "referee", "voice_of_arkanum"] as const) {
      const profile = STAGE_PROFILES[stage];
      expect(profile.recommendedModels.localPrimary.endpointUrl).toBe(
        "http://10.116.2.145:1234/v1",
      );
      expect(profile.recommendedModels.localPrimary.modelId).toBe("qwopus3.6-27b-v2-mtp");
    }

    const embedProfile = STAGE_PROFILES.embedding_generation;
    expect(embedProfile.modality).toBe("embedding");
    expect(embedProfile.recommendedModels.localPrimary.endpointUrl).toBe(
      "http://10.116.2.145:1234/v1",
    );
    expect(embedProfile.recommendedModels.localPrimary.modelId).toBe(
      "text-embedding-nomic-embed-text-v1.5",
    );
    expect(embedProfile.recommendedSampling.llmSettings.dimensions).toBe(768);
  });

  it("maps googleCloudTeacher to google/gemini-4-argon, google/gemini-3.8-flash, and gemini-embedding-001", () => {
    expect(STAGE_PROFILES.bbox_detection.recommendedModels.googleCloudTeacher.modelId).toBe(
      FLEET_MODELS.GOOGLE_TEACHER_PRO,
    );
    expect(STAGE_PROFILES.tabular_extraction.recommendedModels.googleCloudTeacher.modelId).toBe(
      FLEET_MODELS.GOOGLE_TEACHER_PRO,
    );
    expect(STAGE_PROFILES.referee.recommendedModels.googleCloudTeacher.modelId).toBe(
      FLEET_MODELS.GOOGLE_TEACHER_PRO,
    );
    expect(STAGE_PROFILES.document_intelligence.recommendedModels.googleCloudTeacher.modelId).toBe(
      FLEET_MODELS.GOOGLE_TEACHER_FLASH,
    );
    expect(STAGE_PROFILES.summarisation.recommendedModels.googleCloudTeacher.modelId).toBe(
      FLEET_MODELS.GOOGLE_TEACHER_FLASH,
    );
    expect(STAGE_PROFILES.embedding_generation.recommendedModels.googleCloudTeacher.modelId).toBe(
      FLEET_MODELS.GOOGLE_EMBEDDING,
    );
  });

  it("maps canonical tunedLoRAAdapter names aligned with train_stage_lora.py", () => {
    expect(STAGE_PROFILES.layout_analysis.recommendedModels.tunedLoRAAdapter).toBe(
      "kodex-layout-lora",
    );
    expect(STAGE_PROFILES.bbox_detection.recommendedModels.tunedLoRAAdapter).toBe(
      "kodex-bbox-lora",
    );
    expect(STAGE_PROFILES.ocr_extraction.recommendedModels.tunedLoRAAdapter).toBe(
      "kodex-ocr-lora",
    );
    expect(STAGE_PROFILES.tabular_extraction.recommendedModels.tunedLoRAAdapter).toBe(
      "kodex-tabular-lora",
    );
    expect(STAGE_PROFILES.content_break_detect.recommendedModels.tunedLoRAAdapter).toBe(
      "kodex-breaks-lora",
    );
  });
});

describe("getStageProfile()", () => {
  it("resolves canonical stage names and runtime aliases like section_summary", () => {
    expect(getStageProfile("layout_analysis")?.stage).toBe("layout_analysis");
    expect(getStageProfile("section_summary")?.stage).toBe("summarisation");
    expect(getStageProfile("summarization")?.stage).toBe("summarisation");
    expect(getStageProfile("content_break_id")?.stage).toBe("content_break_detect");
    expect(getStageProfile("layout_classification")?.stage).toBe("layout_analysis");
    expect(getStageProfile("nonexistent_stage")).toBeUndefined();
  });
});

describe("listFleetPresets()", () => {
  it("returns ready-to-seed llm_providers definitions for all live LAN endpoints and Google/OpenRouter", () => {
    const presets = listFleetPresets();
    const endpointUrls = presets.map(p => p.endpointUrl);

    expect(endpointUrls).toContain("http://10.116.2.56:11434/v1");
    expect(endpointUrls).toContain("http://10.116.2.92:11434/v1");
    expect(endpointUrls).toContain("http://10.116.2.103:8000/v1");
    expect(endpointUrls).toContain("http://10.116.2.120:8000/v1");
    expect(endpointUrls).toContain("http://10.116.2.145:1234/v1");
    expect(endpointUrls).toContain("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(endpointUrls).toContain("https://openrouter.ai/api/v1");

    const modelIds = presets.map(p => p.modelId);
    expect(modelIds).toContain("google/gemma-4-31B-it-qat-w4a16-ct");
    expect(modelIds).toContain("qwen3.8-flash-next");
    expect(modelIds).toContain("qwopus3.6-27b-v2-mtp");
    expect(modelIds).toContain("text-embedding-nomic-embed-text-v1.5");
    expect(modelIds).toContain("google/gemini-4-argon");
    expect(modelIds).toContain("google/gemini-3.8-flash");
    expect(modelIds).toContain("gemini-embedding-001");
  });
});

describe("buildStageInscriptionPreset()", () => {
  it("builds local_fleet preset with LAN primary/secondary and null cloud fallback", () => {
    const preset = buildStageInscriptionPreset("bbox_detection", "local_fleet", {
      providerIdsByName: {
        "asus-gemma4-vision": 10,
        "susa-gemma4-vision": 11,
      },
    });

    expect(preset.canonicalStage).toBe("bbox_detection");
    expect(preset.mode).toBe("local_fleet");
    expect(preset.inscription.primaryProviderId).toBe(10);
    expect(preset.inscription.secondaryProviderId).toBe(11);
    expect(preset.inscription.fallbackProviderId).toBeNull();
    expect(preset.providerMode).toBe("load_balance");
    expect(preset.recommendedModels.primaryModelId).toBe(
      "google/gemma-4-31B-it-qat-w4a16-ct",
    );
    expect(preset.recommendedModels.fallbackModelId).toBeNull();
    expect(preset.llmSettings.presence_penalty).toBeLessThanOrEqual(1.05);
  });

  it("builds google_hybrid preset attaching Google Gemini teacher as fallback", () => {
    const preset = buildStageInscriptionPreset("tabular_extraction", "google_hybrid", {
      providerIdsByName: {
        "asus-gemma4-vision": 10,
        "susa-gemma4-vision": 11,
        "google-gemini-pro": 99,
      },
    });

    expect(preset.mode).toBe("google_hybrid");
    expect(preset.inscription.primaryProviderId).toBe(10);
    expect(preset.inscription.secondaryProviderId).toBe(11);
    expect(preset.inscription.fallbackProviderId).toBe(99);
    expect(preset.recommendedModels.fallbackModelId).toBe("google/gemini-4-argon");
    expect(preset.llmSettings.cloud_teacher_model).toBe("google/gemini-4-argon");
  });

  it("builds tuned_lora preset routing primary model to canonical Unsloth LoRA adapter name", () => {
    const bboxLora = buildStageInscriptionPreset("bbox_detection", "tuned_lora");
    expect(bboxLora.recommendedModels.primaryModelId).toBe("kodex-bbox-lora");
    expect(bboxLora.llmSettings.model).toBe("kodex-bbox-lora");
    expect(bboxLora.llmSettings.lora_adapter).toBe("kodex-bbox-lora");
    expect(bboxLora.llmSettings.vllm_max_lora_rank).toBe(64);
    expect(bboxLora.recommendedModels.secondaryModelId).toBe(
      "google/gemma-4-31B-it-qat-w4a16-ct",
    );
    expect(bboxLora.recommendedModels.fallbackModelId).toBe("google/gemini-4-argon");

    const breaksLora = buildStageInscriptionPreset("content_break_detect", "tuned_lora");
    expect(breaksLora.recommendedModels.primaryModelId).toBe("kodex-breaks-lora");
    expect(breaksLora.llmSettings.lora_adapter).toBe("kodex-breaks-lora");

    // section_summary alias resolves cleanly
    const summaryPreset = buildStageInscriptionPreset("section_summary", "google_hybrid");
    expect(summaryPreset.canonicalStage).toBe("summarisation");
    expect(summaryPreset.stage).toBe("section_summary");
    expect(summaryPreset.promptName).toBe("summarisation");
  });

  it("throws a descriptive error for unknown stage or invalid mode", () => {
    expect(() => buildStageInscriptionPreset("not_a_stage", "local_fleet")).toThrow(
      /Unknown pipeline stage/,
    );
    expect(() =>
      buildStageInscriptionPreset("layout_analysis", "invalid_mode" as any),
    ).toThrow(/Invalid stage preset mode/);
  });
});
