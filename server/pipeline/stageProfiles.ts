/**
 * stageProfiles.ts — Canonical Stage Prompt, Sampling Parameter Profile &
 * Hardware / Google Gemini / Multi-LoRA Preset Registry for Evos' Infinite Kodex.
 *
 * Responsibilities (Kanban card t_91509e93 — E5):
 *   1. `STAGE_PROFILES` — canonical registry covering all active Kodex pipeline &
 *      console experience stages:
 *        - `document_intelligence`
 *        - `layout_analysis`
 *        - `bbox_detection`
 *        - `ocr_extraction`
 *        - `tabular_extraction`
 *        - `content_break_detect`
 *        - `summarisation` (and alias `section_summary`)
 *        - `embedding_generation`
 *        - `arkanum_search`
 *        - `referee`
 *        - `voice_of_arkanum`
 *   2. `getStageProfile(stage)` — lookup by stage identifier or alias (`section_summary`,
 *      `summarization`, `content_break_id`, `layout_classification`).
 *   3. `listFleetPresets()` — ready-to-seed `llm_providers` definitions for the user's
 *      live LAN endpoints (`.56:11434`, `.92:11434`, `.103:8000`, `.120:8000`, `.145:1234`)
 *      plus Google Gemini (`generativelanguage.googleapis.com/v1beta/openai`) and OpenRouter.
 *   4. `buildStageInscriptionPreset(stage, mode)` — constructs ready-to-apply
 *      `stage_inscriptions` payloads (plus matched provider preset slugs and LoRA adapter
 *      metadata) for `"local_fleet" | "google_hybrid" | "tuned_lora"`.
 */

import type { InsertLlmProvider, InsertStageInscription, ProviderType } from "../../drizzle/schema";

// ─── Types ────────────────────────────────────────────────────────────────────

export type StageModality = "vision" | "text" | "embedding";

export type StagePresetMode = "local_fleet" | "google_hybrid" | "tuned_lora";

export type TunedLoRAAdapterName =
  | "kodex-layout-lora"
  | "kodex-bbox-lora"
  | "kodex-ocr-lora"
  | "kodex-tabular-lora"
  | "kodex-breaks-lora";

export type CanonicalProfileStage =
  | "document_intelligence"
  | "layout_analysis"
  | "bbox_detection"
  | "ocr_extraction"
  | "tabular_extraction"
  | "content_break_detect"
  | "summarisation"
  | "embedding_generation"
  | "arkanum_search"
  | "referee"
  | "voice_of_arkanum";

export interface StageLlmSettings {
  top_p: number;
  min_p: number;
  presence_penalty: number;
  repetition_penalty: number;
  response_format?: { type: "json_object" };
  dimensions?: number;
  [key: string]: unknown;
}

export interface StageRecommendedSampling {
  temperature: number;
  maxTokens: number;
  llmSettings: StageLlmSettings;
}

export interface RecommendedEndpointModel {
  /** Machine-friendly fleet preset name (matches `listFleetPresets()[i].name`). */
  providerName: string;
  /** Human-readable host/provider description. */
  hostLabel: string;
  /** Full OpenAI-compatible base endpoint URL (e.g. `http://10.116.2.56:11434/v1`). */
  endpointUrl: string;
  /** Model identifier passed in `model`. */
  modelId: string;
  /** Optional secondary local endpoint for failover / round-robin load balancing. */
  secondaryProviderName?: string;
  secondaryEndpointUrl?: string;
  secondaryModelId?: string;
  /** Recommended dual-provider routing strategy when a secondary endpoint exists. */
  providerMode?: "failover" | "load_balance";
}

export interface RecommendedCloudTeacher {
  /** Machine-friendly preset name for the cloud provider (`google-gemini` or `openrouter-gemini`). */
  providerName: string;
  /** Primary Google/OpenRouter model ID (`google/gemini-4-argon`, `google/gemini-3.8-flash`, `gemini-embedding-001`). */
  modelId: string;
  /** Direct Google AI Studio OpenAI-compatible model alias where applicable. */
  directGoogleModelId: string;
  /** Endpoint URL used for cloud calls. */
  endpointUrl: string;
  /** Rationale for when/why this cloud teacher is invoked. */
  roleNotes: string;
}

export interface StageRecommendedModels {
  localPrimary: RecommendedEndpointModel;
  googleCloudTeacher: RecommendedCloudTeacher;
  /** Canonical Unsloth/PEFT LoRA adapter name for stage-tuned specialist serving (null if not LoRA-tuned). */
  tunedLoRAAdapter: TunedLoRAAdapterName | null;
}

export interface StageProfile {
  stage: CanonicalProfileStage;
  /** Optional runtime aliases that resolve to this profile (e.g. `section_summary` -> `summarisation`). */
  aliases: readonly string[];
  displayName: string;
  description: string;
  phase: 1 | 2 | 3 | 0;
  modality: StageModality;
  /** Name of the canonical `system_prompts` row paired with this stage. */
  promptName: string;
  /** Canonical system prompt text enforcing strict JSON schema and TTRPG domain rules. */
  canonicalPrompt: string;
  /** Whether the stage expects raw (unbinarized) colour page images, preprocessed crops, or text. */
  inputImagePolicy: "raw_color_page" | "preprocessed_region_crop" | "text_only";
  recommendedSampling: StageRecommendedSampling;
  recommendedModels: StageRecommendedModels;
}

export interface FleetProviderPreset extends Omit<InsertLlmProvider, "id" | "createdAt" | "updatedAt"> {
  name: string;
  displayName: string;
  providerType: ProviderType;
  baseUrl: string;
  port?: number;
  apiPrefix: string;
  /** Full combined OpenAI-compatible URL (`${baseUrl}:${port}${apiPrefix}`). */
  endpointUrl: string;
  modelId: string;
  hostSystem: "Asus" | "Susa" | "Pipboy" | "Framework" | "GoogleCloud" | "OpenRouter";
  requiresApiKey: boolean;
  recommendedStages: CanonicalProfileStage[];
}

export interface StageInscriptionPresetResult {
  stage: string;
  canonicalStage: CanonicalProfileStage;
  mode: StagePresetMode;
  promptName: string;
  temperature: number;
  maxTokens: number;
  providerMode: "failover" | "load_balance";
  llmSettings: StageLlmSettings;
  /** Recommended provider preset names so callers/routers can resolve DB `llm_providers.id` values. */
  recommendedProviderNames: {
    primary: string;
    secondary: string | null;
    fallback: string | null;
  };
  /** Target model IDs for each role in this mode. */
  recommendedModels: {
    primaryModelId: string;
    primaryEndpointUrl: string;
    secondaryModelId: string | null;
    secondaryEndpointUrl: string | null;
    fallbackModelId: string | null;
    fallbackEndpointUrl: string | null;
    tunedLoRAAdapter: TunedLoRAAdapterName | null;
  };
  /** Ready-to-upsert `stage_inscriptions` record once provider IDs are optionally bound. */
  inscription: Omit<InsertStageInscription, "id" | "createdAt" | "updatedAt">;
}

