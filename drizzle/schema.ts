import {
  boolean, integer, real, serial, varchar, text, timestamp, jsonb,
  pgTable, unique, index,
} from "drizzle-orm/pg-core";

// ─── Users ────────────────────────────────────────────────────────────────────

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  openId: varchar("open_id", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("login_method", { length: 64 }),
  role: varchar("role", { length: 16 }).default("user").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  lastSignedIn: timestamp("last_signed_in").defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

export const userProfiles = pgTable("user_profiles", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().unique(),
  displayName: varchar("display_name", { length: 128 }),
  preferredGame: varchar("preferred_game", { length: 128 }),
  preferredVersion: varchar("preferred_version", { length: 64 }),
  avatarUrl: varchar("avatar_url", { length: 512 }),
  savedEntries: jsonb("saved_entries").$type<string[]>().default([]),
  savedGroups: jsonb("saved_groups").$type<{ id: string; name: string; entries: string[] }[]>().default([]),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type UserProfile = typeof userProfiles.$inferSelect;
export type InsertUserProfile = typeof userProfiles.$inferInsert;

export const FEATURE_AREAS = [
  "enter_arkanum",
  "listen_ramblings",
  "tome_knowledge",
  "oversee_scribes",
  "divination_omens",
  "arcane_mechanisms",
  "summoning_rituals",
  "incantations_runes",
] as const;

export type FeatureArea = (typeof FEATURE_AREAS)[number];

export const userPermissions = pgTable("user_permissions", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  featureArea: varchar("feature_area", { length: 64 }).notNull(),
  granted: boolean("granted").default(true).notNull(),
  restrictedGame: varchar("restricted_game", { length: 128 }),
  restrictedVersion: varchar("restricted_version", { length: 64 }),
  grantedBy: integer("granted_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type UserPermission = typeof userPermissions.$inferSelect;
export type InsertUserPermission = typeof userPermissions.$inferInsert;

export const userInvitations = pgTable("user_invitations", {
  id: serial("id").primaryKey(),
  email: varchar("email", { length: 320 }).notNull(),
  displayName: varchar("display_name", { length: 128 }),
  role: varchar("role", { length: 16 }).default("user").notNull(),
  token: varchar("token", { length: 128 }).notNull().unique(),
  accepted: boolean("accepted").default(false).notNull(),
  acceptedByUserId: integer("accepted_by_user_id"),
  createdBy: integer("created_by").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type UserInvitation = typeof userInvitations.$inferSelect;
export type InsertUserInvitation = typeof userInvitations.$inferInsert;

// ─── System Prompts ───────────────────────────────────────────────────────────

export const systemPrompts = pgTable("system_prompts", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 128 }).notNull().unique(),
  category: varchar("category", { length: 32 }).notNull(),
  description: text("description"),
  promptText: text("prompt_text").notNull(),
  version: integer("version").default(1).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type SystemPrompt = typeof systemPrompts.$inferSelect;
export type InsertSystemPrompt = typeof systemPrompts.$inferInsert;

export const promptVersions = pgTable("prompt_versions", {
  id: serial("id").primaryKey(),
  promptName: varchar("prompt_name", { length: 128 }).notNull(),
  promptText: text("prompt_text").notNull(),
  version: integer("version").notNull(),
  savedBy: integer("saved_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  nameVersionIdx: unique("prompt_versions_name_version_idx").on(t.promptName, t.version),
}));

export type PromptVersion = typeof promptVersions.$inferSelect;
export type InsertPromptVersion = typeof promptVersions.$inferInsert;

// ─── System Config ────────────────────────────────────────────────────────────

export const systemConfig = pgTable("system_config", {
  id: serial("id").primaryKey(),
  key: varchar("key", { length: 128 }).notNull().unique(),
  value: text("value").notNull(),
  category: varchar("category", { length: 64 }).notNull(),
  updatedBy: integer("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type SystemConfig = typeof systemConfig.$inferSelect;
export type InsertSystemConfig = typeof systemConfig.$inferInsert;

// ─── Ingestion Jobs ───────────────────────────────────────────────────────────

export const ingestionJobs = pgTable("ingestion_jobs", {
  id: serial("id").primaryKey(),
  sourceFile: varchar("source_file", { length: 512 }).notNull(),
  storageProvider: varchar("storage_provider", { length: 32 }).default("local").notNull(),
  driveFileId: varchar("drive_file_id", { length: 512 }),
  gameSystem: varchar("game_system", { length: 128 }),
  documentId: integer("document_id"),
  pageOffset: integer("page_offset").default(0).notNull(),
  blockSize: integer("block_size").default(10).notNull(),
  status: varchar("status", { length: 32 }).default("queued").notNull(),
  currentPhase: integer("current_phase").default(1),
  currentStage: varchar("current_stage", { length: 64 }),
  /** Optional list of pipeline stages to execute for this job (null = full pipeline). */
  targetStages: jsonb("target_stages").$type<string[]>(),
  /** Optional stage name after which the job automatically holds (`status = "stage_held"`). */
  stopAfterStage: varchar("stop_after_stage", { length: 64 }),
  /** Stage name completed immediately prior to entering `stage_held` status. */
  heldAtStage: varchar("held_at_stage", { length: 64 }),
  totalPages: integer("total_pages").default(0).notNull(),
  processedPages: integer("processed_pages").default(0).notNull(),
  flaggedPages: integer("flagged_pages").default(0).notNull(),
  avgConfidence: integer("avg_confidence").default(0),
  errorMessage: text("error_message"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type IngestionJob = typeof ingestionJobs.$inferSelect;
export type InsertIngestionJob = typeof ingestionJobs.$inferInsert;

// ─── Telemetry ────────────────────────────────────────────────────────────────

export const telemetryEvents = pgTable("telemetry_events", {
  id: serial("id").primaryKey(),
  eventType: varchar("event_type", { length: 64 }).notNull(),
  source: varchar("source", { length: 128 }).notNull(),
  metricValue: integer("metric_value"),
  costMicros: integer("cost_micros").default(0),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type TelemetryEvent = typeof telemetryEvents.$inferSelect;
export type InsertTelemetryEvent = typeof telemetryEvents.$inferInsert;

// ─── LLM Providers ───────────────────────────────────────────────────────────

export const PROVIDER_TYPES = [
  "openai_compatible",
  "lm_studio",
  "openrouter",
  "venice_ai",
  "anthropic",
  "google",
  "custom",
] as const;

export type ProviderType = (typeof PROVIDER_TYPES)[number];

export const llmProviders = pgTable("llm_providers", {
  id: serial("id").primaryKey(),
  displayName: varchar("display_name", { length: 256 }).notNull(),
  name: varchar("name", { length: 128 }).notNull().unique(),
  providerType: varchar("provider_type", { length: 64 }).notNull(),
  baseUrl: varchar("base_url", { length: 512 }).notNull(),
  port: integer("port"),
  modelId: varchar("model_id", { length: 256 }),
  contextLength: integer("context_length"),
  maxTokens: integer("max_tokens"),
  defaultTemperature: real("default_temperature").default(0.2),
  apiPrefix: varchar("api_prefix", { length: 64 }).default("/v1"),
  supportsChat: boolean("supports_chat").default(true).notNull(),
  supportsVision: boolean("supports_vision").default(false).notNull(),
  supportsEmbedding: boolean("supports_embedding").default(false).notNull(),
  supportsReasoning: boolean("supports_reasoning").default(false).notNull(),
  isDefault: boolean("is_default").default(false).notNull(),
  encryptedApiKey: text("encrypted_api_key"),
  keyIv: varchar("key_iv", { length: 64 }),
  keyAuthTag: varchar("key_auth_tag", { length: 64 }),
  keyPrefix: varchar("key_prefix", { length: 8 }),
  keySuffix: varchar("key_suffix", { length: 8 }),
  keyLength: integer("key_length"),
  isActive: boolean("is_active").default(true).notNull(),
  notes: text("notes"),
  availableModels: jsonb("available_models").$type<string[]>().default([]),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type LlmProvider = typeof llmProviders.$inferSelect;
export type InsertLlmProvider = typeof llmProviders.$inferInsert;

// ─── Pipeline Stages ─────────────────────────────────────────────────────────

export const PIPELINE_STAGES = [
  "document_registration",
  "document_intelligence",
  "pdf_to_png",
  "pdf_text_extract",
  "rotation_detection",
  "layout_analysis",
  "layout_classification",
  "bbox_detection",
  "content_type_classify",
  "child_image_extraction",
  "ocr_extraction",
  "content_break_detect",
  "summarisation",
  "quality_validation",
  "pass_comparison",
  "ocr_validation",
  "tabular_extraction",
  "content_break_id",
  "summarization",
  "json_assembly",
  "content_assembly",
  "quality_assessment",
  "artifact_storage",
  "embedding_generation",
  "database_load",
  "voice_of_arkanum",
  "referee",
] as const;

export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export const STAGE_PHASES: Record<PipelineStage, 1 | 2 | 3 | 0> = {
  document_registration: 1,
  document_intelligence: 1,
  pdf_to_png: 1,
  pdf_text_extract: 1,
  rotation_detection: 1,
  layout_analysis: 1,
  layout_classification: 1,
  bbox_detection: 1,
  content_type_classify: 1,
  child_image_extraction: 1,
  ocr_extraction: 2,
  content_break_detect: 2,
  summarisation: 2,
  quality_validation: 2,
  pass_comparison: 2,
  ocr_validation: 2,
  tabular_extraction: 2,
  content_break_id: 2,
  summarization: 2,
  json_assembly: 2,
  content_assembly: 2,
  quality_assessment: 2,
  artifact_storage: 3,
  embedding_generation: 3,
  database_load: 3,
  voice_of_arkanum: 0,
  referee: 0,
};

// ─── Stage Inscriptions ───────────────────────────────────────────────────────

export const stageInscriptions = pgTable("stage_inscriptions", {
  id: serial("id").primaryKey(),
  stage: varchar("stage", { length: 64 }).notNull().unique(),
  primaryProviderId: integer("primary_provider_id"),
  secondaryProviderId: integer("secondary_provider_id"),
  fallbackProviderId: integer("fallback_provider_id"),
  promptName: varchar("prompt_name", { length: 128 }),
  promptVersion: integer("prompt_version"),
  temperature: real("temperature"),
  maxTokens: integer("max_tokens"),
  llmSettings: jsonb("llm_settings").$type<Record<string, unknown>>(),
  // 'failover' = secondary tried only on primary failure (default)
  // 'load_balance' = calls alternate between primary and secondary (round-robin)
  providerMode: varchar("provider_mode", { length: 16 }).notNull().default("failover"),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  stageIdx: index("stage_inscriptions_stage_idx").on(t.stage),
  primaryProviderIdx: index("stage_inscriptions_primary_idx").on(t.primaryProviderId),
  secondaryProviderIdx: index("stage_inscriptions_secondary_idx").on(t.secondaryProviderId),
  fallbackProviderIdx: index("stage_inscriptions_fallback_idx").on(t.fallbackProviderId),
}));

export type StageInscription = typeof stageInscriptions.$inferSelect;
export type InsertStageInscription = typeof stageInscriptions.$inferInsert;

export const modelAssignments = stageInscriptions;
export type ModelAssignment = StageInscription;
export type InsertModelAssignment = InsertStageInscription;

// ─── Supabase Instance Registry ───────────────────────────────────────────────
//
// Tracks all Supabase instances the pipeline may write to (local and cloud).
// Supports primary/secondary roles, mirroring, and bootstrap state tracking.
// The console's own DATABASE_URL is separate (set via environment variable).

export const SUPABASE_CONNECTION_TYPES = ["supabase_local", "supabase_cloud", "postgres_docker"] as const;
export type SupabaseConnectionType = (typeof SUPABASE_CONNECTION_TYPES)[number];

export const SUPABASE_ROLES = ["primary", "secondary"] as const;
export type SupabaseRole = (typeof SUPABASE_ROLES)[number];

// primary_only: writes go to this instance only
// mirror:       writes replicated to all mirror instances simultaneously
// failover:     secondary promoted only when primary is unreachable
export const SUPABASE_SYNC_MODES = ["primary_only", "mirror", "failover"] as const;
export type SupabaseSyncMode = (typeof SUPABASE_SYNC_MODES)[number];

export const BOOTSTRAP_STATUSES = ["pending", "in_progress", "completed", "failed"] as const;
export type BootstrapStatus = (typeof BOOTSTRAP_STATUSES)[number];

export const supabaseInstances = pgTable("supabase_instances", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 128 }).notNull().unique(),
  connectionType: varchar("connection_type", { length: 32 }).notNull(),

  // Direct Postgres connection details
  host: varchar("host", { length: 256 }).notNull(),
  port: integer("port").default(5432).notNull(),
  databaseName: varchar("database_name", { length: 128 }).notNull(),

  // Postgres password (AES-256-GCM encrypted)
  encryptedPassword: text("encrypted_password"),
  passwordIv: varchar("password_iv", { length: 64 }),
  passwordAuthTag: varchar("password_auth_tag", { length: 64 }),

  // Supabase service role key (AES-256-GCM encrypted) — for REST API / admin ops
  encryptedServiceKey: text("encrypted_service_key"),
  serviceKeyIv: varchar("service_key_iv", { length: 64 }),
  serviceKeyAuthTag: varchar("service_key_auth_tag", { length: 64 }),
  // Display hints — stored at write time so UI never decrypts to show masked key
  serviceKeyPrefix: varchar("service_key_prefix", { length: 8 }),
  serviceKeySuffix: varchar("service_key_suffix", { length: 8 }),
  serviceKeyLength: integer("service_key_length"),

  // Supabase anon key — public, safe to store plaintext
  anonKey: text("anon_key"),

  // Supabase REST/Kong base URL (e.g., http://localhost:8100 or https://xxx.supabase.co)
  supabaseUrl: varchar("supabase_url", { length: 512 }),

  // Instance role and sync behaviour
  role: varchar("role", { length: 32 }).default("primary").notNull(),
  syncMode: varchar("sync_mode", { length: 32 }).default("primary_only").notNull(),

  isActive: boolean("is_active").default(true).notNull(),
  useSsl: boolean("use_ssl").default(false).notNull(),

  // Bootstrap tracks whether the schema has been fully initialised on this instance
  bootstrapStatus: varchar("bootstrap_status", { length: 32 }).default("pending").notNull(),
  bootstrapCompletedAt: timestamp("bootstrap_completed_at"),

  // Connectivity test tracking
  lastTestedAt: timestamp("last_tested_at"),
  lastTestStatus: varchar("last_test_status", { length: 32 }).default("untested").notNull(),

  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type SupabaseInstance = typeof supabaseInstances.$inferSelect;
export type InsertSupabaseInstance = typeof supabaseInstances.$inferInsert;

// ─── Game Systems ─────────────────────────────────────────────────────────────

export const gameSystems = pgTable("game_systems", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 128 }).notNull(),
  abbreviation: varchar("abbreviation", { length: 32 }),
  sortOrder: integer("sort_order").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});
export type GameSystem = typeof gameSystems.$inferSelect;
export type InsertGameSystem = typeof gameSystems.$inferInsert;

// ─── Library Shelves: Documents ───────────────────────────────────────────────

export const DOCUMENT_TYPES = ["book", "guide", "periodical", "magazine", "supplement", "adventure", "unknown"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const DOCUMENT_STATUSES = [
  "pending",
  "phase1_non_ocr",
  "phase2_ocr",
  "phase3_storage",
  "hitl_required",
  "completed",
  "failed",
] as const;

export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const documents = pgTable("documents", {
  id: serial("id").primaryKey(),
  filename: varchar("filename", { length: 512 }).notNull(),
  gameSystem: varchar("game_system", { length: 128 }),
  edition: varchar("edition", { length: 64 }),
  title: varchar("title", { length: 512 }),
  scannedName: varchar("scanned_name", { length: 512 }),
  documentSummary: text("document_summary"),
  documentType: varchar("document_type", { length: 64 }),
  publisher: varchar("publisher", { length: 256 }),
  totalPages: integer("total_pages").default(0).notNull(),
  processedPages: integer("processed_pages").default(0).notNull(),
  flaggedPages: integer("flagged_pages").default(0).notNull(),
  avgConfidence: integer("avg_confidence").default(0),
  status: varchar("status", { length: 32 }).default("pending").notNull(),
  pdfUrl: varchar("pdf_url", { length: 1024 }),
  coverThumbnailUrl: varchar("cover_thumbnail_url", { length: 1024 }),
  ingestionJobId: integer("ingestion_job_id"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  ownerUserId: integer("owner_user_id"),
  createdByUserId: integer("created_by_user_id"),
  visibility: varchar("visibility", { length: 16 }).default("private").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type Document = typeof documents.$inferSelect;
export type InsertDocument = typeof documents.$inferInsert;

// ─── Layout / Content Region Types ───────────────────────────────────────────

export const LAYOUT_TYPES = [
  "single_column", "two_column", "three_column", "mixed",
  "full_page_image", "table_dominant", "periodical_mixed", "unknown",
] as const;
export type LayoutType = (typeof LAYOUT_TYPES)[number];

export const CONTENT_REGION_TYPES = [
  // Body content
  "text", "list", "footnote",
  // Structural
  "header", "subheader", "footer", "page_number",
  // TTRPG-specific
  "stat_block", "callout", "sidebar",
  // Visual / tabular
  "table", "illustration", "map", "graphic", "diagram", "advertisement",
  // Fallback
  "unknown",
] as const;
export type ContentRegionType = (typeof CONTENT_REGION_TYPES)[number];

// ─── Document Pages ───────────────────────────────────────────────────────────

export const documentPages = pgTable("document_pages", {
  id: serial("id").primaryKey(),
  documentId: integer("document_id").notNull(),
  pageNumber: integer("page_number").notNull(),
  rawPngUrl: varchar("raw_png_url", { length: 1024 }),
  preprocessedPngUrl: varchar("preprocessed_png_url", { length: 1024 }),
  thumbnailUrl: varchar("thumbnail_url", { length: 1024 }),
  phash: varchar("phash", { length: 64 }),
  wasPreprocessed: boolean("was_preprocessed").default(false).notNull(),
  preprocessingApplied: varchar("preprocessing_applied", { length: 128 }),
  imageWidth: integer("image_width"),
  imageHeight: integer("image_height"),
  layoutType: varchar("layout_type", { length: 64 }),
  /** Full structured output from layout_analysis (columns, has_table, has_sidebar, reading_flow_notes, etc.) */
  layoutMetadata: jsonb("layout_metadata").$type<Record<string, unknown>>(),
  /** Completed per-page stages for stage-gated hold/resume tracking */
  stagesCompleted: jsonb("stages_completed").$type<string[]>().default([]),
  contentRegions: jsonb("content_regions").$type<Array<{
    sequence: number;
    type: string;
    regionType?: string;
    bbox: { x: number; y: number; w: number; h: number };
    confidence?: number;
    label?: string;
    childImageUrl?: string;
    contentTypeFlags?: string[];
    isMixedBoundary?: boolean;
    extractedTable?: Record<string, unknown>;
  }>>(),
  continuityFlags: jsonb("continuity_flags").$type<{
    continuesFromPreviousPage: boolean;
    continuesToNextPage: boolean;
    midSentenceBreakAtEnd: boolean;
    sectionContinuesFromPreviousPage: boolean;
    /** For magazines/periodicals: printed page label where this article jumps to (e.g. "74") */
    continuesToPrintedPage?: string | null;
    /** For magazines/periodicals: printed page label this article jumped from (e.g. "18") */
    continuedFromPrintedPage?: string | null;
    /** Exact text of the jump notice (e.g. "Continued on page 74") */
    continuationMarkerText?: string | null;
  }>(),
  structuralBreaks: jsonb("structural_breaks").$type<Array<{
    breakType: "chapter" | "section" | "subsection" | "appendix";
    headingText: string;
    position: number;
    author?: string | null;
    isContinuationLanding?: boolean;
    continuedFromPrintedPage?: string | null;
  }>>(),
  pageJsonOutput: jsonb("page_json_output").$type<Record<string, unknown>>(),
  phaseStatus: varchar("phase_status", { length: 64 }),
  isFlagged: boolean("is_flagged").default(false).notNull(),
  ocrCompleted: boolean("ocr_completed").default(false).notNull(),
  ocrConfidence: integer("ocr_confidence"),
  /** Page label as printed on the page (e.g. "i", "42") — differs from the sequential PDF pageNumber */
  printedPageLabel: varchar("printed_page_label", { length: 32 }),
  /** Raw text extracted directly from the PDF text layer by pdftotext (null for image-only pages). */
  nativeText: text("native_text"),
  /** True when pdftotext found a usable embedded text layer on this page. */
  hasEmbeddedText: boolean("has_embedded_text").default(false).notNull(),
  /** Rotation (0/90/180/270) detected by Tesseract OSD or aspect-ratio heuristic. Null = not yet checked. */
  detectedRotation: integer("detected_rotation"),
  /** True when the raw PNG was auto-corrected by rotating it to the upright orientation. */
  rotationCorrected: boolean("rotation_corrected").default(false).notNull(),
  /**
   * 0 = original / primary page image (all pre-existing rows).
   * 1, 2, … = sub-images extracted when a region was split out due to a
   *           different orientation.  Multiple parts share the same pageNumber.
   */
  partIndex: integer("part_index").notNull().default(0),
  /** For split parts: references the original page this sub-image was cropped from. */
  parentPageId: integer("parent_page_id"),
  /** Bounding box (% of original page, 0–100) from which this part was cropped. */
  sourceRegionBbox: jsonb("source_region_bbox").$type<{ x: number; y: number; w: number; h: number } | null>(),
  /** True when this page has been human-reviewed and is suitable as a ground-truth training sample. */
  annotatedForTraining: boolean("annotated_for_training").notNull().default(false),
  /** train / val / test — set by Orchestra or manually; null = unassigned. */
  datasetSplit: varchar("dataset_split", { length: 8 }).$type<"train" | "val" | "test">(),
  /** FK to layout_models.id — which fine-tuned model produced the bbox detection for this page. Null = base LLM. */
  layoutModelId: integer("layout_model_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  documentIdIdx: index("document_pages_document_id_idx").on(t.documentId),
  phashIdx: index("document_pages_phash_idx").on(t.phash),
  documentPageIdx: index("document_pages_doc_page_idx").on(t.documentId, t.pageNumber),
}));

export type DocumentPage = typeof documentPages.$inferSelect;
export type InsertDocumentPage = typeof documentPages.$inferInsert;

// ─── OCR Results ──────────────────────────────────────────────────────────────

export const OCR_RESULT_STATUSES = [
  "pending", "pass1_complete", "pass2_complete", "pass3_complete", "pass4_complete",
  "validated", "corrected", "hitl_required", "failed",
] as const;

export type OcrResultStatus = (typeof OCR_RESULT_STATUSES)[number];

export const ocrResults = pgTable("ocr_results", {
  id: serial("id").primaryKey(),
  pageId: integer("page_id").notNull(),
  rawText: text("raw_text"),
  markdownText: text("markdown_text"),
  /** Cleaned + normalised text: page_number blocks suppressed, ligatures expanded,
   *  line-break hyphens joined, whitespace collapsed. Derived from rawText; rawText is never modified. */
  normalisedText: text("normalised_text"),
  /** Token-level F1 similarity (0–1) between OCR rawText and the native PDF text layer.
   *  Null when no embedded text layer was present on this page. */
  nativeSimilarity: real("native_similarity"),
  /** Fraction (0–1) of total bbox area that overlaps with at least one other bbox.
   *  Higher values indicate over-lapping or redundant region detection. */
  bboxOverlapRatio: real("bbox_overlap_ratio"),
  /** Fraction (0–1) of page pixels that are "whitespace" (brightness > threshold).
   *  High values indicate mostly-blank pages (covers, chapter dividers, etc.). */
  pageWhitespaceRatio: real("page_whitespace_ratio"),
  /** Fraction (0–1) of non-whitespace (content) pixels that fall inside a bbox.
   *  Low values indicate the region detection missed significant page content. */
  bboxCoverageRatio: real("bbox_coverage_ratio"),
  structuredData: jsonb("structured_data").$type<Record<string, unknown>>(),
  layoutMetadata: jsonb("layout_metadata").$type<Record<string, unknown>>(),
  confidence: integer("confidence").default(0),
  status: varchar("status", { length: 32 }).default("pending").notNull(),
  pass1Model: varchar("pass1_model", { length: 256 }),
  pass2Model: varchar("pass2_model", { length: 256 }),
  pass3Model: varchar("pass3_model", { length: 256 }),
  pass4Model: varchar("pass4_model", { length: 256 }),
  qualityScore: integer("quality_score"),
  qualityNotes: text("quality_notes"),
  auditLog: jsonb("audit_log").$type<{ timestamp: string; action: string; model?: string; detail?: string }[]>().default([]),
  correctedText: text("corrected_text"),
  correctedStructuredData: jsonb("corrected_structured_data").$type<Record<string, unknown>>(),
  correctedBy: integer("corrected_by"),
  correctedAt: timestamp("corrected_at"),
  /** Set by a reviewer who has explicitly read and validated the OCR output for training inclusion. */
  ocrApprovedAt: timestamp("ocr_approved_at"),
  ocrApprovedBy: integer("ocr_approved_by"),
  /** Optional content types the reviewer explicitly verified, e.g. ["prose", "tables", "stat_blocks"]. Null means all scopes were checked. */
  ocrApprovalScope: text("ocr_approval_scope").array(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  pageIdIdx: index("ocr_results_page_id_idx").on(t.pageId),
  statusIdx: index("ocr_results_status_idx").on(t.status),
}));

export type OcrResult = typeof ocrResults.$inferSelect;
export type InsertOcrResult = typeof ocrResults.$inferInsert;

// ─── Page Processing Attempts ─────────────────────────────────────────────────

export const pageProcessingAttempts = pgTable("page_processing_attempts", {
  id: serial("id").primaryKey(),
  pageId: integer("page_id").notNull(),
  ocrResultId: integer("ocr_result_id").notNull(),
  passNumber: integer("pass_number").notNull(),
  modelUsed: varchar("model_used", { length: 256 }).notNull(),
  providerName: varchar("provider_name", { length: 128 }),
  isCloudPass: boolean("is_cloud_pass").default(false).notNull(),
  rawTextOutput: text("raw_text_output"),
  structuredOutput: jsonb("structured_output").$type<Record<string, unknown>>(),
  score: integer("score"),
  comparisonNotes: text("comparison_notes"),
  wasAccepted: boolean("was_accepted").default(false).notNull(),
  processingTimeMs: integer("processing_time_ms"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  pageIdIdx: index("page_attempts_page_id_idx").on(t.pageId),
  ocrResultIdIdx: index("page_attempts_ocr_result_id_idx").on(t.ocrResultId),
}));

export type PageProcessingAttempt = typeof pageProcessingAttempts.$inferSelect;
export type InsertPageProcessingAttempt = typeof pageProcessingAttempts.$inferInsert;

// ─── HITL Queue ───────────────────────────────────────────────────────────────

export const HITL_PRIORITIES = ["low", "medium", "high", "critical"] as const;
export type HitlPriority = (typeof HITL_PRIORITIES)[number];

export const HITL_STATUSES = ["queued", "in_progress", "resolved", "skipped", "escalated"] as const;
export type HitlStatus = (typeof HITL_STATUSES)[number];

export const HITL_FLAG_CATEGORIES = [
  "doc_type_unknown",
  "ocr_quality_failed",
  "low_confidence",
  "layout_ambiguous",
  "content_type_conflict",
  "continuity_error",
  "stage_failure",
  "native_text_divergence",
  "bbox_quality",
  "manual_flag",
  // Infrastructure failure: all configured LLM providers were unreachable or
  // circuit-broken. No OCR output was produced. Retry en masse when providers recover;
  // these do NOT require human review of OCR quality.
  "provider_exhausted",
] as const;
export type HitlFlagCategory = (typeof HITL_FLAG_CATEGORIES)[number];

export const hitlQueue = pgTable("hitl_queue", {
  id: serial("id").primaryKey(),
  pageId: integer("page_id").notNull(),
  ocrResultId: integer("ocr_result_id"),
  reason: text("reason").notNull(),
  flagCategory: varchar("flag_category", { length: 64 }),
  priority: varchar("priority", { length: 16 }).default("medium").notNull(),
  status: varchar("status", { length: 32 }).default("queued").notNull(),
  assignedTo: integer("assigned_to"),
  resolutionNotes: text("resolution_notes"),
  resolvedBy: integer("resolved_by"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  pageIdIdx: index("hitl_queue_page_id_idx").on(t.pageId),
  statusPriorityIdx: index("hitl_queue_status_priority_idx").on(t.status, t.priority, t.createdAt),
  assignedToIdx: index("hitl_queue_assigned_to_idx").on(t.assignedTo),
}));

export type HitlQueueItem = typeof hitlQueue.$inferSelect;
export type InsertHitlQueueItem = typeof hitlQueue.$inferInsert;

export const hitlRetryAttempts = pgTable("hitl_retry_attempts", {
  id: serial("id").primaryKey(),
  hitlItemId: integer("hitl_item_id"),
  pageId: integer("page_id").notNull(),
  requestedStages: jsonb("requested_stages").$type<string[]>().default([]).notNull(),
  savedCorrectionFields: jsonb("saved_correction_fields").$type<string[]>().default([]).notNull(),
  usedReviewedLayout: boolean("used_reviewed_layout").default(false).notNull(),
  usedReviewedRegions: boolean("used_reviewed_regions").default(false).notNull(),
  usedReviewedStructure: boolean("used_reviewed_structure").default(false).notNull(),
  status: varchar("status", { length: 32 }).default("running").notNull(),
  confidence: integer("confidence"),
  stagesFailed: jsonb("stages_failed").$type<string[]>().default([]).notNull(),
  stageErrors: jsonb("stage_errors").$type<Record<string, string>>().default({}).notNull(),
  modelTrace: jsonb("model_trace").$type<Record<string, string>>().default({}).notNull(),
  ocrResultId: integer("ocr_result_id"),
  createdBy: integer("created_by"),
  startedAt: timestamp("started_at").defaultNow().notNull(),
  completedAt: timestamp("completed_at"),
  durationMs: integer("duration_ms"),
  // Before-state snapshot — captured at attempt creation so we can measure
  // the qualitative improvement each human intervention actually produced.
  previousConfidence: integer("previous_confidence"),
  confidenceDelta: integer("confidence_delta"),
  previousRegionCount: integer("previous_region_count"),
  regionsBefore: jsonb("regions_before").$type<unknown[]>(),
  previousLayoutType: varchar("previous_layout_type", { length: 64 }),
}, (t) => ({
  pageIdIdx: index("hitl_retry_attempts_page_id_idx").on(t.pageId),
  hitlItemIdIdx: index("hitl_retry_attempts_hitl_item_id_idx").on(t.hitlItemId),
  statusIdx: index("hitl_retry_attempts_status_idx").on(t.status),
  startedAtIdx: index("hitl_retry_attempts_started_at_idx").on(t.startedAt),
}));

export type HitlRetryAttempt = typeof hitlRetryAttempts.$inferSelect;
export type InsertHitlRetryAttempt = typeof hitlRetryAttempts.$inferInsert;

// ─── Google OAuth Tokens ───────────────────────────────────────────────────────
//
// Stores a single system-wide Google OAuth token set (for the admin's personal
// Google Drive account). Access token is encrypted at rest.

export const googleOAuthTokens = pgTable("google_oauth_tokens", {
  id: serial("id").primaryKey(),
  encryptedAccessToken: text("encrypted_access_token"),
  accessTokenIv: varchar("access_token_iv", { length: 64 }),
  accessTokenAuthTag: varchar("access_token_auth_tag", { length: 64 }),
  encryptedRefreshToken: text("encrypted_refresh_token"),
  refreshTokenIv: varchar("refresh_token_iv", { length: 64 }),
  refreshTokenAuthTag: varchar("refresh_token_auth_tag", { length: 64 }),
  expiresAt: timestamp("expires_at"),
  scope: text("scope"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type GoogleOAuthToken = typeof googleOAuthTokens.$inferSelect;
export type InsertGoogleOAuthToken = typeof googleOAuthTokens.$inferInsert;

// ─── LLM Timing Metrics ───────────────────────────────────────────────────────
//
// Append-only log of every LLM call made by the pipeline.
// Aggregated at query time for per-page, per-job, per-batch, and per-provider views.

export const llmTimingMetrics = pgTable("llm_timing_metrics", {
  id: serial("id").primaryKey(),
  /** Ingestion job that triggered this call (nullable for one-off calls). */
  jobId: integer("job_id"),
  /** Document page being processed (nullable for doc-level calls like document_intelligence). */
  pageId: integer("page_id"),
  /** Pipeline stage name (e.g. "ocr_extraction"). */
  stage: varchar("stage", { length: 64 }).notNull(),
  /** Provider record ID used for this call. */
  providerId: integer("provider_id"),
  /** Provider display name (denormalised for cheap GROUP BY queries). */
  providerName: varchar("provider_name", { length: 128 }),
  /** Model identifier returned in the LLM response. */
  model: varchar("model", { length: 256 }),
  /** Wall-clock milliseconds from first byte sent to last byte received (includes retries). */
  durationMs: integer("duration_ms").notNull(),
  /** Total tokens consumed (prompt + completion). */
  tokensUsed: integer("tokens_used").default(0).notNull(),
  /** True when the fallback provider handled the call (primary failed). */
  isFallback: boolean("is_fallback").default(false).notNull(),
  /** Whether the call completed without an error. */
  success: boolean("success").default(true).notNull(),
  /** Short error description when success = false. */
  errorMessage: text("error_message"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  jobIdIdx:      index("llm_timing_job_id_idx").on(t.jobId),
  pageIdIdx:     index("llm_timing_page_id_idx").on(t.pageId),
  providerIdx:   index("llm_timing_provider_id_idx").on(t.providerId),
  stageIdx:      index("llm_timing_stage_idx").on(t.stage),
  createdAtIdx:  index("llm_timing_created_at_idx").on(t.createdAt),
}));

export type LlmTimingMetric = typeof llmTimingMetrics.$inferSelect;
export type InsertLlmTimingMetric = typeof llmTimingMetrics.$inferInsert;

// ─── Provider Exchange Logs ───────────────────────────────────────────────────
// DB-persistent ring buffer: the most recent PROVIDER_EXCHANGE_LOG_LIMIT
// request+response exchanges per provider, written by invokeStage on every
// call (success or failure).  Images are stripped from request messages before
// storage to keep row sizes manageable.  Used for diagnosing provider failures,
// prompt issues, and response format problems without live log tailing.

export const PROVIDER_EXCHANGE_LOG_LIMIT = 21;

export const providerExchangeLogs = pgTable("provider_exchange_logs", {
  id: serial("id").primaryKey(),
  /** Provider used for this exchange. */
  providerId: integer("provider_id").notNull(),
  providerName: varchar("provider_name", { length: 128 }).notNull(),
  /** Pipeline stage that made the request (e.g. "ocr_extraction"). */
  stage: varchar("stage", { length: 64 }).notNull(),
  /** Ingestion job that triggered the call (null for standalone/retry calls). */
  jobId: integer("job_id"),
  /** Page being processed at time of call. */
  pageId: integer("page_id"),
  /** Model id returned by the provider (or sent in request). */
  model: varchar("model", { length: 256 }),
  /** Full messages array sent to the provider (image data replaced with size placeholder). */
  requestMessages: jsonb("request_messages").$type<any[]>(),
  /** Non-message fields from the request body (temperature, max_tokens, response_format, etc.). */
  requestMeta: jsonb("request_meta").$type<Record<string, unknown>>(),
  /** Raw string content returned by the provider on success; null on failure. */
  responseRaw: text("response_raw"),
  durationMs: integer("duration_ms").notNull(),
  tokensUsed: integer("tokens_used").default(0).notNull(),
  success: boolean("success").default(true).notNull(),
  /** HTTP status + error body excerpt on failure. */
  errorMessage: text("error_message"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  providerIdIdx: index("pex_provider_id_idx").on(t.providerId),
  stageIdx:      index("pex_stage_idx").on(t.stage),
  createdAtIdx:  index("pex_created_at_idx").on(t.createdAt),
}));

export type ProviderExchangeLog = typeof providerExchangeLogs.$inferSelect;
export type InsertProviderExchangeLog = typeof providerExchangeLogs.$inferInsert;

// ─── Content Summaries ────────────────────────────────────────────────────────
//
// Hierarchical summaries for chapters, sections, subsections, and pages.
// These are the "big chunks" for Small-to-Big Retrieval in the RAG layer.
// Structural breaks detected by content_break_detect are used to define
// the page-range boundaries for each summary.
// Parent–child hierarchy: subsection → section → chapter → document.

export const SUMMARY_LEVELS = ["chapter", "section", "subsection", "page"] as const;
export type SummaryLevel = (typeof SUMMARY_LEVELS)[number];

export const SUMMARY_STATUSES = ["pending", "generating", "generated", "approved", "failed"] as const;
export type SummaryStatus = (typeof SUMMARY_STATUSES)[number];

export const EMBEDDING_STATUSES = ["pending", "embedded", "failed"] as const;
export type EmbeddingStatus = (typeof EMBEDDING_STATUSES)[number];

export const contentSummaries = pgTable("content_summaries", {
  id: serial("id").primaryKey(),
  documentId: integer("document_id").notNull(),
  /** Hierarchy level: chapter > section > subsection > page */
  levelType: varchar("level_type", { length: 32 }).notNull(),
  /** Heading text as extracted by content_break_detect */
  headingText: varchar("heading_text", { length: 512 }),
  /** FK to the document_pages row where this section begins */
  startPageId: integer("start_page_id").notNull(),
  /** FK to the document_pages row where this section ends (null until resolved) */
  endPageId: integer("end_page_id"),
  startPageNumber: integer("start_page_number").notNull(),
  endPageNumber: integer("end_page_number"),
  /** Discontiguous page intervals for magazine/periodical sections that jump across pages */
  pageSegments: jsonb("page_segments").$type<Array<{
    startPageNumber: number;
    endPageNumber: number;
    startPageId?: number;
    endPageId?: number | null;
    printedStart?: string | null;
    printedEnd?: string | null;
  }>>(),
  /** 1–2 sentence summary for vector store metadata (embedding key chunk) */
  shortSummary: text("short_summary"),
  /** Full section summary for Small-to-Big retrieval context */
  longSummary: text("long_summary"),
  keyTerms: jsonb("key_terms").$type<string[]>().default([]),
  keyEntities: jsonb("key_entities").$type<string[]>().default([]),
  /** Parent summary ID — null for top-level chapters */
  parentId: integer("parent_id"),
  summaryStatus: varchar("summary_status", { length: 32 }).default("pending").notNull(),
  embeddingStatus: varchar("embedding_status", { length: 32 }).default("pending").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  documentIdIdx: index("content_summaries_document_id_idx").on(t.documentId),
  levelTypeIdx:  index("content_summaries_level_type_idx").on(t.documentId, t.levelType),
  startPageIdx:  index("content_summaries_start_page_idx").on(t.startPageId),
  parentIdx:     index("content_summaries_parent_idx").on(t.parentId),
  statusIdx:     index("content_summaries_status_idx").on(t.summaryStatus),
}));

export type ContentSummary = typeof contentSummaries.$inferSelect;
export type InsertContentSummary = typeof contentSummaries.$inferInsert;

// ─── Document Content Blocks ──────────────────────────────────────────────────
//
// Assembled content flow: each row represents one semantically complete unit
// extracted from OCR output across one or more physical pages.
//
// Running headers, page numbers, footers and decorative content are stripped.
// Paragraphs that span a page break are merged into a single block using the
// page-level continuityFlags signals produced by content_break_detect.

export const documentContentBlocks = pgTable("document_content_blocks", {
  id: serial("id").primaryKey(),
  documentId: integer("document_id").notNull(),
  /** 1-based reading-order position within the document. */
  sequence: integer("sequence").notNull(),
  /** Semantic type: heading | paragraph | table | rule_term | stat_block | list | sidebar | callout | illustration | map | caption | quote */
  blockType: varchar("block_type", { length: 32 }).notNull(),
  /** Assembled text content. Null for purely visual blocks (illustration, map). */
  content: text("content"),
  /** For table/stat_block blocks: { caption, headers[], rows[][] } */
  tableData: jsonb("table_data").$type<{ caption: string | null; headers: string[]; rows: unknown[][] } | null>(),
  /** First page where this block appears (FK to document_pages.id). */
  startPageId: integer("start_page_id"),
  /** Last page where this block appears. Equal to startPageId unless isCrossPage. */
  endPageId: integer("end_page_id"),
  /** Printed page number of the first page. */
  startPageNumber: integer("start_page_number").notNull(),
  /** Printed page number of the last page. */
  endPageNumber: integer("end_page_number").notNull(),
  /** Array of { pageId, pageNumber, blockIdx } pointing to source OCR content_blocks. */
  sourceRegions: jsonb("source_regions").$type<Array<{ pageId: number; pageNumber: number; blockIdx: number }>>().default([]).notNull(),
  /** True when this block was merged from content_blocks on two or more pages. */
  isCrossPage: boolean("is_cross_page").default(false).notNull(),
  /** Assembly review status: assembled | reviewed | flagged */
  status: varchar("status", { length: 16 }).default("assembled").notNull(),
  /** Block-specific metadata: { level?: number, term?: string, list_type?: string } */
  metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  documentSequenceIdx: index("dcb_document_sequence_idx").on(t.documentId, t.sequence),
  documentBlockTypeIdx: index("dcb_document_block_type_idx").on(t.documentId, t.blockType),
}));

export type DocumentContentBlock = typeof documentContentBlocks.$inferSelect;
export type InsertDocumentContentBlock = typeof documentContentBlocks.$inferInsert;

// ─── Layout Models ────────────────────────────────────────────────────────────
// Tracks fine-tuned layout/bbox detection models trained via Orchestra.
// documentPages.layoutModelId FK points here when a page was processed by a
// fine-tuned model rather than the base LLM.

export const layoutModels = pgTable("layout_models", {
  id: serial("id").primaryKey(),
  /** Short identifier, e.g. "florence2-ttrpg-v1". Must be unique. */
  name: varchar("name", { length: 128 }).notNull().unique(),
  /** Human-readable display name. */
  displayName: varchar("display_name", { length: 256 }),
  /** Base model the fine-tune started from, e.g. "microsoft/Florence-2-base". */
  baseModel: varchar("base_model", { length: 256 }).notNull(),
  /** Local filesystem path or remote URI to the saved model checkpoint. */
  checkpointPath: text("checkpoint_path"),
  /** Hyperparameter config used for this training run. */
  trainingConfig: jsonb("training_config").$type<Record<string, unknown>>(),
  /** Evaluation metrics: MacroF1, MacroIoU, per-class scores, etc. */
  metrics: jsonb("metrics").$type<{
    macroF1?: number;
    macroIoU?: number;
    classWeightedPenalty?: number;
    compositeScore?: number;
    perClass?: Record<string, { f1: number; iou: number; recall: number; precision: number }>;
    evalPages?: number;
  }>(),
  /** When the Orchestra training run completed. Null while training is in progress. */
  trainedAt: timestamp("trained_at"),
  /** Whether this model is currently the active inference model for new pages. */
  isActive: boolean("is_active").notNull().default(false),
  /** Free-form notes about this training run. */
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type LayoutModel = typeof layoutModels.$inferSelect;
export type InsertLayoutModel = typeof layoutModels.$inferInsert;