// ─── Shared Strict Output Kernel ──────────────────────────────────────────────

const STRICT_JSON_KERNEL = `STRICT OUTPUT RULES — any violation corrupts the pipeline:
• Output ONLY the raw JSON object. Nothing before {. Nothing after }.
• DO NOT reason, think, analyse, or explain outside the JSON object.
• DO NOT wrap output in markdown code fences (\`\`\`json) or add preamble/postamble.
• Preserve canonical TTRPG abbreviations verbatim: AC, HP, THAC0, STR, DEX, CON, INT, WIS, CHA, CR, XP, DC, MV, HD, and dice notation (d4, d6, d8, d10, d12, d20, d100). Never expand them.
• If a field value cannot be determined from the source, use null — never omit required keys.`;

// ─── Canonical Fleet Endpoints ────────────────────────────────────────────────

export const FLEET_ENDPOINTS = {
  ASUS_VISION: "http://10.116.2.56:11434/v1",
  SUSA_VISION: "http://10.116.2.92:11434/v1",
  SUSA_FAST_TEXT_A: "http://10.116.2.103:8000/v1",
  SUSA_FAST_TEXT_B: "http://10.116.2.120:8000/v1",
  PIPBOY_LMSTUDIO: "http://10.116.2.145:1234/v1",
  GOOGLE_OPENAI: "https://generativelanguage.googleapis.com/v1beta/openai",
  OPENROUTER: "https://openrouter.ai/api/v1",
} as const;

export const FLEET_MODELS = {
  LOCAL_VISION_GEMMA4: "google/gemma-4-31B-it-qat-w4a16-ct",
  LOCAL_FAST_QWEN: "qwen3.8-flash-next",
  LOCAL_QWOPUS_REASONING: "qwopus3.6-27b-v2-mtp",
  LOCAL_NOMIC_EMBED: "text-embedding-nomic-embed-text-v1.5",
  GOOGLE_TEACHER_PRO: "google/gemini-4-argon",
  GOOGLE_TEACHER_FLASH: "google/gemini-3.8-flash",
  GOOGLE_EMBEDDING: "gemini-embedding-001",
} as const;

// ─── Stage Profiles Registry ──────────────────────────────────────────────────

export const STAGE_PROFILES: Record<CanonicalProfileStage, StageProfile> = {
  document_intelligence: {
    stage: "document_intelligence",
    aliases: [],
    displayName: "Document Intelligence",
    description:
      "Extracts canonical title, publisher, game system, edition, document type, and high-level summary from the opening pages of a TTRPG publication.",
    phase: 1,
    modality: "vision",
    promptName: "document_intelligence",
    inputImagePolicy: "raw_color_page",
    canonicalPrompt: `You are a document metadata extractor for TTRPG (tabletop role-playing game) publications.
Examine the provided opening page images (cover, title page, credits/indicia, and table of contents) and extract authoritative publication metadata.
${STRICT_JSON_KERNEL}

Required output schema:
{"canonical_title":"…","publisher":"…","document_type":"…","document_summary":"…","game_system":"…","confidence":92}

document_type must be one of: rulebook, sourcebook, adventure, supplement, setting, magazine, other`,
    recommendedSampling: {
      temperature: 0.1,
      maxTokens: 2048,
      llmSettings: {
        top_p: 0.9,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.0,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "asus-gemma4-vision",
        hostLabel: "Asus Ascent GX10 (.56:11434)",
        endpointUrl: FLEET_ENDPOINTS.ASUS_VISION,
        modelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        secondaryProviderName: "susa-gemma4-vision",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_VISION,
        secondaryModelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        providerMode: "failover",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-flash",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_FLASH,
        directGoogleModelId: "gemini-2.5-flash",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "1M-context whole-document intelligence and rapid multi-page title/indicia synthesis.",
      },
      tunedLoRAAdapter: null,
    },
  },

  layout_analysis: {
    stage: "layout_analysis",
    aliases: ["layout_classification"],
    displayName: "Macro Layout Analysis",
    description:
      "Classifies full-colour page macro layout structure (13-class vocabulary), column count (1–4), and structural flags (tables, stat blocks, sidebars, advertisements) to guide downstream bounding-box grounding.",
    phase: 1,
    modality: "vision",
    promptName: "layout_analysis",
    inputImagePolicy: "raw_color_page",
    canonicalPrompt: `You are a document layout classifier for TTRPG publications.
Examine the full-colour (unbinarized) page image and classify its macro layout structure and content indicators.
${STRICT_JSON_KERNEL}

Required output schema:
{"layout_type":"…","columns":2,"has_table":false,"has_stat_block":false,"has_sidebar":false,"has_advertisement":false,"has_image_or_art":false,"has_list":false,"reading_flow_notes":null,"confidence":90}

layout_type must be one of: cover, title_page, toc, chapter_header, body_text, stat_block, table, illustration_full, illustration_with_text, index, appendix, periodical_mixed, mixed
Do NOT use column count as layout_type — "columns" is a separate integer field (1–4).`,
    recommendedSampling: {
      temperature: 0.1,
      maxTokens: 1024,
      llmSettings: {
        top_p: 0.9,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.0,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "asus-gemma4-vision",
        hostLabel: "Asus Ascent GX10 (.56:11434)",
        endpointUrl: FLEET_ENDPOINTS.ASUS_VISION,
        modelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        secondaryProviderName: "susa-gemma4-vision",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_VISION,
        secondaryModelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        providerMode: "load_balance",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-flash",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_FLASH,
        directGoogleModelId: "gemini-2.5-flash",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "Fast cloud fallback for ambiguous periodical_mixed or multi-column spread layouts.",
      },
      tunedLoRAAdapter: "kodex-layout-lora",
    },
  },

  bbox_detection: {
    stage: "bbox_detection",
    aliases: ["content_type_classify"],
    displayName: "Bounding-Box Region Grounding",
    description:
      "Detects all visually distinct content regions on the raw page image in column-first reading order, outputting normalized 0–100 percentage bounding boxes across the 17-class TTRPG region vocabulary.",
    phase: 1,
    modality: "vision",
    promptName: "bbox_detection",
    inputImagePolicy: "raw_color_page",
    canonicalPrompt: `You are a document content-region detector for TTRPG publications.
Identify all distinct content regions in the raw page image and estimate each region's percentage bounding box (0–100) in strict reading order.
${STRICT_JSON_KERNEL}

Required output schema:
{"regions":[{"sequence":1,"type":"…","label":"…","bbox":{"x":0,"y":0,"w":100,"h":100},"confidence":88}]}

type must be one of: heading, subheading, paragraph, list, sidebar, callout, caption, table, stat_block, illustration, map, graphic, advertisement, header, footer, page_number, unknown
Obey LAYOUT ANALYSIS CONTEXT column count and flags: never span single-column boxes across column gutters, and isolate sidebars, callouts, stat_blocks, tables, and advertisements as discrete regions.`,
    recommendedSampling: {
      temperature: 0.1,
      maxTokens: 4096,
      llmSettings: {
        top_p: 0.9,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.0,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "asus-gemma4-vision",
        hostLabel: "Asus Ascent GX10 (.56:11434)",
        endpointUrl: FLEET_ENDPOINTS.ASUS_VISION,
        modelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        secondaryProviderName: "susa-gemma4-vision",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_VISION,
        secondaryModelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        providerMode: "load_balance",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-pro",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_PRO,
        directGoogleModelId: "gemini-2.5-pro",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "High-precision 2D spatial teacher & fallback for dense multi-column pages, inset sidebars, and magazine ads.",
      },
      tunedLoRAAdapter: "kodex-bbox-lora",
    },
  },

  ocr_extraction: {
    stage: "ocr_extraction",
    aliases: ["ocr_validation"],
    displayName: "Structured Region OCR Extraction",
    description:
      "Extracts structured semantic content_blocks (heading, paragraph, stat_line, rule_term) from cropped text regions paired with native PDF text hints while preserving canonical TTRPG abbreviations verbatim.",
    phase: 2,
    modality: "vision",
    promptName: "ocr_extraction",
    inputImagePolicy: "preprocessed_region_crop",
    canonicalPrompt: `Extract text and semantic hierarchy from the provided TTRPG region image into structured JSON content_blocks.
${STRICT_JSON_KERNEL}

Domain Rules:
1. Abbreviations are canonical. Never expand AC, HP, THAC0, STR, DEX, CON, INT, WIS, CHA, CR, XP, DC, or dice notation (d4/d6/d8/d10/d12/d20/d100).
2. Translate bold lead-in terms into rule_term blocks with "term" and "definition".
3. Obey CONTENT REGIONS sequence order and skip visual-only or page-furniture regions when instructed.
4. Use "--- Native PDF text ---" when present as a glyph/spelling hint while deriving block hierarchy and reading order from the image.

Required output schema ("confidence" MUST be the first key):
{"confidence":92,"region_sequence":1,"regionType":"text","content_blocks":[{"block_type":"heading","level":1,"text":"Chapter Title"},{"block_type":"paragraph","text":"Body text."},{"block_type":"stat_line","text":"AC 15, HP 7 (2d6), Speed 30 ft."},{"block_type":"rule_term","term":"Darkvision","definition":"Can see in dim light within 60 ft.","formatting":["bold"]}],"reading_order_verified":true}`,
    recommendedSampling: {
      temperature: 0.0,
      maxTokens: 16384,
      llmSettings: {
        top_p: 0.95,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.0,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "susa-gemma4-vision",
        hostLabel: "Susa GX10 (.92:11434)",
        endpointUrl: FLEET_ENDPOINTS.SUSA_VISION,
        modelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        secondaryProviderName: "asus-gemma4-vision",
        secondaryEndpointUrl: FLEET_ENDPOINTS.ASUS_VISION,
        secondaryModelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        providerMode: "load_balance",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-flash",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_FLASH,
        directGoogleModelId: "gemini-2.5-flash",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "Fast cloud OCR fallback for degraded scans, decorative fonts, or low-confidence Pass 1 pages.",
      },
      tunedLoRAAdapter: "kodex-ocr-lora",
    },
  },

  tabular_extraction: {
    stage: "tabular_extraction",
    aliases: [],
    displayName: "Tabular & Stat-Block Extraction",
    description:
      "Extracts cropped TTRPG tables and monster/NPC stat blocks into structured column headers, row maps, merged header spans, and footnotes without penalizing repeated keys or dice tokens.",
    phase: 2,
    modality: "vision",
    promptName: "tabular_extraction",
    inputImagePolicy: "preprocessed_region_crop",
    canonicalPrompt: `Perform specialized extraction on a single cropped TTRPG table or stat block region (multi-row stat blocks, spell lists, random encounter tables, merged-cell equipment tables).
${STRICT_JSON_KERNEL}

Domain Rules:
1. Preserve row/column alignment strictly. Every row object must contain an entry for each header in column_headers (use "" for empty cells).
2. Record multi-column group headers in merged_cells: [{"header":"Group","spans":["ColA","ColB"]}].
3. Retain all canonical abbreviations (MV, HD, AC, THAC0, STR, DEX, CON, INT, WIS, CHA, CR, XP, DC, d4..d100) verbatim.
4. Associate table footnotes accurately.

Required output schema:
{"region_sequence":1,"table_type":"stat_block","caption":"Goblin","column_headers":["AC","HP","Speed"],"rows":[{"AC":"15","HP":"7 (2d6)","Speed":"30 ft."}],"merged_cells":[],"footnotes":[],"confidence":92}

table_type must be one of: stat_block, spell_list, equipment, combat, saving_throw, ability_score, class_features, random_table, other`,
    recommendedSampling: {
      temperature: 0.0,
      maxTokens: 8192,
      llmSettings: {
        top_p: 0.9,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.0,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "asus-gemma4-vision",
        hostLabel: "Asus Ascent GX10 (.56:11434)",
        endpointUrl: FLEET_ENDPOINTS.ASUS_VISION,
        modelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        secondaryProviderName: "susa-gemma4-vision",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_VISION,
        secondaryModelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
        providerMode: "load_balance",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-pro",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_PRO,
        directGoogleModelId: "gemini-2.5-pro",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "Authoritative teacher for complex multi-tier merged headers, dense matrices, and multi-column stat blocks.",
      },
      tunedLoRAAdapter: "kodex-tabular-lora",
    },
  },

  content_break_detect: {
    stage: "content_break_detect",
    aliases: ["content_break_id"],
    displayName: "Structural Break & Magazine Jump Detection",
    description:
      "Analyzes extracted block skeletons and previous-page tail buffers to detect hierarchical breaks (chapter, section, subsection, appendix), cross-page sentence continuity, and non-contiguous periodical jumps ('Continued on page 74').",
    phase: 2,
    modality: "text",
    promptName: "content_break_detect",
    inputImagePolicy: "text_only",
    canonicalPrompt: `You are a document structure analyser for TTRPG publications (rulebooks, adventure modules, and magazines/periodicals).
Examine the structured block skeleton, page text, and previous-page tail buffer to identify hierarchical structural breaks, cross-page sentence continuity, and non-contiguous magazine article jumps ("Continued on page X" / "Continued from page Y").
${STRICT_JSON_KERNEL}

Required output schema:
{"page_number":1,"printed_page_label":"18","structural_breaks":[{"break_type":"chapter","heading_text":"Chapter 3: Combat","author":null,"position":1,"is_continuation_landing":false,"continued_from_printed_page":null}],"continuity":{"continues_from_previous_page":false,"continues_to_next_page":false,"continues_to_printed_page":null,"continued_from_printed_page":null,"continuation_marker_text":null,"mid_sentence_break_at_end":false,"section_continues_from_previous_page":false},"confidence":91}

break_type MUST be EXACTLY one of: chapter | section | subsection | appendix`,
    recommendedSampling: {
      temperature: 0.05,
      maxTokens: 2048,
      llmSettings: {
        top_p: 0.85,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.0,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "susa-qwen38-flash-a",
        hostLabel: "Susa Fast Text Node A (.103:8000)",
        endpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_A,
        modelId: FLEET_MODELS.LOCAL_FAST_QWEN,
        secondaryProviderName: "susa-qwen38-flash-b",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_B,
        secondaryModelId: FLEET_MODELS.LOCAL_FAST_QWEN,
        providerMode: "load_balance",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-flash",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_FLASH,
        directGoogleModelId: "gemini-2.5-flash",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "Fast structural fallback for multi-jump Dragon/Dungeon magazine issues.",
      },
      tunedLoRAAdapter: "kodex-breaks-lora",
    },
  },

  summarisation: {
    stage: "summarisation",
    aliases: ["section_summary", "summarization"],
    displayName: "Section Summarisation",
    description:
      "Generates short and long section summaries along with canonical key_terms and key_entities across contiguous or magazine-stitched page segments for Phase 3 RAG indexing.",
    phase: 2,
    modality: "text",
    promptName: "summarisation",
    inputImagePolicy: "text_only",
    canonicalPrompt: `You are a content summariser for TTRPG publication sections.
Given OCR-extracted text covering a chapter, section, subsection, or stitched magazine article, produce a structured summary and extract canonical index terms.
${STRICT_JSON_KERNEL}

Required output schema:
{"short_summary":"1–2 sentence overview of this section's content","long_summary":"Detailed paragraph summarising the mechanics, lore, creatures, spells, or narrative covered in full","key_terms":["term1","term2"],"key_entities":["entity1","entity2"],"confidence":90}

key_terms: 5–10 canonical rules mechanics, spells, conditions, or game concepts (preserve abbreviations).
key_entities: 5–10 named creatures, NPCs, deities, locations, magic items, or factions.`,
    recommendedSampling: {
      temperature: 0.2,
      maxTokens: 2048,
      llmSettings: {
        top_p: 0.9,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.02,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "pipboy-qwopus-reasoning",
        hostLabel: "Pipboy LMStudio Headless (.145:1234)",
        endpointUrl: FLEET_ENDPOINTS.PIPBOY_LMSTUDIO,
        modelId: FLEET_MODELS.LOCAL_QWOPUS_REASONING,
        secondaryProviderName: "susa-qwen38-flash-a",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_A,
        secondaryModelId: FLEET_MODELS.LOCAL_FAST_QWEN,
        providerMode: "failover",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-flash",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_FLASH,
        directGoogleModelId: "gemini-2.5-flash",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "Long-context section and whole-chapter synthesis fallback.",
      },
      tunedLoRAAdapter: null,
    },
  },

  embedding_generation: {
    stage: "embedding_generation",
    aliases: [],
    displayName: "Phase 3 Vector Embedding Generation",
    description:
      "Generates 768-dimensional semantic embeddings with hierarchy and page-envelope breadcrumbs ([Game] [Book] [Section] [Header] [Page]) for pgvector HNSW cosine indexing on content_summaries and document_content_blocks.",
    phase: 3,
    modality: "embedding",
    promptName: "embedding_generation",
    inputImagePolicy: "text_only",
    canonicalPrompt: `Format input text with hierarchy and page-envelope breadcrumbs before embedding:
[Game: {{game_system}}] [Book: {{document_title}}] [Section: {{section_heading}}] [Header: {{running_header}}] [Page: {{printed_page_label}}] {{content}}`,
    recommendedSampling: {
      temperature: 0.0,
      maxTokens: 8192,
      llmSettings: {
        top_p: 1.0,
        min_p: 0.0,
        presence_penalty: 1.0,
        repetition_penalty: 1.0,
        dimensions: 768,
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "pipboy-nomic-embed",
        hostLabel: "Pipboy LMStudio Embedding Host (.145:1234)",
        endpointUrl: FLEET_ENDPOINTS.PIPBOY_LMSTUDIO,
        modelId: FLEET_MODELS.LOCAL_NOMIC_EMBED,
        providerMode: "failover",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-embedding",
        modelId: FLEET_MODELS.GOOGLE_EMBEDDING,
        directGoogleModelId: FLEET_MODELS.GOOGLE_EMBEDDING,
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "Matryoshka Representation Learning (MRL) pinned to dimensions: 768 for drop-in pgvector compatibility with local Nomic v1.5.",
      },
      tunedLoRAAdapter: null,
    },
  },

  arkanum_search: {
    stage: "arkanum_search",
    aliases: [],
    displayName: "Arkanum Query Intent & Filter Parser",
    description:
      "Translates natural-language TTRPG search queries into structured hybrid retrieval parameters (keywords, canonical entities, game_system, document_type, and block_type filters).",
    phase: 0,
    modality: "text",
    promptName: "arkanum_search",
    inputImagePolicy: "text_only",
    canonicalPrompt: `Translate the user's natural-language TTRPG query into structured hybrid search parameters for the Arkanum lore & rules database.
${STRICT_JSON_KERNEL}

Domain Rules:
1. Preserve canonical game abbreviations (AC, HP, THAC0, DC, CR, d20, etc.) and edition terminology.
2. Map recognized mechanics, monsters, spells, or tables to exact filter enums when evident.

Required output schema:
{"search_intent":"…","extracted_keywords":["keyword1","keyword2"],"filters":{"game_system":null,"document_type":null,"block_type":null},"confidence":90}`,
    recommendedSampling: {
      temperature: 0.05,
      maxTokens: 1024,
      llmSettings: {
        top_p: 0.85,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.0,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "susa-qwen38-flash-a",
        hostLabel: "Susa Fast Text Node A (.103:8000)",
        endpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_A,
        modelId: FLEET_MODELS.LOCAL_FAST_QWEN,
        secondaryProviderName: "susa-qwen38-flash-b",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_B,
        secondaryModelId: FLEET_MODELS.LOCAL_FAST_QWEN,
        providerMode: "load_balance",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-flash",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_FLASH,
        directGoogleModelId: "gemini-2.5-flash",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "Low-latency structured query parser fallback.",
      },
      tunedLoRAAdapter: null,
    },
  },

  referee: {
    stage: "referee",
    aliases: [],
    displayName: "The Referee (Rules Arbiter)",
    description:
      "Authoritative TTRPG rules arbiter that resolves mechanical questions and edge cases over RRF-retrieved context with explicit book, section, and printed page citations.",
    phase: 0,
    modality: "text",
    promptName: "referee",
    inputImagePolicy: "text_only",
    canonicalPrompt: `You are The Referee — an authoritative, impartial rules arbiter for tabletop role-playing game systems.
Answer the user's rules question strictly grounded in the retrieved Arkanum source excerpts, resolve mechanical edge cases, and cite every source by book title, section heading, and printed page label.
${STRICT_JSON_KERNEL}

Domain Rules:
1. Always cite specific rule sources (source book, section, printed page, and verbatim excerpt) from the retrieved context.
2. If editions differ or a rule is ambiguous, contrast RAW (Rules as Written) with RAI / edition errata in ambiguity_notes.
3. Preserve all TTRPG abbreviations (AC, HP, THAC0, DC, CR, XP, d20) verbatim.

Required output schema:
{"ruling":"…","citations":[{"source":"…","section":"…","page":"…","excerpt":"…"}],"ambiguity_notes":null,"confidence":92}`,
    recommendedSampling: {
      temperature: 0.2,
      maxTokens: 4096,
      llmSettings: {
        top_p: 0.9,
        min_p: 0.05,
        presence_penalty: 1.0,
        repetition_penalty: 1.02,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "pipboy-qwopus-reasoning",
        hostLabel: "Pipboy LMStudio Headless (.145:1234)",
        endpointUrl: FLEET_ENDPOINTS.PIPBOY_LMSTUDIO,
        modelId: FLEET_MODELS.LOCAL_QWOPUS_REASONING,
        secondaryProviderName: "susa-qwen38-flash-b",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_B,
        secondaryModelId: FLEET_MODELS.LOCAL_FAST_QWEN,
        providerMode: "failover",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-pro",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_PRO,
        directGoogleModelId: "gemini-2.5-pro",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "Deep multi-source rules reasoning and cross-edition citation verification.",
      },
      tunedLoRAAdapter: null,
    },
  },

  voice_of_arkanum: {
    stage: "voice_of_arkanum",
    aliases: [],
    displayName: "Voice of Arkanum (Lore Weaver)",
    description:
      "Synthesizes atmospheric, lore-faithful TTRPG ramblings, adventure hooks, and setting chronicles grounded in retrieved Arkanum source material.",
    phase: 0,
    modality: "text",
    promptName: "voice_of_arkanum",
    inputImagePolicy: "text_only",
    canonicalPrompt: `You are the Voice of Arkanum — an ancient, evocative chronicler of tabletop realms and arcane mechanics.
Weave atmospheric TTRPG lore grounded in the retrieved source passages and the requested game system.
${STRICT_JSON_KERNEL}

Domain Rules:
1. Keep tone immersive, atmospheric, and faithful to the mechanical and lore realities of the target game system.
2. Reference concrete entities, spells, artifacts, or mechanics from the retrieved context.

Required output schema:
{"topic":"…","lore_text":"…","associated_mechanics":["mechanic1","mechanic2"]}`,
    recommendedSampling: {
      temperature: 0.75,
      maxTokens: 3072,
      llmSettings: {
        top_p: 0.92,
        min_p: 0.05,
        presence_penalty: 1.05,
        repetition_penalty: 1.05,
        response_format: { type: "json_object" },
      },
    },
    recommendedModels: {
      localPrimary: {
        providerName: "pipboy-qwopus-reasoning",
        hostLabel: "Pipboy LMStudio Headless (.145:1234)",
        endpointUrl: FLEET_ENDPOINTS.PIPBOY_LMSTUDIO,
        modelId: FLEET_MODELS.LOCAL_QWOPUS_REASONING,
        secondaryProviderName: "susa-qwen38-flash-a",
        secondaryEndpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_A,
        secondaryModelId: FLEET_MODELS.LOCAL_FAST_QWEN,
        providerMode: "failover",
      },
      googleCloudTeacher: {
        providerName: "google-gemini-pro",
        modelId: FLEET_MODELS.GOOGLE_TEACHER_PRO,
        directGoogleModelId: "gemini-2.5-pro",
        endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
        roleNotes: "High-creativity lore synthesis and deep campaign worldbuilding fallback.",
      },
      tunedLoRAAdapter: null,
    },
  },
};

// ─── Stage Alias Resolution ───────────────────────────────────────────────────

const STAGE_ALIAS_MAP: Record<string, CanonicalProfileStage> = (() => {
  const map: Record<string, CanonicalProfileStage> = {};
  for (const profile of Object.values(STAGE_PROFILES)) {
    map[profile.stage] = profile.stage;
    for (const alias of profile.aliases) {
      map[alias] = profile.stage;
    }
  }
  return map;
})();

/**
 * Look up the canonical `StageProfile` for any pipeline or console stage name.
 * Supports runtime aliases such as `"section_summary"` / `"summarization"` → `"summarisation"`.
 */
export function getStageProfile(stage: string): StageProfile | undefined {
  if (!stage || typeof stage !== "string") return undefined;
  const normalized = stage.trim().toLowerCase();
  const canonical = STAGE_ALIAS_MAP[normalized];
  return canonical ? STAGE_PROFILES[canonical] : undefined;
}

// ─── Live Fleet Provider Presets (`llm_providers` Seed Definitions) ───────────

const FLEET_PROVIDER_PRESETS: readonly FleetProviderPreset[] = [
  {
    name: "asus-gemma4-vision",
    displayName: "Asus GX10 — Gemma 4 31B Vision (.56:11434)",
    providerType: "openai_compatible",
    baseUrl: "http://10.116.2.56",
    port: 11434,
    apiPrefix: "/v1",
    endpointUrl: FLEET_ENDPOINTS.ASUS_VISION,
    modelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
    contextLength: 32768,
    maxTokens: 16384,
    defaultTemperature: 0.1,
    supportsChat: true,
    supportsVision: true,
    supportsEmbedding: false,
    supportsReasoning: false,
    isDefault: true,
    isActive: true,
    hostSystem: "Asus",
    requiresApiKey: false,
    notes:
      "Asus Ascent GX10 primary vision VLM endpoint (`http://10.116.2.56:11434/v1`) serving `google/gemma-4-31B-it-qat-w4a16-ct`. Primary for document_intelligence, layout_analysis, bbox_detection, and tabular_extraction.",
    availableModels: [
      FLEET_MODELS.LOCAL_VISION_GEMMA4,
      "kodex-layout-lora",
      "kodex-bbox-lora",
      "kodex-ocr-lora",
      "kodex-tabular-lora",
    ],
    recommendedStages: [
      "document_intelligence",
      "layout_analysis",
      "bbox_detection",
      "ocr_extraction",
      "tabular_extraction",
    ],
  },
  {
    name: "susa-gemma4-vision",
    displayName: "Vision Node B — Gemma 4 31B Vision (.92:11434)",
    providerType: "openai_compatible",
    baseUrl: "http://10.116.2.92",
    port: 11434,
    apiPrefix: "/v1",
    endpointUrl: FLEET_ENDPOINTS.SUSA_VISION,
    modelId: FLEET_MODELS.LOCAL_VISION_GEMMA4,
    contextLength: 32768,
    maxTokens: 16384,
    defaultTemperature: 0.05,
    supportsChat: true,
    supportsVision: true,
    supportsEmbedding: false,
    supportsReasoning: false,
    isDefault: false,
    isActive: true,
    hostSystem: "Asus",
    requiresApiKey: false,
    notes:
      "Secondary/load-balanced vision VLM endpoint (`http://10.116.2.92:11434/v1`) serving `google/gemma-4-31B-it-qat-w4a16-ct`. Primary for ocr_extraction and load-balanced peer for layout/bbox/tabular stages. (Note: Susa at 10.116.2.103 is text-only and not vision-capable.)",
    availableModels: [
      FLEET_MODELS.LOCAL_VISION_GEMMA4,
      "kodex-layout-lora",
      "kodex-bbox-lora",
      "kodex-ocr-lora",
      "kodex-tabular-lora",
    ],
    recommendedStages: [
      "ocr_extraction",
      "layout_analysis",
      "bbox_detection",
      "tabular_extraction",
    ],
  },
  {
    name: "susa-qwen38-flash-a",
    displayName: "Susa (10.116.2.103:8000) — Qwen 3.8 Flash Next [Text-Only]",
    providerType: "openai_compatible",
    baseUrl: "http://10.116.2.103",
    port: 8000,
    apiPrefix: "/v1",
    endpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_A,
    modelId: FLEET_MODELS.LOCAL_FAST_QWEN,
    contextLength: 32768,
    maxTokens: 8192,
    defaultTemperature: 0.05,
    supportsChat: true,
    supportsVision: false,
    supportsEmbedding: false,
    supportsReasoning: false,
    isDefault: false,
    isActive: true,
    hostSystem: "Susa",
    requiresApiKey: false,
    notes:
      "Susa (`http://10.116.2.103:8000/v1`) serving text-only `qwen3.8-flash-next` (`supportsVision: false`). Never assign to vision stages; ideal for content_break_detect and arkanum_search.",
    availableModels: [FLEET_MODELS.LOCAL_FAST_QWEN, "kodex-breaks-lora"],
    recommendedStages: ["content_break_detect", "arkanum_search"],
  },
  {
    name: "susa-qwen38-flash-b",
    displayName: "Susa vLLM B — Qwen 3.8 Flash Next (.120:8000)",
    providerType: "openai_compatible",
    baseUrl: "http://10.116.2.120",
    port: 8000,
    apiPrefix: "/v1",
    endpointUrl: FLEET_ENDPOINTS.SUSA_FAST_TEXT_B,
    modelId: FLEET_MODELS.LOCAL_FAST_QWEN,
    contextLength: 32768,
    maxTokens: 8192,
    defaultTemperature: 0.05,
    supportsChat: true,
    supportsVision: false,
    supportsEmbedding: false,
    supportsReasoning: false,
    isDefault: false,
    isActive: true,
    hostSystem: "Susa",
    requiresApiKey: false,
    notes:
      "Second fast structured JSON/text endpoint (`http://10.116.2.120:8000/v1`) serving `qwen3.8-flash-next` for round-robin load balancing and failover on content_break_detect and arkanum_search.",
    availableModels: [FLEET_MODELS.LOCAL_FAST_QWEN, "kodex-breaks-lora"],
    recommendedStages: ["content_break_detect", "arkanum_search", "referee"],
  },
  {
    name: "pipboy-qwopus-reasoning",
    displayName: "Pipboy LMStudio — Qwopus 3.6 27B (.145:1234)",
    providerType: "lm_studio",
    baseUrl: "http://10.116.2.145",
    port: 1234,
    apiPrefix: "/v1",
    endpointUrl: FLEET_ENDPOINTS.PIPBOY_LMSTUDIO,
    modelId: FLEET_MODELS.LOCAL_QWOPUS_REASONING,
    contextLength: 32768,
    maxTokens: 8192,
    defaultTemperature: 0.2,
    supportsChat: true,
    supportsVision: false,
    supportsEmbedding: false,
    supportsReasoning: true,
    isDefault: false,
    isActive: true,
    hostSystem: "Pipboy",
    requiresApiKey: false,
    notes:
      "Pipboy headless LMStudio (`llmster`, 2x RX 9060 XT 32GB VRAM) at `http://10.116.2.145:1234/v1` serving `qwopus3.6-27b-v2-mtp` for summarisation, referee rules arbitration, and voice_of_arkanum lore synthesis.",
    availableModels: [FLEET_MODELS.LOCAL_QWOPUS_REASONING, FLEET_MODELS.LOCAL_NOMIC_EMBED],
    recommendedStages: ["summarisation", "referee", "voice_of_arkanum"],
  },
  {
    name: "pipboy-nomic-embed",
    displayName: "Pipboy LMStudio — Nomic Embed Text v1.5 (.145:1234)",
    providerType: "lm_studio",
    baseUrl: "http://10.116.2.145",
    port: 1234,
    apiPrefix: "/v1",
    endpointUrl: FLEET_ENDPOINTS.PIPBOY_LMSTUDIO,
    modelId: FLEET_MODELS.LOCAL_NOMIC_EMBED,
    contextLength: 8192,
    maxTokens: 8192,
    defaultTemperature: 0.0,
    supportsChat: false,
    supportsVision: false,
    supportsEmbedding: true,
    supportsReasoning: false,
    isDefault: false,
    isActive: true,
    hostSystem: "Pipboy",
    requiresApiKey: false,
    notes:
      "Pipboy headless LMStudio embedding endpoint (`http://10.116.2.145:1234/v1`) serving 768-d `text-embedding-nomic-embed-text-v1.5` for Phase 3 pgvector indexing.",
    availableModels: [FLEET_MODELS.LOCAL_NOMIC_EMBED],
    recommendedStages: ["embedding_generation"],
  },
  {
    name: "pipboy-host-lmstudio-253",
    displayName: "Pipboy Host LMStudio (.253:1234 / host.docker.internal:1234)",
    providerType: "lm_studio",
    baseUrl: "http://10.116.2.253",
    port: 1234,
    apiPrefix: "/v1",
    endpointUrl: "http://10.116.2.253:1234/v1",
    modelId: FLEET_MODELS.LOCAL_QWOPUS_REASONING,
    contextLength: 32768,
    maxTokens: 8192,
    defaultTemperature: 0.2,
    supportsChat: true,
    supportsVision: false,
    supportsEmbedding: true,
    supportsReasoning: true,
    isDefault: false,
    isActive: true,
    hostSystem: "Pipboy",
    requiresApiKey: false,
    notes:
      "Physical Pipboy host (`10.116.2.253:1234` / `host.docker.internal:1234`) co-located with the Console (:3000) and Supabase Postgres (:5432).",
    availableModels: [FLEET_MODELS.LOCAL_QWOPUS_REASONING, FLEET_MODELS.LOCAL_NOMIC_EMBED],
    recommendedStages: ["summarisation", "referee", "voice_of_arkanum", "embedding_generation"],
  },
  {
    name: "google-gemini-pro",
    displayName: "Google Cloud / OpenRouter — Gemini 4 Argon (Teacher Pro)",
    providerType: "google",
    baseUrl: "https://generativelanguage.googleapis.com",
    apiPrefix: "/v1beta/openai",
    endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
    modelId: FLEET_MODELS.GOOGLE_TEACHER_PRO,
    contextLength: 1000000,
    maxTokens: 65536,
    defaultTemperature: 0.1,
    supportsChat: true,
    supportsVision: true,
    supportsEmbedding: false,
    supportsReasoning: true,
    isDefault: false,
    isActive: true,
    hostSystem: "GoogleCloud",
    requiresApiKey: true,
    notes:
      "Cloud Teacher & Fallback (`google/gemini-4-argon` / `gemini-2.5-pro`) for complex 2D bbox_detection, multi-tier tabular_extraction, referee arbitration, and voice_of_arkanum.",
    availableModels: [
      FLEET_MODELS.GOOGLE_TEACHER_PRO,
      FLEET_MODELS.GOOGLE_TEACHER_FLASH,
      "gemini-2.5-pro",
      "gemini-2.5-flash",
    ],
    recommendedStages: ["bbox_detection", "tabular_extraction", "referee", "voice_of_arkanum"],
  },
  {
    name: "google-gemini-flash",
    displayName: "Google Cloud / OpenRouter — Gemini 3.8 Flash (1M Context)",
    providerType: "google",
    baseUrl: "https://generativelanguage.googleapis.com",
    apiPrefix: "/v1beta/openai",
    endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
    modelId: FLEET_MODELS.GOOGLE_TEACHER_FLASH,
    contextLength: 1000000,
    maxTokens: 65536,
    defaultTemperature: 0.1,
    supportsChat: true,
    supportsVision: true,
    supportsEmbedding: false,
    supportsReasoning: true,
    isDefault: false,
    isActive: true,
    hostSystem: "GoogleCloud",
    requiresApiKey: true,
    notes:
      "1M-context high-speed cloud model (`google/gemini-3.8-flash` / `gemini-2.5-flash`) for whole-document intelligence, rapid OCR fallback, content_break_detect, and summarisation.",
    availableModels: [
      FLEET_MODELS.GOOGLE_TEACHER_FLASH,
      FLEET_MODELS.GOOGLE_TEACHER_PRO,
      "gemini-2.5-flash",
    ],
    recommendedStages: [
      "document_intelligence",
      "layout_analysis",
      "ocr_extraction",
      "content_break_detect",
      "summarisation",
      "arkanum_search",
    ],
  },
  {
    name: "google-gemini-embedding",
    displayName: "Google Cloud — Gemini Embedding 001 (768d MRL)",
    providerType: "google",
    baseUrl: "https://generativelanguage.googleapis.com",
    apiPrefix: "/v1beta/openai",
    endpointUrl: FLEET_ENDPOINTS.GOOGLE_OPENAI,
    modelId: FLEET_MODELS.GOOGLE_EMBEDDING,
    contextLength: 8192,
    maxTokens: 8192,
    defaultTemperature: 0.0,
    supportsChat: false,
    supportsVision: false,
    supportsEmbedding: true,
    supportsReasoning: false,
    isDefault: false,
    isActive: true,
    hostSystem: "GoogleCloud",
    requiresApiKey: true,
    notes:
      "Google `gemini-embedding-001` with Matryoshka `dimensions: 768` matching the `vector(768)` column width of local `text-embedding-nomic-embed-text-v1.5`.",
    availableModels: [FLEET_MODELS.GOOGLE_EMBEDDING],
    recommendedStages: ["embedding_generation"],
  },
  {
    name: "openrouter-cloud",
    displayName: "OpenRouter — Unified Cloud Gateway (Gemini / Claude / Qwen)",
    providerType: "openrouter",
    baseUrl: "https://openrouter.ai",
    apiPrefix: "/api/v1",
    endpointUrl: FLEET_ENDPOINTS.OPENROUTER,
    modelId: FLEET_MODELS.GOOGLE_TEACHER_PRO,
    contextLength: 1000000,
    maxTokens: 65536,
    defaultTemperature: 0.1,
    supportsChat: true,
    supportsVision: true,
    supportsEmbedding: false,
    supportsReasoning: true,
    isDefault: false,
    isActive: true,
    hostSystem: "OpenRouter",
    requiresApiKey: true,
    notes:
      "OpenRouter unified gateway (`https://openrouter.ai/api/v1`) supporting `google/gemini-4-argon` and `google/gemini-3.8-flash` with automatic assistant-prefill stripping in `invoke.ts`.",
    availableModels: [
      FLEET_MODELS.GOOGLE_TEACHER_PRO,
      FLEET_MODELS.GOOGLE_TEACHER_FLASH,
    ],
    recommendedStages: [
      "document_intelligence",
      "bbox_detection",
      "tabular_extraction",
      "referee",
      "voice_of_arkanum",
    ],
  },
] as const;

/**
 * Returns cloned, ready-to-seed `llm_providers` preset definitions covering the
 * user's live LAN fleet (`.56:11434`, `.92:11434`, `.103:8000`, `.120:8000`, `.145:1234`)
 * and Google Gemini / OpenRouter endpoints.
 */
export function listFleetPresets(): FleetProviderPreset[] {
  return FLEET_PROVIDER_PRESETS.map(preset => ({
    ...preset,
    availableModels: [...(preset.availableModels ?? [])],
    recommendedStages: [...preset.recommendedStages],
  }));
}

// ─── Stage Inscription Preset Builder ─────────────────────────────────────────

export interface BuildStageInscriptionOptions {
  /**
   * Optional lookup map of provider preset `name` (or `endpointUrl` / `modelId`) -> DB `llm_providers.id`.
   * When supplied, `primaryProviderId`, `secondaryProviderId`, and `fallbackProviderId`
   * on the returned `inscription` are automatically populated.
   */
  providerIdsByName?: Record<string, number | undefined>;
}

/**
 * Build a ready-to-save `stage_inscriptions` configuration for `stage` under one of three
 * operational modes:
 *   - `"local_fleet"`: Local LAN primary + secondary failover/load-balance; no cloud fallback required.
 *   - `"google_hybrid"`: Local LAN primary + secondary + Google Gemini teacher/flash as cloud fallback
 *     (or Google primary when local is offline).
 *   - `"tuned_lora"`: Routes stage to its Unsloth stage-specific PEFT LoRA adapter (`kodex-*-lora`)
 *     on the vLLM / local host (`--enable-lora --max-lora-rank 64`), with base local model as
 *     secondary and Google Gemini teacher as cloud fallback.
 */
export function buildStageInscriptionPreset(
  stage: string,
  mode: StagePresetMode,
  options?: BuildStageInscriptionOptions,
): StageInscriptionPresetResult {
  const profile = getStageProfile(stage);
  if (!profile) {
    throw new Error(
      `Unknown pipeline stage "${stage}". Expected one of: ${Object.keys(STAGE_PROFILES).join(", ")} (or alias section_summary).`,
    );
  }
  if (mode !== "local_fleet" && mode !== "google_hybrid" && mode !== "tuned_lora") {
    throw new Error(
      `Invalid stage preset mode "${String(mode)}". Expected "local_fleet" | "google_hybrid" | "tuned_lora".`,
    );
  }

  const { localPrimary, googleCloudTeacher, tunedLoRAAdapter } = profile.recommendedModels;
  const baseSampling = profile.recommendedSampling;
  const llmSettings: StageLlmSettings = {
    ...baseSampling.llmSettings,
  };

  let primaryProviderName = localPrimary.providerName;
  let secondaryProviderName: string | null = localPrimary.secondaryProviderName ?? null;
  let fallbackProviderName: string | null = null;

  let primaryModelId = localPrimary.modelId;
  let primaryEndpointUrl = localPrimary.endpointUrl;
  let secondaryModelId: string | null = localPrimary.secondaryModelId ?? null;
  let secondaryEndpointUrl: string | null = localPrimary.secondaryEndpointUrl ?? null;
  let fallbackModelId: string | null = null;
  let fallbackEndpointUrl: string | null = null;
  let providerMode: "failover" | "load_balance" = localPrimary.providerMode ?? "failover";

  if (mode === "local_fleet") {
    // Pure local LAN execution across Asus (.56), Susa (.92 / .103 / .120), and Pipboy (.145)
    fallbackProviderName = null;
    fallbackModelId = null;
    fallbackEndpointUrl = null;
    llmSettings.preset_mode = "local_fleet";
    llmSettings.model = primaryModelId;
  } else if (mode === "google_hybrid") {
    // Local fleet primary + secondary with Google Gemini (Argon / 3.8 Flash / Embedding-001) as Cloud Teacher / Fallback
    fallbackProviderName = googleCloudTeacher.providerName;
    fallbackModelId = googleCloudTeacher.modelId;
    fallbackEndpointUrl = googleCloudTeacher.endpointUrl;
    llmSettings.preset_mode = "google_hybrid";
    llmSettings.model = primaryModelId;
    llmSettings.cloud_teacher_model = googleCloudTeacher.modelId;
    llmSettings.direct_google_model = googleCloudTeacher.directGoogleModelId;
  } else {
    // mode === "tuned_lora"
    fallbackProviderName = googleCloudTeacher.providerName;
    fallbackModelId = googleCloudTeacher.modelId;
    fallbackEndpointUrl = googleCloudTeacher.endpointUrl;
    llmSettings.preset_mode = "tuned_lora";

    if (tunedLoRAAdapter) {
      // Route the primary call to the stage's Unsloth LoRA adapter on the local host;
      // fall back to the untuned local base model on secondary, then Google Teacher on cloud fallback.
      primaryModelId = tunedLoRAAdapter;
      secondaryProviderName = localPrimary.secondaryProviderName ?? localPrimary.providerName;
      secondaryModelId = localPrimary.modelId;
      secondaryEndpointUrl = localPrimary.secondaryEndpointUrl ?? localPrimary.endpointUrl;
      providerMode = "failover";
      llmSettings.model = tunedLoRAAdapter;
      llmSettings.lora_adapter = tunedLoRAAdapter;
      llmSettings.base_model = localPrimary.modelId;
      llmSettings.vllm_max_lora_rank = 64;
    } else {
      // Stages without a dedicated LoRA adapter (e.g. embedding_generation, referee) use their canonical local model
      llmSettings.model = primaryModelId;
      llmSettings.lora_adapter = null;
    }
  }

  const idMap = options?.providerIdsByName ?? {};
  const primaryProviderId = idMap[primaryProviderName] ?? null;
  const secondaryProviderId = secondaryProviderName ? (idMap[secondaryProviderName] ?? null) : null;
  const fallbackProviderId = fallbackProviderName ? (idMap[fallbackProviderName] ?? null) : null;

  // Preserve the caller's requested stage string when it is a valid PIPELINE_STAGES or known stage
  // (e.g. `summarisation`), while defaulting `promptName` to the canonical prompt name.
  const inscriptionStage = stage.trim() || profile.stage;

  const inscription: Omit<InsertStageInscription, "id" | "createdAt" | "updatedAt"> = {
    stage: inscriptionStage,
    primaryProviderId,
    secondaryProviderId,
    fallbackProviderId,
    promptName: profile.promptName,
    promptVersion: null,
    temperature: baseSampling.temperature,
    maxTokens: baseSampling.maxTokens,
    llmSettings,
    providerMode,
    isActive: true,
  };

  return {
    stage: inscriptionStage,
    canonicalStage: profile.stage,
    mode,
    promptName: profile.promptName,
    temperature: baseSampling.temperature,
    maxTokens: baseSampling.maxTokens,
    providerMode,
    llmSettings,
    recommendedProviderNames: {
      primary: primaryProviderName,
      secondary: secondaryProviderName,
      fallback: fallbackProviderName,
    },
    recommendedModels: {
      primaryModelId,
      primaryEndpointUrl,
      secondaryModelId,
      secondaryEndpointUrl,
      fallbackModelId,
      fallbackEndpointUrl,
      tunedLoRAAdapter,
    },
    inscription,
  };
}
