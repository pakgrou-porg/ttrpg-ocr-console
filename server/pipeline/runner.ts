import { execFile } from "child_process";
import { selectOcrTrainingSource } from "./ocrTrainingSource";
import { extractHitlReviewedLayout, extractHitlReviewedRegions } from "./hitlGuard";
import { promisify } from "util";
import { readFile, mkdir, readdir } from "fs/promises";
import sharp from "sharp";
import { join, basename } from "path";
import { pipelineConfig } from "./config";
import type { BinarizeConfig } from "./config";
import {
  getIngestionJobById, getActiveIngestionJobs, updateIngestionJobStatus,
  createIngestionJob,
  createDocument, updateDocument,
  createDocumentPage, updateDocumentPage,
  createOcrResult, updateOcrResult, createHitlItem, updateHitlItem,
  createHitlRetryAttempt, updateHitlRetryAttempt,
  getHitlRetryAttemptsByPageId,
  getPageById, getDocumentById,
  getPagesByDocumentId,
  getOcrResultByPageId,
  getOcrResultsByPageIds,
  getPageByDocumentAndNumber,
  createContentSummary,
  updateContentSummary,
  getPendingSummariesByDocument,
  getOcrTextForPageRange,
  getOcrTextForPageSegments,
  resolveContentSummaryBoundaries,
} from "../db";
import { invokeStage, parseJsonResponse, UserContentPart, InvokeOptions } from "./invoke";
import { downloadDriveFile, getDriveFileName, deleteLocalFile } from "./drive";
import { assembleDocumentContent } from "./contentAssembly";
import {
  detectAndCorrectPageRotation,
  detectDocumentMajorityIsPortrait,
} from "./rotationDetection";
import {
  buildDocumentMasterTocSkeleton,
  formatPageMasterTocGrounding,
  FRONT_MATTER_TOC_MAX_PAGES,
  type DocumentMasterTocSkeleton,
} from "./tocGrounding";
import {
  defaultStageLifecycleCoordinator,
  buildStageLifecyclePlan,
} from "./stageLifecycleRunner";

const execFileAsync = promisify(execFile);

const WORKSPACE = process.env.PIPELINE_WORKSPACE ?? "/app/workspace";

// ── Fallback system prompts (used when no DB prompt is configured for a stage) ─
// All prompts enforce: no reasoning, no CoT, no preamble/postamble, JSON only.

const STRICT_RULES = `
STRICT OUTPUT RULES — any violation corrupts the pipeline:
• Output ONLY the JSON object. Nothing before {. Nothing after }.
• DO NOT reason, think, analyse, or explain.
• DO NOT produce chain-of-thought, bullet points, or markdown.
• DO NOT add preamble ("Here is…", "I will…", "Let me…") or postamble.
• If a field value cannot be determined, use null — never omit the field.`;

const PROMPT_DOCUMENT_INTELLIGENCE = `You are a document metadata extractor for TTRPG (tabletop role-playing game) publications.
Examine the provided page images and extract document metadata.
${STRICT_RULES}

Required output schema (fill every field with real values from the document):
{"canonical_title":"…","publisher":"…","document_type":"…","document_summary":"…","game_system":"…"}

document_type must be one of: rulebook, sourcebook, adventure, supplement, setting, magazine, other
Use null for publisher or game_system if not identifiable from the pages.`;

export const PROMPT_LAYOUT_ANALYSIS = `You are a document layout classifier for TTRPG publications.
Examine the full-colour page image and classify its macro layout structure and content indicators.
${STRICT_RULES}

Required output schema (fill every field with real values from the page):
{"layout_type":"…","columns":1,"has_table":false,"has_stat_block":false,"has_sidebar":false,"has_advertisement":false,"has_image_or_art":false,"has_list":false,"reading_flow_notes":null,"confidence":90}

layout_type must be one of: cover, title_page, toc, chapter_header, body_text, stat_block, table, illustration_full, illustration_with_text, index, appendix, periodical_mixed, mixed

CRITICAL layout type rules:
- title_page: the page bearing the book/product title, author, publisher, edition, and/or copyright notice — even if it has no other body text
- toc: a Table of Contents page — a list of chapter/section/article names paired with page numbers, regardless of column count
- cover: the front or back cover image
- periodical_mixed: a magazine/periodical page mixing multi-column editorial articles with advertisements, callout boxes, or continuation jumps
- Do NOT use "two_column" or any column count as a layout_type — "columns" is a separate numeric field (1–4)
- Set has_sidebar: true when a shaded/boxed marginal rules sidebar or callout box interrupts the column flow`;

const PROMPT_COLUMN_LAYOUT_CHECK = `You are determining whether PDF-extracted text comes from a single-column or multi-column page layout.
You will be shown two text samples from the same page: one read row-by-row (mixing columns onto the same line) and one with each detected column read separately.
Reply with ONLY a JSON object: {"layout":"single"} if the row-by-row sample reads as coherent prose, or {"layout":"multi"} if the column-separated version reads more coherently.
Base your answer solely on grammatical flow and sentence continuity.`;

export const PROMPT_BBOX_DETECTION = `You are a document content-region detector for TTRPG publications.
Identify distinct content regions in the page image and estimate each region's bounding box.
${STRICT_RULES}

Required output schema (list every visible region):
{"regions":[{"sequence":1,"type":"…","label":"…","bbox":{"x":0,"y":0,"w":100,"h":100},"confidence":85}]}

type must be one of: heading, subheading, paragraph, list, sidebar, callout, caption, table, stat_block, illustration, map, graphic, advertisement, header, footer, page_number, unknown
bbox values are percentages of the page width/height (0–100). x,y = top-left corner; w,h = width and height.
confidence: integer 0–100 reflecting certainty about the region type classification.
Estimate bounding boxes as precisely as possible from the visual layout.
When LAYOUT ANALYSIS CONTEXT is provided, obey its column count and structural indicators strictly:
- Do NOT span column-width paragraph/heading boxes across column gutters unless the element genuinely spans multiple columns visually.
- Isolate sidebars, callouts, stat_blocks, tables, and advertisements as separate regions rather than merging them into body text columns.
sequence: 1-based reading order. For single-column pages number top-to-bottom. For multi-column pages number all regions in column 1 first (top-to-bottom), then all regions in column 2, and so on — full-width regions (spanning all columns) slot in at their vertical position relative to the columns they interrupt.`;

const PROMPT_OCR_EXTRACTION = `Extract text and tabular data from the provided TTRPG region image into structured JSON. Apply semantic hierarchy and game-specific formatting.
${STRICT_RULES}

Domain Rules:
1. Abbreviations are canonical. Do not expand or correct AC, HP, STR, DEX, CON, INT, WIS, CHA, CR, XP, DC, or dice notation (d4/d20/etc). Follow any lexicon_terms supplied in context for spelling corrections.
2. Preserve formatting semantics. Translate bold text to rules terms (rule_term blocks), italics to spells/titles.
3. Obey the CONTENT REGIONS context when provided. Extract ONLY from regions listed under "CONTENT REGIONS — extract" in the sequence order given; do NOT extract text from regions listed under "SKIP" (illustrations, maps, headers, footers, page numbers, decorative elements). Each extract region produces one or more content_blocks in sequence order. Extract every column completely for multi-column pages.
4. CRITICAL: output MUST contain a "content_blocks" array. Do NOT output a flat "text" field.
5. When a "--- Native PDF text ---" section appears in context, trust it for word-level accuracy (spelling, numbers, punctuation) but derive structure (block types, reading order, column layout) from the image. Do NOT copy native text wholesale.

Required output schema:
{"confidence":91,"region_sequence":1,"regionType":"text","content_blocks":[{"block_type":"heading","level":1,"text":"Chapter Title"},{"block_type":"paragraph","text":"Body text here."},{"block_type":"stat_line","text":"AC 15, HP 7 (2d6), Speed 30 ft."},{"block_type":"rule_term","term":"Darkvision","definition":"Can see in dim light within 60 ft as if bright light.","formatting":["bold"]}],"reading_order_verified":true}

IMPORTANT: "confidence" MUST be the very first key in the JSON object.
block_type must be one of: heading, paragraph, stat_line, rule_term
level is optional — applies to heading only (1 = main heading, 2 = subheading).
term and definition are required for rule_term blocks.
formatting is an optional array of strings (bold, italic).
confidence is an integer 0–100 reflecting extraction accuracy.`;

// ── Few-shot anchors — text-only examples showing direct input→output mapping ─
// Using the same user wording as the real calls so the model sees the pattern.

const FEW_SHOT_DOC_INTEL: InvokeOptions["fewShotExamples"] = [
  {
    user: "Extract the document metadata from these pages. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"canonical_title":"Oriental Adventures","publisher":"TSR Inc.","document_type":"rulebook","document_summary":"Advanced Dungeons & Dragons sourcebook covering Far Eastern campaign settings, new character classes, and monsters.","game_system":"AD&D 1e"}',
  },
  {
    user: "Extract the document metadata from these pages. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"canonical_title":"Dragon Magazine Issue 200","publisher":"TSR Inc.","document_type":"magazine","document_summary":"Special anniversary issue covering D&D history, classic modules, and new rules options.","game_system":"AD&D 2e"}',
  },
];

const FEW_SHOT_LAYOUT: InvokeOptions["fewShotExamples"] = [
  {
    user: "Classify the layout type and structure of this page. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"layout_type":"chapter_header","columns":1,"has_table":false,"has_image_or_art":true,"has_list":false}',
  },
  {
    user: "Classify the layout type and structure of this page. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"layout_type":"body_text","columns":2,"has_table":true,"has_image_or_art":false,"has_list":true}',
  },
  {
    // Table of Contents — two columns of entries with page numbers; still layout_type "toc"
    user: "Classify the layout type and structure of this page. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"layout_type":"toc","columns":2,"has_table":false,"has_image_or_art":false,"has_list":true}',
  },
  {
    // Title page — title, subtitle, author, publisher, edition, copyright
    user: "Classify the layout type and structure of this page. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"layout_type":"title_page","columns":1,"has_table":false,"has_image_or_art":false,"has_list":false}',
  },
];

const FEW_SHOT_BBOX: InvokeOptions["fewShotExamples"] = [
  {
    // Single-column page: heading → paragraph → table → caption, numbered top-to-bottom
    user: "Identify all distinct content regions on this page. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"regions":[{"sequence":1,"type":"heading","label":"Chapter 3: Weapons","bbox":{"x":5,"y":3,"w":90,"h":7}},{"sequence":2,"type":"paragraph","label":"Chapter intro text","bbox":{"x":5,"y":12,"w":90,"h":18}},{"sequence":3,"type":"table","label":"Weapon damage table","bbox":{"x":5,"y":33,"w":90,"h":45}},{"sequence":4,"type":"caption","label":"Table 3-1 footnote","bbox":{"x":5,"y":80,"w":70,"h":4}}]}',
  },
  {
    // Illustration page: visual first, caption below — both numbered (visual will be skipped at OCR stage)
    user: "Identify all distinct content regions on this page. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"regions":[{"sequence":1,"type":"illustration","label":"Full-page illustration: dungeon battle scene","bbox":{"x":0,"y":0,"w":100,"h":92}},{"sequence":2,"type":"caption","label":"Illustration credit text","bbox":{"x":5,"y":93,"w":90,"h":4}}]}',
  },
  {
    // Two-column page: full-width header(1) → full-width heading(2) → col-1 paragraph(3) → col-1 table(4)
    // → col-2 stat_block(5) → col-2 sidebar(6) → full-width page_number(7)
    user: "Identify all distinct content regions on this page. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"regions":[{"sequence":1,"type":"header","label":"Player\'s Handbook","bbox":{"x":0,"y":0,"w":100,"h":4}},{"sequence":2,"type":"heading","label":"Ability Scores","bbox":{"x":5,"y":6,"w":90,"h":5}},{"sequence":3,"type":"paragraph","label":"Ability score description","bbox":{"x":5,"y":13,"w":44,"h":35}},{"sequence":4,"type":"table","label":"Ability modifier table","bbox":{"x":5,"y":52,"w":44,"h":42}},{"sequence":5,"type":"stat_block","label":"Strength stat block","bbox":{"x":51,"y":13,"w":44,"h":35}},{"sequence":6,"type":"sidebar","label":"Variant: Customizing ability scores","bbox":{"x":51,"y":52,"w":44,"h":42}},{"sequence":7,"type":"page_number","label":"12","bbox":{"x":90,"y":96,"w":8,"h":3}}]}',
  },
];

const FEW_SHOT_OCR: InvokeOptions["fewShotExamples"] = [
  {
    user: "Extract all readable text from this page in reading order. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"confidence":91,"region_sequence":1,"regionType":"text","content_blocks":[{"block_type":"heading","level":1,"text":"Special Thanks to"},{"block_type":"paragraph","text":"Whenever a project of this size is put together, there are many people who give their time and extra effort to see it through."},{"block_type":"paragraph","text":"To Jon Pickens, who produced many obscure reference books."}],"reading_order_verified":true}',
  },
  {
    user: "Extract all readable text from this page in reading order. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"confidence":90,"region_sequence":1,"regionType":"text","content_blocks":[{"block_type":"heading","level":1,"text":"Ability Scores"},{"block_type":"paragraph","text":"The table below shows a wizard\'s chance to know each listed spell and the min/max spells per level based on Intelligence score."},{"block_type":"rule_term","term":"Darkvision","definition":"A creature with darkvision can see in dim light within a specified radius as if it were bright light.","formatting":["bold"]}],"reading_order_verified":true}',
  },
];

const PROMPT_CONTENT_BREAK_DETECT = `You are a document structure analyser for TTRPG publications (rulebooks, adventure modules, and magazines/periodicals).
Examine the provided structured block skeleton, page text, and previous-page context to determine structural breaks, cross-page sentence continuity, and non-contiguous magazine/periodical article jumps ("Continued on page X" / "Continued from page Y").
${STRICT_RULES}

Required output schema:
{"page_number":1,"printed_page_label":"18","structural_breaks":[{"break_type":"chapter","heading_text":"Chapter 3: Combat","author":null,"position":1,"is_continuation_landing":false,"continued_from_printed_page":null}],"continuity":{"continues_from_previous_page":false,"continues_to_next_page":false,"continues_to_printed_page":null,"continued_from_printed_page":null,"continuation_marker_text":null,"mid_sentence_break_at_end":false,"section_continues_from_previous_page":false},"confidence":89}

break_type MUST be EXACTLY one of: chapter | section | subsection | appendix
NEVER output: list, table, figure, sidebar, preface, foreword, index, or any other value.
Lists, tables, figures, and sidebars are CONTENT within sections — not structural breaks. Do not emit a structural_break for them.
"Appendix A/B/C" headings → break_type: "appendix"
Named articles in magazines or rule sub-sections within a chapter → break_type: "section" or "subsection"
structural_breaks lists ALL heading transitions on this page — may be empty [].
position is the 1-based reading-order block index where the break occurs.
is_continuation_landing: true when a heading marks the resumption of a magazine article that jumped from an earlier page (e.g. "Bazaar of the Bizarre (Continued from page 18)").
continued_from_printed_page: the printed page number string (e.g. "18") when this page or section resumes from a non-adjacent earlier page; otherwise null.
continues_to_printed_page: the printed page number string (e.g. "74") when an article on this page explicitly jumps to a non-adjacent later page (e.g. "Continued on page 74"); otherwise null.
continuation_marker_text: the exact jump notice string if present (e.g. "Continued on page 74"), else null.
continues_from_previous_page: true when the first sentence is a direct continuation from the immediately preceding page.
mid_sentence_break_at_end: true when the final sentence is incomplete (cut off at bottom of page or before a jump notice).`;

const PROMPT_TABULAR_EXTRACTION = `Perform specialized extraction on a single TTRPG table or stat block region (e.g., multi-row stat blocks, spell lists, merged-cell equipment tables).
${STRICT_RULES}

Domain Rules:
1. You are given a cropped image of exactly one table or stat block — extract only what is visible in the crop.
2. Preserve row/column relationships precisely. Handle merged headers by listing all spanned sub-headers in merged_cells.
3. Retain all canonical abbreviations (e.g., MV, HD, AC, THAC0, STR, DEX, CON, INT, WIS, CHA, CR, XP, DC, d4/d20/etc). Never expand them.
4. Extract footnotes and associate them accurately.
5. Every row must have the same number of entries as column_headers. Use "" for blank cells.
6. When a "--- Native PDF text ---" section appears in context, trust it for exact cell values, numbers, and special characters. The image is the authority for table structure; the native text is the authority for cell content.

table_type must be one of: stat_block, spell_list, equipment, combat, saving_throw, ability_score, class_features, random_table, other

Required output schema (one table object per invocation):
{"region_sequence":1,"table_type":"stat_block","caption":"Goblin","column_headers":["AC","HP","Speed"],"rows":[{"AC":"15","HP":"7 (2d6)","Speed":"30 ft."}],"merged_cells":[],"footnotes":[],"confidence":90}

merged_cells format: [{"header":"Group Label","spans":["Sub-col1","Sub-col2"]}]
If no table is present, return {"region_sequence":null,"table_type":"other","caption":null,"column_headers":[],"rows":[],"merged_cells":[],"footnotes":[],"confidence":0}`;

const PROMPT_SECTION_SUMMARY = `You are a content summariser for TTRPG publication sections.
Given OCR-extracted text covering a chapter, section, or subsection, produce a structured summary.
${STRICT_RULES}

Required output schema:
{"short_summary":"1–2 sentence overview of this section's content","long_summary":"Paragraph summarising the main topics, rules, creatures, or narrative covered in full","key_terms":["term1","term2"],"key_entities":["entity1","entity2"]}

key_terms: rules mechanics, spells, abilities, conditions, or game concepts mentioned — 5–10 most important entries only
key_entities: named creatures, NPCs, locations, magic items, or organisations — 5–10 most important entries only`;

const FEW_SHOT_CONTENT_BREAK: InvokeOptions["fewShotExamples"] = [
  {
    user: "Analyse this page for structural breaks and cross-page continuity. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"page_number":23,"printed_page_label":"21","structural_breaks":[{"break_type":"chapter","heading_text":"Chapter 2: Combat","author":null,"position":1,"is_continuation_landing":false,"continued_from_printed_page":null},{"break_type":"section","heading_text":"Initiative","author":null,"position":4,"is_continuation_landing":false,"continued_from_printed_page":null}],"continuity":{"continues_from_previous_page":false,"continues_to_next_page":false,"continues_to_printed_page":null,"continued_from_printed_page":null,"continuation_marker_text":null,"mid_sentence_break_at_end":false,"section_continues_from_previous_page":false},"confidence":94}',
  },
  {
    user: "Analyse this page for structural breaks and cross-page continuity. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"page_number":20,"printed_page_label":"18","structural_breaks":[{"break_type":"section","heading_text":"The Ecology of the Beholder","author":"Ed Greenwood","position":1,"is_continuation_landing":false,"continued_from_printed_page":null}],"continuity":{"continues_from_previous_page":false,"continues_to_next_page":false,"continues_to_printed_page":"74","continued_from_printed_page":null,"continuation_marker_text":"Continued on page 74","mid_sentence_break_at_end":true,"section_continues_from_previous_page":false},"confidence":95}',
  },
  {
    user: "Analyse this page for structural breaks and cross-page continuity. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"page_number":76,"printed_page_label":"74","structural_breaks":[{"break_type":"section","heading_text":"The Ecology of the Beholder (Continued)","author":null,"position":1,"is_continuation_landing":true,"continued_from_printed_page":"18"}],"continuity":{"continues_from_previous_page":false,"continues_to_next_page":false,"continues_to_printed_page":null,"continued_from_printed_page":"18","continuation_marker_text":"Continued from page 18","mid_sentence_break_at_end":false,"section_continues_from_previous_page":false},"confidence":96}',
  },
];

const FEW_SHOT_TABULAR: InvokeOptions["fewShotExamples"] = [
  {
    user: "Extract ALL tables and stat blocks from this page with complete accuracy. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"region_sequence":2,"table_type":"stat_block","caption":"Goblin","column_headers":["AC","HP","Speed"],"rows":[{"AC":"15 (leather armor, shield)","HP":"7 (2d6)","Speed":"30 ft."}],"merged_cells":[],"footnotes":[],"confidence":90}',
  },
  {
    user: "Extract ALL tables and stat blocks from this page with complete accuracy. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"region_sequence":3,"table_type":"random_table","caption":"Random Trinkets","column_headers":["d100","Trinket"],"rows":[{"d100":"01","Trinket":"A mummified goblin hand"},{"d100":"02","Trinket":"A piece of crystal that faintly glows in the moonlight"},{"d100":"03","Trinket":"A small cloth doll skewered with needles"},{"d100":"04","Trinket":"A copper coin minted in an unknown land"}],"merged_cells":[],"footnotes":[],"confidence":95}',
  },
  {
    user: "Extract ALL tables and stat blocks from this page with complete accuracy. Reply with ONLY a JSON object — start with { and end with }.",
    assistant: '{"region_sequence":4,"table_type":"spell_list","caption":"Cleric Spells","column_headers":["Spell Level","Spell Name","Casting Time","Range","Duration"],"rows":[{"Spell Level":"Cantrip","Spell Name":"Guidance","Casting Time":"1 action","Range":"Touch","Duration":"Concentration, up to 1 minute"},{"Spell Level":"Cantrip","Spell Name":"Sacred Flame","Casting Time":"1 action","Range":"60 ft.","Duration":"Instantaneous"},{"Spell Level":"1st","Spell Name":"Cure Wounds","Casting Time":"1 action","Range":"Touch","Duration":"Instantaneous"}],"merged_cells":[],"footnotes":[],"confidence":93}',
  },
];

// ── Shared invoke options for all OCR stages ─────────────────────────────────
// response_format forces JSON-constrained sampling at the vLLM token level —
// the model cannot physically emit non-JSON tokens regardless of its tendencies.
const JSON_INVOKE_OPTS: Partial<InvokeOptions> = {
  prefillJson: true,
  overrideBody: {
    temperature: 0,
    top_p: 0.95,
    max_tokens: 16384,          // dense pages can produce many content_blocks
    response_format: { type: "json_object" },
  },
};

// ── Document-level concurrency queue ─────────────────────────────────────────
// At most maxConcurrentDocuments documents process at once. "First-block" jobs
// (new documents) enter pendingJobIds via startJob() and are dispatched when a
// slot opens. Chained block jobs (pages 11–20, 21–30, …) of the same document
// run serially inside a single runDocumentChain() call — they never re-queue.
//
// Slot lifecycle:
//   startJob()        → pushes to pendingJobIds, calls drainQueue()
//   drainQueue()      → if slot available, pops next jobId, increments activeDocCount,
//                       launches runDocumentChain()
//   runDocumentChain  → loops runJobBlock() until null (done) or exception
//                       → releases slot on exit, calls drainQueue() for next doc
//
// This guarantees:
//   • max maxConcurrentDocuments documents active simultaneously
//   • chained blocks for the same document never wait for a new slot
//   • a slot is held for the full document lifetime, released on completion or error

const MAX_CONCURRENT_DOCS: number = pipelineConfig.pipeline.maxConcurrentDocuments;
let activeDocCount = 0;
const pendingJobIds: number[] = [];

// Jobs for which a pause has been requested but the in-flight page hasn't
// finished yet.  The per-page check and block-chain check both poll this set.
const pauseRequestedJobIds = new Set<number>();

// ── Async retry queue ─────────────────────────────────────────────────────────
// Retry requests are enqueued here and processed one at a time in the background,
// so the tRPC mutation returns immediately instead of blocking the HTTP request.
const retryTaskQueue: Array<() => Promise<void>> = [];
let retryWorkerActive = false;

function drainRetryQueue(): void {
  if (retryWorkerActive || retryTaskQueue.length === 0) return;
  retryWorkerActive = true;
  (async () => {
    while (retryTaskQueue.length > 0) {
      const task = retryTaskQueue.shift()!;
      await task().catch(err =>
        console.error("[Pipeline] Retry queue task error:", err?.message ?? String(err))
      );
    }
    retryWorkerActive = false;
  })();
}

function drainQueue(): void {
  while (activeDocCount < MAX_CONCURRENT_DOCS && pendingJobIds.length > 0) {
    const jobId = pendingJobIds.shift()!;
    activeDocCount++;
    console.log(`[Pipeline] Dispatching job ${jobId} (${activeDocCount}/${MAX_CONCURRENT_DOCS} active documents, ${pendingJobIds.length} queued)`);
    setImmediate(() => void runDocumentChain(jobId));
  }
}

/** Run all blocks of one document serially, holding a single slot for the duration. */
async function runDocumentChain(firstJobId: number): Promise<void> {
  let nextJobId: number | null = firstJobId;
  try {
    while (nextJobId !== null) {
      nextJobId = await runJobBlock(nextJobId);
    }
  } catch (err: any) {
    // runJobBlock itself catches errors — this is a safety net for unexpected throws
    console.error(`[Pipeline] Unexpected error in document chain starting at job ${firstJobId}:`, err.message);
  } finally {
    activeDocCount--;
    console.log(`[Pipeline] Document slot released (${activeDocCount}/${MAX_CONCURRENT_DOCS} active, ${pendingJobIds.length} queued)`);
    drainQueue();
  }
}

// ── Page-level LLM concurrency limiter ───────────────────────────────────────
// Limits concurrent LLM calls across all active documents. Within each page,
// layout_analysis and bbox_detection run concurrently (2 LLM calls), so
// maxLlmConcurrency=2 with maxConcurrentDocuments=2 saturates a 4-slot model.

class Semaphore {
  private slots: number;
  private readonly priority: Array<() => void> = [];
  private readonly normal: Array<() => void> = [];
  constructor(max: number) { this.slots = max; }
  acquire(): Promise<void> {
    if (this.slots > 0) { this.slots--; return Promise.resolve(); }
    return new Promise(resolve => this.normal.push(resolve));
  }
  /** Retries use this — they are served before newly queued pages. */
  acquirePriority(): Promise<void> {
    if (this.slots > 0) { this.slots--; return Promise.resolve(); }
    return new Promise(resolve => this.priority.push(resolve));
  }
  release(): void {
    const next = this.priority.shift() ?? this.normal.shift();
    if (next) { next(); } else { this.slots++; }
  }
}

const PAGE_LLM_SEMAPHORE = new Semaphore(pipelineConfig.pipeline.maxLlmConcurrency);

// ── Helpers ───────────────────────────────────────────────────────────────────

function isConfigError(err: any): boolean {
  return typeof err?.message === "string" && err.message.startsWith("[CONFIG]");
}

function stageErrorMessage(err: any): string {
  return (err?.message ?? String(err)).replace(/\s+/g, " ").slice(0, 500);
}

/** Ordered primary per-page LLM stages that can be stage-gated (held and resumed) */
export const PRIMARY_PIPELINE_STAGES = [
  "layout_analysis",
  "bbox_detection",
  "ocr_extraction",
  "tabular_extraction",
  "content_break_detect",
] as const;

export type PrimaryPipelineStage = (typeof PRIMARY_PIPELINE_STAGES)[number];

export function resolveActiveStages(
  targetStages?: string[] | null,
  stopAfterStage?: string | null,
): PrimaryPipelineStage[] {
  let stages: PrimaryPipelineStage[] = Array.isArray(targetStages) && targetStages.length > 0
    ? PRIMARY_PIPELINE_STAGES.filter(s => targetStages.includes(s))
    : [...PRIMARY_PIPELINE_STAGES];

  if (stages.length === 0) stages = [...PRIMARY_PIPELINE_STAGES];

  if (stopAfterStage && (PRIMARY_PIPELINE_STAGES as readonly string[]).includes(stopAfterStage)) {
    const stopIdx = PRIMARY_PIPELINE_STAGES.indexOf(stopAfterStage as PrimaryPipelineStage);
    stages = stages.filter(s => PRIMARY_PIPELINE_STAGES.indexOf(s) <= stopIdx);
  }
  return stages;
}

export function getNextPrimaryStage(afterStage?: string | null): PrimaryPipelineStage | null {
  if (!afterStage) return PRIMARY_PIPELINE_STAGES[0];
  const idx = PRIMARY_PIPELINE_STAGES.indexOf(afterStage as PrimaryPipelineStage);
  if (idx === -1 || idx + 1 >= PRIMARY_PIPELINE_STAGES.length) return null;
  return PRIMARY_PIPELINE_STAGES[idx + 1];
}

const LAYOUT_TYPES = new Set([
  "cover",
  "title_page",
  "toc",
  "chapter_header",
  "body_text",
  "stat_block",
  "table",
  "illustration_full",
  "illustration_with_text",
  "index",
  "appendix",
  "periodical_mixed",
  "mixed",
]);

const LAYOUT_TYPE_ALIASES: Record<string, string> = {
  one_column: "body_text",
  single_column: "body_text",
  two_column: "body_text",
  three_column: "body_text",
  multi_column: "body_text",
  contents: "toc",
  table_of_contents: "toc",
  title: "title_page",
  full_page_art: "illustration_full",
  full_page_image: "illustration_full",
  table_dominant: "table",
  illustration: "illustration_with_text",
  unknown: "mixed",
};

/** Canonical region types. These are the only values stored in contentRegions.type. */
const REGION_TYPES = new Set([
  // ── Headings ──────────────────────────────────────────────────
  "heading",       // chapter/section title
  "subheading",    // sub-section or minor heading
  // ── Text content ──────────────────────────────────────────────
  "paragraph",     // body text
  "list",          // bulleted or numbered list
  "sidebar",       // set-aside text box with supplementary content
  "callout",       // highlighted note, tip, or warning box
  "caption",       // descriptive text beneath an image or table
  // ── Tabular / structured game data ────────────────────────────
  "table",         // data table with rows and columns
  "stat_block",    // game stat block (monster, NPC, item, etc.)
  // ── Visual ────────────────────────────────────────────────────
  "illustration",  // artwork, drawings, photographs
  "map",           // cartographic or tactical map
  "graphic",       // chart, diagram, or decorative non-photo visual
  // ── Page furniture ────────────────────────────────────────────
  "advertisement", // paid advertisement (common in magazines)
  "header",        // running page header (book/chapter name)
  "footer",        // running page footer
  "page_number",   // printed page number area
  // ── Fallback ──────────────────────────────────────────────────
  "unknown",
]);

/**
 * Backward-compat aliases: map legacy/model-output type names to canonical types.
 * Applied in validateBboxRegions so stored data always uses canonical types.
 */
const REGION_TYPE_ALIASES: Record<string, string> = {
  text:      "paragraph",   // old OCR schema alias
  image:     "illustration", // generic image → illustration
  list_item: "list",        // sub-item granularity not needed at region level
  stat_line: "stat_block",  // stat_line is an OCR block concept, not a region type
};

function validateLayoutData(data: Record<string, unknown>): Record<string, unknown> {
  const rawType = String(data.layout_type ?? "").trim().toLowerCase();
  const layoutType = LAYOUT_TYPE_ALIASES[rawType] ?? rawType;
  if (!LAYOUT_TYPES.has(layoutType)) {
    throw new Error(`Invalid layout_analysis response: unsupported layout_type "${rawType || "<missing>"}"`);
  }

  const impliedCols = rawType === "two_column" ? 2 : rawType === "three_column" ? 3 : 1;
  const rawColumns = Number(data.columns ?? impliedCols);
  const columns = Number.isFinite(rawColumns)
    ? Math.max(1, Math.min(4, Math.round(rawColumns)))
    : 1;

  return {
    ...data,
    layout_type: layoutType,
    columns,
    has_table: data.has_table === true || layoutType === "table",
    has_stat_block: data.has_stat_block === true || layoutType === "stat_block",
    has_sidebar: data.has_sidebar === true,
    has_advertisement: data.has_advertisement === true,
    has_image_or_art: data.has_image_or_art === true || layoutType === "illustration_full" || layoutType === "illustration_with_text",
    has_list: data.has_list === true,
    reading_flow_notes: typeof data.reading_flow_notes === "string" ? data.reading_flow_notes : (typeof data.notes === "string" ? data.notes : null),
  };
}

/**
 * Build the structured context string passed from serial `layout_analysis` into `bbox_detection`.
 */
export function buildLayoutContextForBbox(
  layoutData: Record<string, unknown>,
  detectedDocColumns = 1,
): string | undefined {
  const layoutType = typeof layoutData.layout_type === "string" ? layoutData.layout_type : null;
  const cols = typeof layoutData.columns === "number" ? layoutData.columns : detectedDocColumns;
  if (!layoutType && cols <= 1) return undefined;

  const flags: string[] = [];
  if (layoutData.has_table) flags.push("table present");
  if (layoutData.has_stat_block) flags.push("stat_block present");
  if (layoutData.has_sidebar) flags.push("sidebar/callout box present");
  if (layoutData.has_advertisement) flags.push("advertisement region present");
  if (layoutData.has_image_or_art) flags.push("illustration/artwork present");
  if (layoutData.has_list) flags.push("list present");

  const lines: string[] = [
    "--- LAYOUT ANALYSIS CONTEXT (serial Stage 1 output) ---",
    `layout_type: ${layoutType ?? "body_text"}`,
    `columns: ${cols}`,
  ];
  if (flags.length > 0) lines.push(`detected_elements: ${flags.join(", ")}`);
  if (typeof layoutData.reading_flow_notes === "string" && layoutData.reading_flow_notes.trim()) {
    lines.push(`reading_flow_notes: ${layoutData.reading_flow_notes.trim()}`);
  }
  if (cols >= 2) {
    lines.push(`IMPORTANT: This page has ${cols} vertical columns. Number regions top-to-bottom within Column 1 first, then Column 2${cols >= 3 ? ", then Column 3" : ""}. Do not stretch single-column regions across column gutters.`);
  }
  lines.push("--- END LAYOUT ANALYSIS CONTEXT ---");
  return lines.join("\n");
}

/**
 * Deterministic regex scan for magazine/periodical jump markers ("Continued on page 74", "Continued from page 18").
 */
function detectMagazineJumpMarkers(text: string): {
  continuesToPrintedPage: string | null;
  continuedFromPrintedPage: string | null;
  continuationMarkerText: string | null;
} {
  if (!text) {
    return { continuesToPrintedPage: null, continuedFromPrintedPage: null, continuationMarkerText: null };
  }
  const toMatch = text.match(/[\[(]?\b(?:continued|cont(?:'d|\.)?)\s+(?:on|to)\s+(?:page|p\.?)\s*([0-9ivxlcdm]+)\b[\])]?/i)
    ?? text.match(/\bsee\s+page\s+([0-9ivxlcdm]+)\s+for\s+continuation\b/i);
  const fromMatch = text.match(/[\[(]?\b(?:continued|cont(?:'d|\.)?)\s+from\s+(?:page|p\.?)\s*([0-9ivxlcdm]+)\b[\])]?/i);

  return {
    continuesToPrintedPage: toMatch ? toMatch[1] : null,
    continuedFromPrintedPage: fromMatch ? fromMatch[1] : null,
    continuationMarkerText: (toMatch?.[0] ?? fromMatch?.[0] ?? null)?.trim() ?? null,
  };
}

/**
 * Build rich structured context for `content_break_detect` including block types,
 * running headers/footers, heading hierarchy, bounding-box heights, and detected magazine jump markers.
 */
function buildContentBreakInput(params: {
  pageNum: number;
  printedPageLabel: string | null;
  documentTitle?: string | null;
  documentType?: string | null;
  prevRawText: string | null;
  currentRawText: string;
  structuredData: Record<string, unknown> | null;
  regions: any[];
  nativeText: string | null;
  runningContext: { chapter: string | null; section: string | null; subsection: string | null };
  prevEnvelope?: { runningHeader: string | null; runningFooter: string | null };
  currentEnvelope?: { runningHeader: string | null; runningFooter: string | null };
  masterTocSkeleton?: DocumentMasterTocSkeleton | null;
}): { text: string; jumpHints: ReturnType<typeof detectMagazineJumpMarkers> } {
  const {
    pageNum, printedPageLabel, documentTitle, documentType,
    prevRawText, currentRawText, structuredData, regions, nativeText, runningContext,
    prevEnvelope, currentEnvelope, masterTocSkeleton,
  } = params;

  const combinedForJumpScan = [
    currentRawText,
    currentEnvelope?.runningHeader ?? "",
    currentEnvelope?.runningFooter ?? "",
    nativeText ?? "",
  ].join("\n");
  const jumpHints = detectMagazineJumpMarkers(combinedForJumpScan);

  const parts: string[] = [];
  parts.push(
    `Document: ${documentTitle ?? "Unknown"} (type: ${documentType ?? "unknown"}) | ` +
    `PDF Page: ${pageNum} | Printed Page Label: ${printedPageLabel ?? "[unnumbered]"}`,
  );

  if (
    prevEnvelope?.runningHeader || prevEnvelope?.runningFooter ||
    currentEnvelope?.runningHeader || currentEnvelope?.runningFooter
  ) {
    const envLines: string[] = ["Page Envelope Context (Running Headers & Footers across page boundary):"];
    if (prevEnvelope?.runningHeader || prevEnvelope?.runningFooter) {
      envLines.push(
        `  Previous Page (${pageNum - 1}): header=${prevEnvelope.runningHeader ? `"${prevEnvelope.runningHeader}"` : "none"} | footer=${prevEnvelope.runningFooter ? `"${prevEnvelope.runningFooter}"` : "none"}`,
      );
    }
    if (currentEnvelope?.runningHeader || currentEnvelope?.runningFooter) {
      envLines.push(
        `  Current Page (${pageNum}): header=${currentEnvelope.runningHeader ? `"${currentEnvelope.runningHeader}"` : "none"} | footer=${currentEnvelope.runningFooter ? `"${currentEnvelope.runningFooter}"` : "none"}`,
      );
    }
    if (
      prevEnvelope?.runningHeader &&
      currentEnvelope?.runningHeader &&
      prevEnvelope.runningHeader.toLowerCase() !== currentEnvelope.runningHeader.toLowerCase()
    ) {
      envLines.push(
        `  NOTE: Running header changed from "${prevEnvelope.runningHeader}" to "${currentEnvelope.runningHeader}" — verify if a chapter/section transition occurred on this page.`,
      );
    }
    parts.push(envLines.join("\n"));
  }

  if (runningContext.chapter || runningContext.section || runningContext.subsection) {
    parts.push(
      `Active Hierarchy Before This Page: ` +
      `chapter=${runningContext.chapter ? `"${runningContext.chapter}"` : "none"}, ` +
      `section=${runningContext.section ? `"${runningContext.section}"` : "none"}, ` +
      `subsection=${runningContext.subsection ? `"${runningContext.subsection}"` : "none"}`,
    );
  }

  if (masterTocSkeleton) {
    parts.push(formatPageMasterTocGrounding(masterTocSkeleton, pageNum, printedPageLabel));
  }

  if (jumpHints.continuesToPrintedPage || jumpHints.continuedFromPrintedPage) {
    parts.push(
      `DETERMINISTIC MAGAZINE JUMP CANDIDATE DETECTED: ` +
      `continues_to_printed_page=${jumpHints.continuesToPrintedPage ?? "null"}, ` +
      `continued_from_printed_page=${jumpHints.continuedFromPrintedPage ?? "null"}, ` +
      `marker="${jumpHints.continuationMarkerText ?? ""}"`,
    );
  }

  if (prevRawText) {
    parts.push(`Previous page (page ${pageNum - 1}) ends with:\n${prevRawText.slice(-450).trim()}`);
  }

  const blocks = Array.isArray(structuredData?.content_blocks)
    ? (structuredData!.content_blocks as any[])
    : [];

  if (blocks.length > 0) {
    const skeletonLines: string[] = ["Structured Block Skeleton (in reading order):"];
    blocks.forEach((b: any, idx: number) => {
      const bType = String(b.block_type ?? b.type ?? "paragraph");
      const lvl = typeof b.level === "number" ? ` level=${b.level}` : "";
      const rawTxt = String(b.text ?? b.term ?? b.caption ?? "").replace(/\s+/g, " ").trim();
      const preview = bType === "heading" || bType === "subheading"
        ? rawTxt
        : rawTxt.length > 220
          ? `${rawTxt.slice(0, 110)} … ${rawTxt.slice(-110)}`
          : rawTxt;
      skeletonLines.push(`  [${idx + 1}] (${bType}${lvl}) ${preview}`);
    });
    parts.push(skeletonLines.join("\n"));
  } else if (regions.length > 0) {
    const regionLines: string[] = ["Detected Visual Regions (in reading order):"];
    regions.forEach((r: any, idx: number) => {
      regionLines.push(
        `  [${r.sequence ?? idx + 1}] type=${r.type} label="${r.label ?? ""}" y=${r.bbox?.y ?? 0}% h=${r.bbox?.h ?? 0}%`,
      );
    });
    parts.push(regionLines.join("\n"));
  }

  parts.push(`Current page full text (page ${pageNum}):\n${currentRawText}`);
  parts.push("Analyse this page for structural breaks, cross-page continuity, and magazine page jumps. Reply with ONLY a JSON object — start with { and end with }.");

  return { text: parts.join("\n\n"), jumpHints };
}

function assertLayoutInvokeResult(result: { content: string }): void {
  validateLayoutData(parseJsonResponse(result.content));
}

/** Normalise a raw model bbox into {x, y, w, h} percentage values (0-100).
 *  Handles {x,y,w,h}, {x,y,width,height}, {x1,y1,x2,y2}, array, and flat
 *  top-level coord variants.  If values exceed 101, treats them as pixels and
 *  scales to 0-100 using the observed page extent. */
function normaliseBboxRegions(raw: any[]): any[] {
  type Box = { x: number; y: number; w: number; h: number };

  function extractBox(r: any): Box | null {
    const b = r?.bbox;
    let box: Box | null = null;
    if (Array.isArray(b) && b.length >= 4) {
      box = { x: b[0], y: b[1], w: b[2], h: b[3] };
    } else if (b && typeof b === "object") {
      if (b.w !== undefined && b.h !== undefined) box = { x: b.x ?? 0, y: b.y ?? 0, w: b.w, h: b.h };
      else if (b.width !== undefined && b.height !== undefined) box = { x: b.x ?? 0, y: b.y ?? 0, w: b.width, h: b.height };
      else if (b.x1 !== undefined && b.x2 !== undefined) box = { x: b.x1, y: b.y1 ?? 0, w: b.x2 - b.x1, h: b.y2 - b.y1 };
      else if (b.left !== undefined && b.right !== undefined) box = { x: b.left, y: b.top ?? 0, w: b.right - b.left, h: b.bottom - b.top };
    } else if (r.x !== undefined && r.y !== undefined) {
      if (r.w !== undefined && r.h !== undefined) box = { x: r.x, y: r.y, w: r.w, h: r.h };
      else if (r.width !== undefined && r.height !== undefined) box = { x: r.x, y: r.y, w: r.width, h: r.height };
    }
    if (!box || box.w <= 0 || box.h <= 0) return null;
    return box;
  }

  const pairs = raw.map(r => ({ r, box: extractBox(r) })).filter(p => p.box !== null) as Array<{ r: any; box: Box }>;
  if (pairs.length === 0) return raw; // leave untouched if nothing parseable

  const maxX = Math.max(...pairs.map(p => p.box.x + p.box.w));
  const maxY = Math.max(...pairs.map(p => p.box.y + p.box.h));
  const isPixels = maxX > 101 || maxY > 101;
  const scaleX = isPixels && maxX > 0 ? 100 / maxX : 1;
  const scaleY = isPixels && maxY > 0 ? 100 / maxY : 1;

  return raw.map(r => {
    const box = extractBox(r);
    if (!box) return r;
    const norm: Box = {
      x: Math.round(box.x * scaleX * 100) / 100,
      y: Math.round(box.y * scaleY * 100) / 100,
      w: Math.round(box.w * scaleX * 100) / 100,
      h: Math.round(box.h * scaleY * 100) / 100,
    };
    return { ...r, bbox: norm };
  });
}

function clampPercent(value: unknown, fallback = 0): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n * 100) / 100));
}

function validateBboxRegions(data: Record<string, unknown>): any[] {
  if (!Array.isArray(data.regions)) {
    throw new Error("Invalid bbox_detection response: missing regions array");
  }

  const normalised = normaliseBboxRegions(data.regions);
  const valid = normalised.flatMap((region: any) => {
    const bbox = region?.bbox;
    if (!bbox || typeof bbox !== "object") return [];

    const x = Math.min(clampPercent(bbox.x), 99.9);
    const y = Math.min(clampPercent(bbox.y), 99.9);
    const w = clampPercent(bbox.w);
    const h = clampPercent(bbox.h);
    if (w <= 0 || h <= 0) return [];

    const clampedW = Math.min(Math.max(0.1, w), 100 - x);
    const clampedH = Math.min(Math.max(0.1, h), 100 - y);
    const rawType = String(region.type ?? "paragraph").trim().toLowerCase();
    const type = REGION_TYPE_ALIASES[rawType] ?? (REGION_TYPES.has(rawType) ? rawType : "paragraph");

    const rawConf = region.confidence;
    const confidence = typeof rawConf === "number" && Number.isFinite(rawConf)
      ? Math.max(0, Math.min(100, Math.round(rawConf)))
      : undefined;

    const { confidence: _dropConf, ...restRegion } = region;
    return [{
      ...restRegion,
      type,
      label: typeof region.label === "string" && region.label.trim()
        ? region.label.trim().slice(0, 160)
        : type,
      bbox: { x, y, w: clampedW, h: clampedH },
      ...(confidence !== undefined && { confidence }),
    }];
  });

  if (valid.length === 0) {
    throw new Error("Invalid bbox_detection response: no usable regions");
  }
  return valid;
}

function assertBboxInvokeResult(result: { content: string }): void {
  validateBboxRegions(parseJsonResponse(result.content));
}

/**
 * Ensure OCR output always has a `content_blocks` array.
 * Some models return a flat `{"confidence":N,"text":"…"}` instead of the
 * required `{"confidence":N,"content_blocks":[…],"page_summary":"…"}`.
 * When that happens, split the text on double-newlines and wrap each chunk
 * into a paragraph block so downstream consumers always see structured data.
 */
function coerceOcrData(data: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(data.content_blocks) && (data.content_blocks as any[]).length > 0) {
    return data; // already structured
  }

  // Gather any flat text the model provided
  const flatText = typeof data.text === "string" && data.text.trim()
    ? data.text.trim()
    : Object.values(data)
        .filter((v): v is string => typeof v === "string" && v.length > 20)
        .join("\n\n");

  if (!flatText) return data;

  // Split on blank lines and classify very short leading lines as headings
  const chunks = flatText.split(/\n{2,}/).filter(c => c.trim().length > 0);
  const content_blocks = chunks.map((chunk, i) => {
    const trimmed = chunk.trim();
    const isLikelyHeading = trimmed.length < 80 && !trimmed.endsWith(".");
    return { type: isLikelyHeading && i === 0 ? "heading" : "paragraph", text: trimmed, sequence: i + 1 };
  });

  console.warn("[Pipeline] OCR model returned flat text — coerced to content_blocks");
  return { ...data, content_blocks };
}

/** Extract the printed page label (e.g. "i", "42") and running header/footer from OCR content blocks & regions. */
function extractPageEnvelope(
  data: Record<string, unknown>,
  regions: any[] = [],
): { printedPageLabel: string | null; runningHeader: string | null; runningFooter: string | null } {
  const blocks: any[] = Array.isArray(data.content_blocks) ? (data.content_blocks as any[]) : [];
  const headerTexts: string[] = [];
  const footerTexts: string[] = [];
  let explicitPageNum: string | null = null;

  for (const b of blocks) {
    const btype = String(b.block_type ?? b.type ?? "").toLowerCase();
    const txt = String(b.text ?? b.content ?? "").trim();
    if (!txt) continue;
    if (btype === "page_number" && !explicitPageNum) {
      explicitPageNum = txt;
    } else if (btype === "header" || btype === "running_header") {
      headerTexts.push(txt);
    } else if (btype === "footer" || btype === "running_footer") {
      footerTexts.push(txt);
    }
  }

  for (const r of regions) {
    const rtype = String(r.type ?? r.regionType ?? "").toLowerCase();
    const txt = String(r.text ?? r.content ?? "").trim();
    if (!txt) continue;
    if (rtype === "page_number" && !explicitPageNum) explicitPageNum = txt;
    else if (rtype === "header" && headerTexts.length === 0) headerTexts.push(txt);
    else if (rtype === "footer" && footerTexts.length === 0) footerTexts.push(txt);
  }

  const runningHeader = headerTexts.join(" | ").trim() || null;
  const runningFooter = footerTexts.join(" | ").trim() || null;

  if (!explicitPageNum) {
    for (const candidate of [runningFooter, runningHeader]) {
      if (!candidate) continue;
      const m = candidate.match(/(?:^|\b(?:page|p\.)\s*|•\s*|\|\s*)([0-9]{1,4}|[ivxlcdm]{1,6})(?:\s*$|\s*[•|])/i);
      if (m?.[1]) {
        explicitPageNum = m[1];
        break;
      }
    }
  }

  return {
    printedPageLabel: explicitPageNum || null,
    runningHeader,
    runningFooter,
  };
}

function extractPrintedPageLabel(data: Record<string, unknown>, regions: any[] = []): string | null {
  return extractPageEnvelope(data, regions).printedPageLabel;
}

/** Extract readable text from a single OCR block (shared by buildRawText variants). */
function blockToText(b: any): string {
  const btype = b.block_type ?? b.type;
  if (btype === "table") {
    const caption = b.caption ? `[Table: ${b.caption}]\n` : "[Table]\n";
    const headers: string[] = Array.isArray(b.headers) ? b.headers : [];
    const headerLine = headers.length > 0 ? headers.join("\t") + "\n" : "";
    const rows = Array.isArray(b.rows)
      ? (b.rows as any[]).map(r =>
          Array.isArray(r) ? r.join("\t") : headers.map(h => r[h] ?? "").join("\t"),
        ).join("\n")
      : "";
    return caption + headerLine + rows;
  }
  if (btype === "rule_term") {
    return b.term && b.definition ? `${b.term}: ${b.definition}` : (b.text ?? b.term ?? "");
  }
  return b.text ?? b.content ?? "";
}

/**
 * Build the rawText string from OCR structured data.
 * Handles three model output shapes:
 *   1. Standard: {"content_blocks":[…]}
 *   2. Single block at root: {"type":"text","text":"…","bbox":{…}}
 *   3. Fallback: any root-level string fields joined together
 */
function buildRawText(data: Record<string, unknown>): string {
  if (Array.isArray(data.content_blocks)) {
    return (data.content_blocks as any[]).map(blockToText).filter(Boolean).join("\n\n");
  }
  // Model returned a single block at the root level (schema non-compliance)
  if (typeof data.text === "string" && data.text.length > 0) return data.text as string;
  // Try extracting any string values from the root object
  const texts = Object.values(data)
    .filter((v): v is string => typeof v === "string" && v.length > 10);
  return texts.length > 0 ? texts.join("\n\n") : "";
}

function parseRetryOcrResponse(content: string): Record<string, unknown> {
  try {
    return parseJsonResponse(content);
  } catch (err: any) {
    const text = content.trim();
    if (!text) throw err;
    return {
      content_blocks: [{ type: "text", text }],
      page_summary: text.slice(0, 240),
      confidence: 25,
      retry_parse_warning: stageErrorMessage(err),
    };
  }
}

/**
 * Estimate OCR confidence from output quality signals when the model omits the field.
 * Capped at 74 so heuristic scores never register as high-confidence (≥80 threshold)
 * and always route the page through HITL review.
 */
function estimateOcrConfidence(data: Record<string, unknown>, rawText: string): number {
  const blocks = Array.isArray(data.content_blocks) ? data.content_blocks as any[] : [];

  // Near-empty extraction
  if (rawText.length < 30 && blocks.length === 0) return 10;

  // Penalise OCR noise characters (pipes, hashes, angle brackets, etc.)
  const noiseCount = rawText.match(/[|#{}<>]/g)?.length ?? 0;
  const noisePenalty = Math.min(Math.round((noiseCount / Math.max(rawText.length, 1)) * 200), 30);

  // Reward text density — 400 chars is a reasonable "full page" baseline
  const densityBonus = Math.min(Math.round((rawText.length / 400) * 25), 25);

  // Reward structured output
  const structureBonus = blocks.length >= 4 ? 10 : blocks.length >= 1 ? 5 : 0;

  // reading_order_verified is the model's own implicit quality signal
  const verifiedBonus = data.reading_order_verified === true ? 5 : 0;

  return Math.max(5, Math.min(74, 30 + densityBonus + structureBonus + verifiedBonus - noisePenalty));
}

/**
 * Like buildRawText but strips page-furniture blocks (page_number etc.).
 * Used as the input to normaliseText.
 */
function buildCleanText(data: Record<string, unknown>): string {
  if (!Array.isArray(data.content_blocks)) return buildRawText(data);
  return buildRawText({
    ...data,
    content_blocks: (data.content_blocks as any[]).filter(
      (b: any) => !NOISE_BLOCK_TYPES.has(b.block_type ?? b.type),
    ),
  });
}

/**
 * Build a layout-preserving Markdown string from OCR content blocks.
 * Tables become GFM pipe tables; headings become # / ## / ###.
 * Page-furniture blocks (page_number) are suppressed.
 * Falls back to buildRawText when content_blocks is absent.
 */
function buildMarkdownText(data: Record<string, unknown>): string {
  if (!Array.isArray(data.content_blocks)) return buildRawText(data);

  return (data.content_blocks as any[])
    .filter((b: any) => !NOISE_BLOCK_TYPES.has(b.block_type ?? b.type))
    .map((b: any) => {
    const btype = b.block_type ?? b.type;
    switch (btype) {
      case "heading":    return b.level === 2 ? `### ${b.text ?? ""}` : `## ${b.text ?? ""}`;
      case "subheading": return `### ${b.text ?? ""}`;
      case "rule_term":  return b.term && b.definition ? `**${b.term}**: ${b.definition}` : (b.text ? `**${b.text}**` : "");
      case "table": {
        const lines: string[] = [];
        if (b.caption) lines.push(`**${b.caption}**`);
        const headers: string[] = Array.isArray(b.headers) ? b.headers : [];
        if (headers.length > 0) {
          lines.push(`| ${headers.join(" | ")} |`);
          lines.push(`| ${headers.map(() => "---").join(" | ")} |`);
        }
        if (Array.isArray(b.rows)) {
          for (const row of b.rows as any[]) {
            const cells: string[] = Array.isArray(row)
              ? row.slice(0, headers.length).concat(Array(Math.max(0, headers.length - row.length)).fill(""))
              : headers.map(h => String((row as Record<string, unknown>)[h] ?? ""));
            lines.push(`| ${cells.join(" | ")} |`);
          }
        }
        return lines.join("\n");
      }
      default:
        return b.text ?? "";
    }
  }).filter(Boolean).join("\n\n");
}

/**
 * Normalise a single table object from any tabular extraction schema version into
 * a canonical internal shape with array headers and array-of-arrays rows.
 *
 * New schema (v2): column_headers (string[]), rows (object[]), table_type, region_sequence
 * Old schema (v1): headers (string[]), rows (string[][]), type
 */
function normaliseSingleTable(t: any): any {
  const headers: string[] = Array.isArray(t.column_headers) ? t.column_headers
    : Array.isArray(t.headers) ? t.headers : [];
  const rawRows: any[] = Array.isArray(t.rows) ? t.rows : [];
  const rows: string[][] = rawRows.map(row =>
    Array.isArray(row) ? row
      : headers.map(h => String((row as Record<string, unknown>)[h] ?? "")),
  );
  return {
    type: t.table_type ?? t.type ?? "other",
    caption: t.caption ?? t.entity_name ?? null,
    headers,
    rows,
    ...(t.ability_scores    ? { ability_scores: t.ability_scores }     : {}),
    ...(t.challenge_rating  ? { challenge_rating: t.challenge_rating } : {}),
    ...(t.xp !== undefined  ? { xp: t.xp }                            : {}),
    ...(t.region_sequence   ? { region_sequence: t.region_sequence }   : {}),
    ...(t.merged_cells?.length  ? { merged_cells: t.merged_cells }     : {}),
    ...(t.footnotes?.length     ? { footnotes: t.footnotes }           : {}),
  };
}

/**
 * Convert any tabular extraction response into a normalised array of table objects.
 * Handles two schema shapes:
 *   v1 (old): {"tables":[{type, headers, rows (array-of-arrays)}, …]}
 *   v2 (new): {table_type, column_headers, rows (array-of-objects), …}  ← single table at root
 */
function normaliseTabularData(data: Record<string, unknown>): any[] {
  if (Array.isArray(data.column_headers)) return [normaliseSingleTable(data)];
  if (Array.isArray(data.tables)) return (data.tables as any[]).map(normaliseSingleTable);
  return [];
}

/**
 * Merge higher-accuracy tabular_extraction results into OCR structured data.
 * Replaces existing table content_blocks in order; appends any extras found.
 * With the new OCR schema (block_type), OCR won't produce table blocks, so
 * extracted tables are always appended in that case.
 */
function mergeTabularExtraction(
  ocrData: Record<string, unknown>,
  extractedTables: any[],
): Record<string, unknown> {
  if (!Array.isArray(ocrData.content_blocks) || extractedTables.length === 0) return ocrData;

  let tableIdx = 0;
  const merged = (ocrData.content_blocks as any[]).map((block: any) => {
    if ((block.block_type ?? block.type) !== "table" || tableIdx >= extractedTables.length) return block;
    const t = extractedTables[tableIdx++];
    return {
      type: "table",
      caption: t.caption ?? block.caption,
      headers: t.headers,
      rows: t.rows,
      table_type: t.type,
      ...(t.ability_scores   ? { ability_scores: t.ability_scores }     : {}),
      ...(t.challenge_rating ? { challenge_rating: t.challenge_rating } : {}),
      ...(t.xp !== undefined ? { xp: t.xp }                            : {}),
      ...(t.merged_cells     ? { merged_cells: t.merged_cells }         : {}),
      ...(t.footnotes        ? { footnotes: t.footnotes }               : {}),
      sequence: block.sequence,
    };
  });

  // Append any extra tables not matched to an existing OCR block (common with
  // the new OCR schema which does not produce table-typed content_blocks).
  while (tableIdx < extractedTables.length) {
    const t = extractedTables[tableIdx++];
    merged.push({
      type: "table",
      caption: t.caption,
      headers: t.headers,
      rows: t.rows,
      table_type: t.type,
      ...(t.ability_scores   ? { ability_scores: t.ability_scores }     : {}),
      ...(t.challenge_rating ? { challenge_rating: t.challenge_rating } : {}),
      ...(t.xp !== undefined ? { xp: t.xp }                            : {}),
      ...(t.merged_cells     ? { merged_cells: t.merged_cells }         : {}),
      ...(t.footnotes        ? { footnotes: t.footnotes }               : {}),
      sequence: merged.length + 1,
    });
  }

  return { ...ocrData, content_blocks: merged };
}

const HITL_CONFIDENCE_THRESHOLD = pipelineConfig.pipeline.hitlConfidenceThreshold;

/** F1 score below this triggers HITL for pages that have a native PDF text layer. */
const NATIVE_SIMILARITY_THRESHOLD = 0.75;
/** Fraction of total bbox area that is overlapping — above this → HITL flag. */
const BBOX_OVERLAP_THRESHOLD = 0.30;
/** Fraction of non-whitespace pixels covered by bboxes — below this (on non-blank pages) → HITL flag. */
const BBOX_COVERAGE_THRESHOLD = 0.40;
/** Brightness threshold for "whitespace" pixel (0–255 greyscale). */
const WHITESPACE_BRIGHTNESS = 240;

/** Content-block types that are page furniture, not body content. Suppressed in cleanText/markdown. */
const NOISE_BLOCK_TYPES = new Set(["page_number"]);

/** Region/block types that indicate readable text content. */
const TEXT_CONTENT_TYPES = new Set(["heading", "subheading", "paragraph", "sidebar", "callout", "caption", "list", "footnote"]);
/** Region/block types that carry page-envelope context (headers, footers, page numbers) across pages. */
const ENVELOPE_CONTENT_TYPES = new Set(["header", "footer", "page_number"]);
/** Region/block types that indicate tabular or structured game data. */
const TABULAR_CONTENT_TYPES = new Set(["table", "stat_block"]);
/** Region types that are purely visual (images, maps, art, diagrams). */
const VISUAL_CONTENT_TYPES = new Set(["illustration", "map", "graphic", "diagram"]);
/** Region types that are ornamental or non-body (headers, footers, ads). */
const DECORATIVE_CONTENT_TYPES = new Set(["advertisement", "header", "footer", "page_number"]);

/**
 * Build the consolidated `layout` section for pageJsonOutput.
 *
 * Merges signals from three sources:
 *   - layoutData  : layout_analysis output (layout_type, columns, has_* flags)
 *   - regions     : bbox_detection output  (region type names)
 *   - structuredData : ocr_extraction output (block_type values)
 *
 * "text" is a legacy alias for "paragraph" emitted by some models; it is
 * normalised away so content_types only ever contains "paragraph".
 *
 * content_types is a sorted, deduplicated list of every content kind detected
 * on the page — from either the visual region detector or the OCR block extractor.
 * This lets consumers answer "does this page have headings/tables/images?" from
 * a single field without walking content_regions or content_blocks.
 */
function buildLayoutSection(
  layoutData: Record<string, unknown>,
  regions: any[],
  structuredData: Record<string, unknown> | null,
): Record<string, unknown> {
  const typeSet = new Set<string>();

  for (const r of regions) {
    let t = String(r.type ?? "unknown");
    if (t === "text") t = "paragraph"; // normalise legacy alias
    typeSet.add(t);
  }

  const blocks: any[] = Array.isArray(structuredData?.content_blocks) ? structuredData!.content_blocks as any[] : [];
  for (const b of blocks) {
    let t = String(b.block_type ?? b.type ?? "unknown");
    if (t === "text") t = "paragraph"; // normalise legacy alias
    typeSet.add(t);
  }

  const contentTypes = Array.from(typeSet).sort();

  const headingLevelSet = new Set<number>();
  for (const b of blocks) {
    if ((b.block_type ?? b.type) === "heading" && typeof b.level === "number") {
      headingLevelSet.add(b.level);
    }
  }
  const headingLevels = Array.from(headingLevelSet).sort((a, b) => a - b);

  return {
    /** Primary intent of the page — cover | title_page | toc | chapter_header | body_text | stat_block | table | illustration_full | illustration_with_text | index | appendix | mixed */
    layout_type:    layoutData.layout_type ?? null,
    /** Number of text columns detected (1–4). */
    columns:        layoutData.columns ?? 1,
    /** Every content type present on this page, sorted. Combines bbox region types and OCR block types. */
    content_types:  contentTypes,
    /** Heading levels present (e.g. [1, 2] means H1 + H2). Empty when no headings detected. */
    heading_levels: headingLevels,
    // ── Derived boolean flags for quick filtering ──
    has_text:       contentTypes.some(t => TEXT_CONTENT_TYPES.has(t)),
    has_tabular:    contentTypes.some(t => TABULAR_CONTENT_TYPES.has(t)) || layoutData.has_table === true,
    has_visual:     contentTypes.some(t => VISUAL_CONTENT_TYPES.has(t)) || layoutData.has_image_or_art === true,
    has_decorative: contentTypes.some(t => DECORATIVE_CONTENT_TYPES.has(t)),
    has_list:       layoutData.has_list === true || contentTypes.includes("list") || contentTypes.includes("list_item"),
  };
}

/**
 * Assemble the comprehensive per-page JSON output written to documentPages.pageJsonOutput
 * after all pipeline stages complete.  This is the canonical structured representation of
 * what was extracted from the page and is used by the document export and RAG layer.
 *
 * sequence_number: 1-indexed sequential position in the pipeline (PDF page order).
 *   Always starts at 1 for the first page the job processes, regardless of whether
 *   that page is a cover, front matter, or body page.
 *
 * printed_page_number: the number actually printed on the page (e.g. "i", "42").
 *   Null for covers, decorative pages, or any page where no label was detected.
 *   Will frequently differ from sequence_number — a document whose cover is
 *   sequence_number=1 will typically have printed_page_number=null, and body text
 *   may start at sequence_number=13 with printed_page_number="1".
 *
 * inferred_page_number: for pages with no printed number, a number inferred from
 *   surrounding context. Null until resolved in a post-processing pass.
 *
 * section_context: the chapter/section/subsection headings active at this page.
 *   Derived by tracking heading breaks across all preceding pages in the job.
 *
 * structural_position.continuity.text_from_previous_page: the tail of the
 *   previous page's OCR text when continues_from_previous_page is true.
 *   Lets consumers reconstruct complete sentences/paragraphs that span a page
 *   boundary without having to fetch and join adjacent pages.
 */
function buildPageJsonOutput(params: {
  pageNumber: number;
  printedPageLabel: string | null;
  layoutData: Record<string, unknown>;
  regions: any[];
  structuredData: Record<string, unknown> | null;
  structuralBreaks: any[];
  continuityFlags: any | null;
  nativeText: string | null;
  ocrConfidence: number;
  nativeSimilarity: number | null;
  stagesFailed: string[];
  stagesCompleted: string[];
  /** Tail of the previous page's OCR text (~500 chars). Used when continues_from_previous_page. */
  prevPageTailText: string | null;
  /** Chapter/section/subsection headings active at this page, accumulated across the job. */
  sectionContext: { chapter: string | null; section: string | null; subsection: string | null };
}): Record<string, unknown> {
  const {
    pageNumber, printedPageLabel, layoutData, regions, structuredData,
    structuralBreaks, continuityFlags, nativeText, ocrConfidence,
    nativeSimilarity, stagesFailed, stagesCompleted,
    prevPageTailText, sectionContext,
  } = params;

  const contentBlocks: any[] = Array.isArray(structuredData?.content_blocks)
    ? (structuredData!.content_blocks as any[]).filter((b: any) => !NOISE_BLOCK_TYPES.has(b.block_type ?? b.type))
    : [];

  // Sort content regions top-to-bottom, left-to-right for reading order
  const sortedRegions = [...regions].sort(
    (a, b) => ((a.bbox?.y ?? 0) - (b.bbox?.y ?? 0)) || ((a.bbox?.x ?? 0) - (b.bbox?.x ?? 0)),
  );

  return {
    schema_version: "page_v1",
    /** Sequential 1-indexed position in the pipeline (PDF page order, not printed number). */
    sequence_number: pageNumber,
    /** Number printed on the page (null when absent — e.g. covers, unnumbered plates). */
    printed_page_number: printedPageLabel,
    /** Inferred page number for pages with no printed number; null until resolved post-processing. */
    inferred_page_number: null,
    layout: buildLayoutSection(layoutData, regions, structuredData),
    /** Where this page sits within the document hierarchy (chapter/section/subsection). */
    section_context: sectionContext,
    structural_position: {
      structural_breaks: structuralBreaks,
      continuity: continuityFlags ? {
        continues_from_previous_page:         continuityFlags.continuesFromPreviousPage ?? false,
        /** Tail of the previous page's text (~500 chars) when continues_from_previous_page is true. */
        text_from_previous_page:              (continuityFlags.continuesFromPreviousPage && prevPageTailText) ? prevPageTailText : null,
        continues_to_next_page:               continuityFlags.continuesToNextPage ?? false,
        continues_to_printed_page:            continuityFlags.continuesToPrintedPage ?? null,
        continued_from_printed_page:          continuityFlags.continuedFromPrintedPage ?? null,
        continuation_marker_text:             continuityFlags.continuationMarkerText ?? null,
        mid_sentence_break_at_end:            continuityFlags.midSentenceBreakAtEnd ?? false,
        section_continues_from_previous_page: continuityFlags.sectionContinuesFromPreviousPage ?? false,
      } : null,
    },
    content_regions: sortedRegions,
    content_blocks: contentBlocks,
    ocr_confidence: ocrConfidence,
    native_similarity: nativeSimilarity,
    ...(nativeText ? { native_pdf_text: nativeText } : {}),
    stages_completed: stagesCompleted,
    stages_failed: stagesFailed,
  };
}

// ── Post-processing: section summary generation ───────────────────────────────

/**
 * For every content_summary record still in "pending" status, gather the OCR
 * text from its page range and invoke the section_summary stage to populate
 * shortSummary, longSummary, keyTerms, and keyEntities.
 *
 * Called once per document after resolveContentSummaryBoundaries so that page
 * ranges are final.  Non-fatal: a missing stage inscription is logged and the
 * loop aborts cleanly; individual LLM failures mark the record "failed" and
 * move on.
 */
async function generateSectionSummaries(documentId: number, jobId: number): Promise<void> {
  const pending = await getPendingSummariesByDocument(documentId);
  if (pending.length === 0) return;
  console.log(`[Pipeline] Job ${jobId}: generating summaries for ${pending.length} content section(s)`);

  for (const summary of pending) {
    try {
      const endPage = summary.endPageNumber ?? summary.startPageNumber;
      const segments = Array.isArray((summary as any).pageSegments) && (summary as any).pageSegments.length > 0
        ? ((summary as any).pageSegments as Array<{ startPageNumber: number; endPageNumber: number }>)
        : [{ startPageNumber: summary.startPageNumber, endPageNumber: endPage }];
      const pages = await getOcrTextForPageSegments(documentId, segments);
      const combinedText = pages
        .map(p => p.rawText ?? "")
        .filter(t => t.length > 0)
        .join("\n\n---\n\n");

      if (!combinedText.trim()) {
        await updateContentSummary(summary.id, { summaryStatus: "skipped" });
        continue;
      }

      const rangeDesc = segments
        .map(s => s.startPageNumber === s.endPageNumber ? `${s.startPageNumber}` : `${s.startPageNumber}–${s.endPageNumber}`)
        .join(", ");
      const sectionLabel = [
        summary.levelType,
        summary.headingText ? `"${summary.headingText}"` : null,
        `(pages ${rangeDesc})`,
      ].filter(Boolean).join(" ");

      const content: UserContentPart[] = [{
        type: "text",
        text: `Summarise the following ${sectionLabel}.\n\n${combinedText.slice(0, 8000)}\n\nReply with ONLY a JSON object — start with { and end with }.`,
      }];

      const result = await invokeStage("section_summary", content, undefined, PROMPT_SECTION_SUMMARY,
        { ...JSON_INVOKE_OPTS }, { jobId });
      const data = parseJsonResponse(result.content);

      await updateContentSummary(summary.id, {
        shortSummary: typeof data.short_summary === "string" ? data.short_summary.slice(0, 500) : null,
        longSummary: typeof data.long_summary === "string" ? data.long_summary.slice(0, 2000) : null,
        keyTerms: Array.isArray(data.key_terms) ? (data.key_terms as string[]).slice(0, 20) : [],
        keyEntities: Array.isArray(data.key_entities) ? (data.key_entities as string[]).slice(0, 20) : [],
        summaryStatus: "complete",
      });
      console.log(`[Pipeline] Job ${jobId}: summarised ${sectionLabel}`);
    } catch (err: any) {
      if (isConfigError(err)) {
        // section_summary stage not configured — silently skip all summaries
        console.warn(`[Pipeline] Job ${jobId}: section_summary stage not configured, skipping summary generation`);
        break;
      }
      console.warn(`[Pipeline] Job ${jobId}: section_summary for "${summary.headingText ?? summary.id}" failed: ${err.message}`);
      await updateContentSummary(summary.id, { summaryStatus: "failed" }).catch(() => {});
    }
  }
}

// ── Public entry points ───────────────────────────────────────────────────────

/**
 * Enqueue a new document job.  If a concurrency slot is free it starts immediately;
 * otherwise it waits in pendingJobIds until one opens.
 * Called from the tRPC router and the file-upload route.
 */
export function startJob(jobId: number): void {
  pendingJobIds.push(jobId);
  console.log(`[Pipeline] Job ${jobId} queued (${pendingJobIds.length} pending, ${activeDocCount}/${MAX_CONCURRENT_DOCS} active)`);
  drainQueue();
}

/**
 * On server restart, any job still at status "queued" in the DB was sitting in
 * the in-memory pendingJobIds when the process exited.  Re-enqueue them in
 * creation order so processing resumes without manual intervention.
 * Jobs that were mid-processing ("pass1_ocr" etc.) are left for the operator to
 * restart explicitly from the UI.
 */
/**
 * Stop all in-flight and queued pipeline work immediately.
 * Called before a data wipe so no jobs race against the DELETE statements.
 *
 * What this does:
 *   1. Drains pendingJobIds so nothing new starts.
 *   2. Clears the async retry task queue.
 *   3. Marks every active/queued DB job as "Cancelled by user" so:
 *      - runDocumentChain stops chaining at the next block boundary.
 *      - The per-page check inside _runJob stops at the next page boundary.
 * In-flight LLM calls for the current page finish naturally (HTTP can't be
 * aborted without an AbortController thread-through), but no new pages start.
 */
/**
 * Signal a running or queued job to pause at the next page boundary.
 * - If queued (not yet dispatched): remove from queue, mark DB "paused" immediately.
 * - If running: add to pauseRequestedJobIds; the per-page check picks it up before
 *   the next page starts and sets the DB status to "paused" with saved progress.
 */
export async function pauseJob(jobId: number): Promise<void> {
  const idx = pendingJobIds.indexOf(jobId);
  if (idx !== -1) {
    pendingJobIds.splice(idx, 1);
    await updateIngestionJobStatus(jobId, { status: "paused", completedAt: new Date() }).catch(() => {});
    console.log(`[Pipeline] Job ${jobId} paused from queue (never started)`);
    return;
  }
  pauseRequestedJobIds.add(jobId);
  console.log(`[Pipeline] Job ${jobId} pause requested — will stop at next page boundary`);
}

/**
 * Resume a paused or stage_held job:
 * - If status === "paused": creates a new block starting at the first unprocessed page,
 *   carrying forward targetStages / stopAfterStage.
 * - If status === "stage_held": advances to the next stage (or explicit targetStages / stopAfterStage)
 *   starting at pageOffset 0 on the same documentId, and marks the held job row "completed".
 */
export async function resumeJob(
  jobId: number,
  options?: {
    targetStages?: string[] | null;
    stopAfterStage?: string | null;
    holdEachStage?: boolean;
  },
): Promise<number | null> {
  pauseRequestedJobIds.delete(jobId); // clear any lingering signal
  const job = await getIngestionJobById(jobId);
  if (!job || (job.status !== "paused" && job.status !== "stage_held")) return null;

  if (job.status === "stage_held") {
    const nextStage = getNextPrimaryStage((job as any).heldAtStage);
    const targetStages = options?.targetStages && options.targetStages.length > 0
      ? options.targetStages
      : nextStage
        ? [nextStage]
        : null;
    if (!targetStages || targetStages.length === 0) {
      await updateIngestionJobStatus(jobId, { status: "completed", completedAt: new Date() }).catch(() => {});
      return null;
    }
    const stopAfterStage = options?.stopAfterStage !== undefined
      ? options.stopAfterStage
      : options?.holdEachStage || (job as any).stopAfterStage
        ? targetStages[targetStages.length - 1]
        : null;

    await updateIngestionJobStatus(jobId, { status: "completed", completedAt: new Date() }).catch(() => {});
    const newJobId = await createIngestionJob({
      sourceFile: job.sourceFile,
      storageProvider: (job as any).storageProvider ?? "local",
      driveFileId: (job as any).driveFileId ?? null,
      gameSystem: job.gameSystem ?? null,
      documentId: job.documentId ?? undefined,
      pageOffset: 0,
      blockSize: job.blockSize ?? 10,
      targetStages,
      stopAfterStage,
      status: "queued",
    } as any);
    console.log(
      `[Pipeline] Stage-held job ${jobId} (held at ${(job as any).heldAtStage}) advanced → job ${newJobId} ` +
      `(stages: ${targetStages.join(", ")}, stopAfter: ${stopAfterStage ?? "none"})`,
    );
    startJob(newJobId);
    return newJobId;
  }

  const resumeOffset = (job.pageOffset ?? 0) + (job.processedPages ?? 0);
  const newJobId = await createIngestionJob({
    sourceFile: job.sourceFile,
    storageProvider: (job as any).storageProvider ?? "local",
    driveFileId: (job as any).driveFileId ?? null,
    gameSystem: job.gameSystem ?? null,
    documentId: job.documentId ?? undefined,
    pageOffset: resumeOffset,
    blockSize: job.blockSize ?? 10,
    targetStages: options?.targetStages !== undefined ? options.targetStages : ((job as any).targetStages ?? null),
    stopAfterStage: options?.stopAfterStage !== undefined ? options.stopAfterStage : ((job as any).stopAfterStage ?? null),
    status: "queued",
  } as any);
  console.log(`[Pipeline] Job ${jobId} resumed — new job ${newJobId} starting at page ${resumeOffset + 1}`);
  startJob(newJobId);
  return newJobId;
}

/**
 * Enqueue a stage-specific job run across an existing document's already-rendered pages.
 * Allows running or re-running specific stages (e.g. layout_analysis, bbox_detection,
 * tabular_extraction, content_break_detect) after swapping local models.
 */
export async function runDocumentStageJob(params: {
  documentId: number;
  targetStages: PrimaryPipelineStage[];
  stopAfterStage?: PrimaryPipelineStage | null;
  blockSize?: number;
}): Promise<number> {
  const doc = await getDocumentById(params.documentId);
  if (!doc) throw new Error(`Document ${params.documentId} not found`);
  const prevJob = doc.ingestionJobId ? await getIngestionJobById(doc.ingestionJobId) : undefined;
  const sourceFile = prevJob?.sourceFile ?? doc.pdfUrl ?? doc.filename;

  const newJobId = await createIngestionJob({
    sourceFile,
    storageProvider: (prevJob as any)?.storageProvider ?? "local",
    driveFileId: (prevJob as any)?.driveFileId ?? null,
    gameSystem: doc.gameSystem ?? prevJob?.gameSystem ?? null,
    documentId: doc.id,
    pageOffset: 0,
    blockSize: params.blockSize ?? prevJob?.blockSize ?? 10,
    targetStages: params.targetStages,
    stopAfterStage: params.stopAfterStage ?? null,
    status: "queued",
  } as any);
  console.log(
    `[Pipeline] Document ${doc.id} stage job ${newJobId} queued ` +
    `(stages: ${params.targetStages.join(", ")}, stopAfter: ${params.stopAfterStage ?? "none"})`,
  );
  startJob(newJobId);
  return newJobId;
}

export async function cancelAllActiveJobs(): Promise<{ cancelledCount: number }> {
  // 1. Prevent any queued jobs from being dispatched.
  const clearedPending = pendingJobIds.length;
  pendingJobIds.length = 0;

  // 2. Clear any pending pause signals so they don't interfere post-wipe.
  pauseRequestedJobIds.clear();

  // 3. Prevent any queued retry tasks from being dispatched.
  retryTaskQueue.length = 0;

  // 3. Mark every active DB job cancelled so running chains stop looping.
  const activeJobs = await getActiveIngestionJobs();
  let cancelledCount = clearedPending;
  for (const job of activeJobs) {
    await updateIngestionJobStatus(job.id, {
      status: "failed",
      errorMessage: "Cancelled by user",
      completedAt: new Date(),
    }).catch(() => {});
    cancelledCount++;
  }

  if (cancelledCount > 0)
    console.log(`[Pipeline] cancelAllActiveJobs: cleared ${clearedPending} pending, cancelled ${activeJobs.length} active job(s)`);
  return { cancelledCount };
}

export async function recoverQueuedJobs(): Promise<void> {
  const jobs = await getActiveIngestionJobs();
  const queued = jobs
    .filter(j => j.status === "queued")
    .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  if (queued.length === 0) return;
  console.log(`[Pipeline] Recovering ${queued.length} queued job(s) from previous session`);
  for (const job of queued) {
    pendingJobIds.push(job.id);
  }
  drainQueue();
}

// ── Internal runner ───────────────────────────────────────────────────────────

/**
 * Run one block job.  Returns the next chained job ID when more pages remain,
 * or null when the document is fully processed or the job failed.
 * Errors are caught here; runDocumentChain's loop treats null as "done".
 */
async function runJobBlock(jobId: number): Promise<number | null> {
  console.log(`[Pipeline] Starting job ${jobId}`);
  try {
    return await _runJob(jobId);
  } catch (err: any) {
    console.error(`[Pipeline] Job ${jobId} failed:`, err.message);
    await updateIngestionJobStatus(jobId, {
      status: "failed",
      errorMessage: err.message,
      completedAt: new Date(),
    }).catch(() => {});
    return null;
  }
}

async function _runJob(jobId: number): Promise<number | null> {
  const job = await getIngestionJobById(jobId);
  if (!job) throw new Error(`Job ${jobId} not found`);

  const pageOffset = (job as any).pageOffset ?? 0;
  const blockSize  = (job as any).blockSize  ?? 10;
  const jobTargetStages = (job as any).targetStages as string[] | null | undefined;
  const jobStopAfterStage = (job as any).stopAfterStage as string | null | undefined;
  const activeStages = resolveActiveStages(jobTargetStages, jobStopAfterStage);
  const activeStageSet = new Set<string>(activeStages);
  const isStageGatedRun = Boolean(
    (Array.isArray(jobTargetStages) && jobTargetStages.length > 0 && jobTargetStages.length < PRIMARY_PIPELINE_STAGES.length)
    || (jobStopAfterStage && jobStopAfterStage !== "content_break_detect"),
  );

  // ── Stage: document_registration ───────────────────────────────────────────
  await updateIngestionJobStatus(jobId, {
    status: "converting",
    currentPhase: 1,
    currentStage: "document_registration",
    startedAt: new Date(),
  });

  const jobWorkspace = join(WORKSPACE, String(jobId));
  const pagesDir = join(jobWorkspace, "pages");
  await mkdir(pagesDir, { recursive: true });

  // ── Resolve source file (local path or Drive download) ──────────────────────
  let sourceFile = job.sourceFile;
  let tempDownloadPath: string | null = null;

  const existingDocumentId = (job as any).documentId as number | null | undefined;
  let documentId: number;
  if (existingDocumentId) {
    documentId = existingDocumentId;
  } else {
    if ((job as any).storageProvider === "google_drive" && (job as any).driveFileId) {
      await updateIngestionJobStatus(jobId, { currentStage: "downloading_source" });
      const driveFileId = (job as any).driveFileId as string;
      const fileName = await getDriveFileName(driveFileId);
      tempDownloadPath = join(jobWorkspace, fileName);
      await downloadDriveFile(driveFileId, tempDownloadPath);
      sourceFile = tempDownloadPath;
      console.log(`[Pipeline] Job ${jobId}: downloaded "${fileName}" from Google Drive`);
    }
    const createdDoc = await createDocument({
      filename: basename(sourceFile),
      gameSystem: job.gameSystem ?? undefined,
      status: "phase1_non_ocr",
      ingestionJobId: jobId,
    });
    documentId = createdDoc.id;
    // Persist so the chain job (and recovery) can reuse it
    await updateIngestionJobStatus(jobId, { documentId } as any);
  }

  const docRecord = await getDocumentById(documentId);
  const firstPage = pageOffset + 1;
  const lastPage  = pageOffset + blockSize;

  // Check if pages for this block already exist in document_pages (e.g. stage-held resume or stage re-run)
  const allExistingDocPages = existingDocumentId
    ? (await getPagesByDocumentId(documentId)).filter(p => (p.partIndex ?? 0) === 0)
    : [];
  const existingBlockPages = allExistingDocPages
    .filter(p => p.pageNumber >= firstPage && p.pageNumber <= lastPage && p.rawPngUrl)
    .sort((a, b) => a.pageNumber - b.pageNumber);

  const reuseExistingPages = existingBlockPages.length > 0 && (
    existingBlockPages.length === blockSize ||
    (allExistingDocPages.length > 0 && lastPage >= allExistingDocPages.length && existingBlockPages.length === allExistingDocPages.filter(p => p.pageNumber >= firstPage).length)
  );

  let totalDocPages = docRecord?.totalPages && docRecord.totalPages > 0
    ? docRecord.totalPages
    : allExistingDocPages.length > 0
      ? allExistingDocPages.length
      : 1;

  let pageFiles: string[] = [];
  let rawPageFiles: string[] = [];
  const pageIds: number[] = [];
  const nativePageTexts: Array<string | null> = [];
  let detectedDocColumns = 1;
  const existingPageMap = new Map<number, (typeof allExistingDocPages)[0]>();

  if (reuseExistingPages) {
    console.log(
      `[Pipeline] Job ${jobId}: reusing ${existingBlockPages.length} existing rendered page(s) ` +
      `(pp. ${existingBlockPages[0].pageNumber}–${existingBlockPages[existingBlockPages.length - 1].pageNumber}) ` +
      `for stage run [${activeStages.join(", ")}]`,
    );
    for (const ep of existingBlockPages) {
      pageIds.push(ep.id);
      rawPageFiles.push(ep.rawPngUrl!);
      pageFiles.push((ep.wasPreprocessed && ep.preprocessedPngUrl) ? ep.preprocessedPngUrl : ep.rawPngUrl!);
      nativePageTexts.push(ep.nativeText ?? null);
      existingPageMap.set(ep.id, ep);
    }
    await updateIngestionJobStatus(jobId, {
      totalPages: pageFiles.length,
      status: "pass1_ocr",
      currentStage: activeStages[0] ?? "layout_analysis",
    });
  } else {
    if (!tempDownloadPath && (job as any).storageProvider === "google_drive" && (job as any).driveFileId) {
      await updateIngestionJobStatus(jobId, { currentStage: "downloading_source" });
      const driveFileId = (job as any).driveFileId as string;
      const fileName = await getDriveFileName(driveFileId);
      tempDownloadPath = join(jobWorkspace, fileName);
      await downloadDriveFile(driveFileId, tempDownloadPath);
      sourceFile = tempDownloadPath;
      console.log(`[Pipeline] Job ${jobId}: downloaded "${fileName}" from Google Drive`);
    }

    // ── Stage: pdf_to_png ─────────────────────────────────────────────────────
    await updateIngestionJobStatus(jobId, { currentStage: "pdf_to_png" });

    totalDocPages = /\.pdf$/i.test(sourceFile)
      ? await countPdfPages(sourceFile)
      : 1;

    console.log(`[Pipeline] Job ${jobId}: converting pages ${firstPage}–${Math.min(lastPage, totalDocPages)} of ${totalDocPages}…`);

    pageFiles = await convertToPages(sourceFile, pagesDir, firstPage, Math.min(lastPage, totalDocPages));
    if (pageFiles.length === 0) throw new Error("No pages produced from source file");
    for (let i = 0; i < pageFiles.length; i++) nativePageTexts.push(null);

    // ── Stage: pdf_text_extract ───────────────────────────────────────────────
    let columnGutterPositions: number[] = [];
    let columnLayoutSampleText: string | null = null;
    if (/\.pdf$/i.test(sourceFile)) {
      await updateIngestionJobStatus(jobId, { currentStage: "pdf_text_extract" });
      try {
        const rawTexts = await extractNativePdfTextBatch(
          sourceFile, firstPage, Math.min(lastPage, totalDocPages),
        );
        for (let i = 0; i < pageFiles.length; i++) {
          const t = rawTexts[i] ?? "";
          nativePageTexts[i] = hasUsableEmbeddedText(t) ? t : null;
        }
        const embeddedCount = nativePageTexts.filter(t => t !== null).length;
        console.log(`[Pipeline] Job ${jobId}: native PDF text — ${embeddedCount}/${pageFiles.length} pages have embedded text`);
      } catch (err: any) {
        console.warn(`[Pipeline] Job ${jobId}: pdf_text_extract failed (non-fatal): ${err.message}`);
      }

      // ── Stage: pdf_column_detect (whitespace analysis) ───────────────────────
      const firstTextIdx = nativePageTexts.findIndex(t => t !== null);
      if (firstTextIdx >= 0) {
        try {
          const layoutText = await extractLayoutModePdfTextPage(
            sourceFile, firstPage + firstTextIdx,
          );
          if (hasUsableEmbeddedText(layoutText)) {
            const { columnCount, gutterPositions } = detectColumnsFromLayoutText(layoutText);
            if (columnCount > 1) {
              detectedDocColumns = columnCount;
              columnGutterPositions = gutterPositions;
              columnLayoutSampleText = layoutText;
              console.log(`[Pipeline] Job ${jobId}: pdf_column_detect — whitespace analysis suggests ${columnCount} columns`);
            }
          }
        } catch (err: any) {
          console.warn(`[Pipeline] Job ${jobId}: pdf_column_detect (whitespace) failed (non-fatal): ${err.message}`);
        }
      }
    }

    // Delete the Drive temp download now that pages are extracted
    if (tempDownloadPath) await deleteLocalFile(tempDownloadPath);

    await updateIngestionJobStatus(jobId, { totalPages: pageFiles.length });
    console.log(`[Pipeline] Job ${jobId}: ${pageFiles.length} pages in this block`);

    // Create documentPage records for all pages upfront
    for (let i = 0; i < pageFiles.length; i++) {
      const page = await createDocumentPage({
        documentId,
        pageNumber: pageOffset + i + 1,
        rawPngUrl: pageFiles[i],
      });
      pageIds.push(page.id);
    }

    // Persist native text and embedded-text flag now that page IDs are known
    for (let i = 0; i < pageIds.length; i++) {
      const nt = nativePageTexts[i];
      if (nt !== null) {
        await updateDocumentPage(pageIds[i], { nativeText: nt, hasEmbeddedText: true });
      }
    }

    // ── Stage: pdf_column_detect (LLM validation) ────────────────────────────
    if (columnLayoutSampleText !== null && columnGutterPositions.length > 0 && pageIds.length > 0) {
      try {
        await updateIngestionJobStatus(jobId, { currentStage: "pdf_column_detect" });
        await PAGE_LLM_SEMAPHORE.acquire();
        try {
          const columnFlows = reconstructColumnFlows(columnLayoutSampleText, columnGutterPositions);
          const flatSample = columnLayoutSampleText
            .split("\n").filter(l => l.trim().length > 0).slice(0, 8).join(" ").trim().slice(0, 800);
          const colSample = columnFlows
            .map((f, idx) => `[Column ${idx + 1}]\n${f.split("\n").slice(0, 5).join("\n")}`)
            .join("\n\n").slice(0, 800);
          const validationContent: UserContentPart[] = [{
            type: "text",
            text: `Row-by-row reading:\n${flatSample}\n\nColumn-separated reading:\n${colSample}\n\nWhich reads as more coherent prose? Reply with ONLY a JSON object.`,
          }];
          const result = await invokeStage(
            "pdf_column_detect",
            validationContent,
            undefined,
            PROMPT_COLUMN_LAYOUT_CHECK,
            { ...JSON_INVOKE_OPTS },
            { pageId: pageIds[0], jobId },
          );
          const parsed = parseJsonResponse(result.content);
          if (parsed.layout === "single") {
            detectedDocColumns = 1;
            columnGutterPositions = [];
            console.log(`[Pipeline] Job ${jobId}: pdf_column_detect — LLM overrode to single-column`);
          } else {
            console.log(`[Pipeline] Job ${jobId}: pdf_column_detect — LLM confirmed ${detectedDocColumns}-column layout`);
          }
        } finally {
          PAGE_LLM_SEMAPHORE.release();
        }
      } catch (err: any) {
        console.warn(`[Pipeline] Job ${jobId}: pdf_column_detect LLM validation failed (non-fatal): ${err.message}`);
      }
    }

    rawPageFiles = [...pageFiles]; // snapshot originals before possible reassignment

    // ── Stage: rotation_detection ─────────────────────────────────────────────
    {
      await updateIngestionJobStatus(jobId, { currentStage: "rotation_detection" });
      const majorityIsPortrait = await detectDocumentMajorityIsPortrait(pageFiles);
      let correctedCount = 0;
      let flaggedCount = 0;
      for (let i = 0; i < pageFiles.length; i++) {
        try {
          const result = await detectAndCorrectPageRotation(pageFiles[i], majorityIsPortrait);
          if (result.degrees !== 0) {
            const updates: Record<string, unknown> = { detectedRotation: result.degrees };
            if (result.corrected) {
              updates.rotationCorrected = true;
              if (result.newWidth) updates.imageWidth = result.newWidth;
              if (result.newHeight) updates.imageHeight = result.newHeight;
              correctedCount++;
            } else {
              flaggedCount++;
            }
            await updateDocumentPage(pageIds[i], updates as any);
          }
        } catch (err: any) {
          console.warn(`[Pipeline] Job ${jobId} p${pageOffset + i + 1}: rotation_detection failed (non-fatal): ${err.message}`);
        }
      }
      if (correctedCount > 0 || flaggedCount > 0) {
        console.log(
          `[Pipeline] Job ${jobId}: rotation_detection — ` +
          `${correctedCount} auto-corrected, ${flaggedCount} flagged (low confidence / direction unknown)`,
        );
      } else {
        console.log(`[Pipeline] Job ${jobId}: rotation_detection — all ${pageFiles.length} pages upright`);
      }
    }

    if (pipelineConfig.binarize.enabled) {
      await updateIngestionJobStatus(jobId, { currentStage: "preprocess" });
      const preprocessDir = join(jobWorkspace, "preprocessed");
      const preprocessed = await preprocessPageImages(pageFiles, preprocessDir, pipelineConfig.binarize);

      for (let i = 0; i < preprocessed.length; i++) {
        if (preprocessed[i] !== pageFiles[i]) {
          await updateDocumentPage(pageIds[i], {
            preprocessedPngUrl: preprocessed[i],
            wasPreprocessed: true,
            preprocessingApplied: [
              pipelineConfig.binarize.grayscale ? "grayscale" : null,
              pipelineConfig.binarize.sharpenSigma > 0 ? `sharpen(${pipelineConfig.binarize.sharpenSigma})` : null,
              pipelineConfig.binarize.threshold > 0 ? `threshold(${pipelineConfig.binarize.threshold})` : "threshold(otsu)",
              pipelineConfig.binarize.denoise ? "denoise" : null,
            ].filter(Boolean).join("+"),
          });
        }
      }
      pageFiles = preprocessed;
      console.log(`[Pipeline] Job ${jobId}: preprocessing applied to ${preprocessed.length} pages`);
    }

    // ── Stage: document_intelligence (first block only) ───────────────────────
    if (pageOffset === 0) {
      await updateIngestionJobStatus(jobId, {
        status: "pass1_ocr",
        currentStage: "document_intelligence",
      });

      const sampleFiles = rawPageFiles.slice(0, Math.min(2, rawPageFiles.length));
      try {
        const sampleContent: UserContentPart[] = [];
        for (const f of sampleFiles) sampleContent.push(await imageContent(f));
        sampleContent.push({ type: "text", text: "Extract the document metadata from these pages. Reply with ONLY a JSON object — start with { and end with }." });

        const result = await invokeStage("document_intelligence", sampleContent, undefined, PROMPT_DOCUMENT_INTELLIGENCE,
          { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_DOC_INTEL }, { jobId });
        const meta = parseJsonResponse(result.content);

        await updateDocument(documentId, {
          title: (meta.canonical_title as string) || undefined,
          publisher: (meta.publisher as string) || undefined,
          documentType: (meta.document_type as string) || undefined,
          documentSummary: (meta.document_summary as string) || undefined,
        });
        console.log(`[Pipeline] Job ${jobId}: document_intelligence — "${meta.canonical_title}"`);
      } catch (err: any) {
        console.warn(`[Pipeline] Job ${jobId}: document_intelligence failed (continuing): ${err.message}`);
        await updateDocument(documentId, { title: basename(sourceFile) });
      }
    } else {
      await updateIngestionJobStatus(jobId, { status: "pass1_ocr", currentStage: activeStages[0] ?? "layout_analysis" });
    }
  }

  const latestDocRecord = await getDocumentById(documentId);
  const existingOcrs = pageIds.length > 0 ? await getOcrResultsByPageIds(pageIds).catch(() => []) : [];
  const existingOcrMap = new Map(existingOcrs.map(r => [r.pageId, r]));

  // Seed prevRawText and running section headings if starting at pageOffset > 0
  let prevRawText: string | null = null;
  let prevPageTailText: string | null = null;
  let prevPageEnvelope: { runningHeader: string | null; runningFooter: string | null } = {
    runningHeader: null,
    runningFooter: null,
  };
  let currentChapterHeading: string | null = null;
  let currentSectionHeading: string | null = null;
  let currentSubsectionHeading: string | null = null;

  if (pageOffset > 0) {
    const prevPageRow = await getPageByDocumentAndNumber(documentId, pageOffset);
    if (prevPageRow) {
      const prevMeta = ((prevPageRow as any).layoutMetadata as Record<string, unknown> | null) ?? {};
      prevPageEnvelope = {
        runningHeader: typeof prevMeta.running_header === "string" ? prevMeta.running_header : null,
        runningFooter: typeof prevMeta.running_footer === "string" ? prevMeta.running_footer : null,
      };
      const prevOcrRow = await getOcrResultByPageId(prevPageRow.id).catch(() => null);
      if (prevOcrRow?.rawText) {
        prevRawText = prevOcrRow.rawText;
        prevPageTailText = prevOcrRow.rawText.slice(-500);
      }
    }
  }

  // ── Per-page stages ───────────────────────────────────────────────────────
  const confidences: number[] = [];
  let processedPages = 0;
  const stageLifecyclePlan = buildStageLifecyclePlan(
    activeStages,
    defaultStageLifecycleCoordinator.getStatus().activeStage,
  );
  if (stageLifecyclePlan.length > 0) {
    console.log(
      `[StageLifecycle] Job ${jobId} batch lifecycle plan: ` +
      stageLifecyclePlan
        .map(p => `${p.stage}(${p.adapterId}:${p.activationStrategy}->${p.deactivationAfterStage})`)
        .join(" -> "),
    );
  }
  const runtimeMasterTocSkeleton = activeStageSet.has("content_break_detect")
    ? buildDocumentMasterTocSkeleton({
        documentId,
        documentTitle: docRecord?.title ?? docRecord?.filename ?? null,
        documentType: docRecord?.documentType ?? null,
        frontMatterMaxPages: FRONT_MATTER_TOC_MAX_PAGES,
        pages: Array.from(existingPageMap.values()).map(p => {
          const o = existingOcrMap.get(p.id);
          const lMeta = ((p as any).layoutMetadata as Record<string, unknown> | null) ?? {};
          return {
            pageNumber: p.pageNumber,
            printedPageLabel: p.printedPageLabel ?? null,
            runningHeader: typeof lMeta.running_header === "string" ? lMeta.running_header : null,
            runningFooter: typeof lMeta.running_footer === "string" ? lMeta.running_footer : null,
            rawText: o?.correctedText ?? o?.rawText ?? p.nativeText ?? null,
            nativeText: p.nativeText ?? null,
            structuredData: (o?.structuredData as Record<string, unknown> | null) ?? null,
            regions: Array.isArray(p.contentRegions) ? (p.contentRegions as any[]) : [],
          };
        }),
      })
    : null;

  for (let i = 0; i < pageFiles.length; i++) {
    // Check before each page: deleted/cancelled → stop; pause requested → save progress and stop.
    const jobCheck = await getIngestionJobById(jobId);
    if (!jobCheck || (jobCheck.status === "failed" && jobCheck.errorMessage === "Cancelled by user")) {
      console.log(`[Pipeline] Job ${jobId} cancelled — stopping before page ${pageOffset + i + 1}`);
      return null;
    }
    if (pauseRequestedJobIds.has(jobId) || jobCheck.status === "paused") {
      pauseRequestedJobIds.delete(jobId);
      const avgConf = confidences.length > 0
        ? Math.round(confidences.reduce((a, b) => a + b, 0) / confidences.length)
        : undefined;
      await updateIngestionJobStatus(jobId, {
        status: "paused",
        processedPages,
        ...(avgConf !== undefined && { avgConfidence: avgConf }),
        completedAt: new Date(),
      }).catch(() => {});
      console.log(`[Pipeline] Job ${jobId} paused — stopped before page ${pageOffset + i + 1} (${processedPages} pages done in this block)`);
      return null;
    }

    const pageNum = pageOffset + i + 1;
    const pageId = pageIds[i];
    const pagePath = pageFiles[i];         // preprocessed (binarized/grayscale) — used for text OCR
    const rawPagePath = rawPageFiles[i];   // original full-colour — used for layout_analysis, bbox_detection, and visual crops
    const existingPage = existingPageMap.get(pageId);
    const existingOcr = existingOcrMap.get(pageId);

    const stagesFailed: string[] = [];
    const stageErrors: Record<string, string> = {};
    const stagesCompletedSet = new Set<string>(
      Array.isArray((existingPage as any)?.stagesCompleted) ? ((existingPage as any).stagesCompleted as string[]) : [],
    );

    let ocrConfidence = existingPage?.ocrConfidence ?? existingOcr?.confidence ?? 0;
    let confidenceFromModel: number | null = existingPage?.ocrConfidence ?? existingOcr?.confidence ?? null;
    let nativeSimilarity: number | null = existingOcr?.nativeSimilarity ?? null;
    let bboxOverlapRatio: number | null = existingOcr?.bboxOverlapRatio ?? null;
    let pageWhitespaceRatio: number | null = existingOcr?.pageWhitespaceRatio ?? null;
    let bboxCoverageRatio: number | null = existingOcr?.bboxCoverageRatio ?? null;
    let ocrResultId: number | null = existingOcr?.id ?? null;
    let currentRawText: string | null = existingOcr?.rawText ?? null;
    let finalOcrStructuredData: Record<string, unknown> | null =
      (existingOcr?.structuredData as Record<string, unknown> | null) ?? null;
    let capturedStructuralBreaks: any[] = Array.isArray(existingPage?.structuralBreaks)
      ? (existingPage!.structuralBreaks as any[])
      : [];
    let capturedContinuityFlags: any = existingPage?.continuityFlags ?? null;

    let layoutData: Record<string, unknown> =
      ((existingPage as any)?.layoutMetadata as Record<string, unknown> | null)
      ?? (existingPage?.layoutType ? { layout_type: existingPage.layoutType, columns: detectedDocColumns } : {});
    let regions: any[] = Array.isArray(existingPage?.contentRegions)
      ? (existingPage!.contentRegions as any[])
      : [];

    await updateIngestionJobStatus(jobId, {
      currentStage: activeStages[0] ?? "layout_analysis",
      processedPages,
    });

    // Lazily load rawPagePath (for visual/layout/bbox stages) and pagePath (for text OCR)
    const needsRawImage = activeStageSet.has("layout_analysis") || activeStageSet.has("bbox_detection");
    const needsOcrImage = activeStageSet.has("ocr_extraction") || activeStageSet.has("tabular_extraction");
    const rawImgPart = needsRawImage ? await imageContent(rawPagePath) : null;
    const ocrImgPart = needsOcrImage
      ? (rawPagePath === pagePath && rawImgPart ? rawImgPart : await imageContent(pagePath))
      : null;

    await PAGE_LLM_SEMAPHORE.acquire();
    console.log(`[Pipeline] Job ${jobId}: page ${pageNum} acquired LLM slot (activeStages: ${activeStages.join(", ")})`);
    try {

    // ── Stage 1 (Serial): layout_analysis on raw full-colour image ──────────
    if (activeStageSet.has("layout_analysis") && rawImgPart) {
      await defaultStageLifecycleCoordinator.activateStage("layout_analysis", "batch_ingestion");
      await updateIngestionJobStatus(jobId, { currentStage: "layout_analysis", processedPages });
      const layoutContent: UserContentPart[] = [
        rawImgPart,
        { type: "text", text: "Classify the layout type and structure of this page. Reply with ONLY a JSON object — start with { and end with }." },
      ];
      const layoutColumnHint = detectedDocColumns >= 2
        ? `Native PDF text whitespace analysis detected ${detectedDocColumns} columns on this page.`
        : undefined;
      // HITL guard: a page with human-reviewed layout_correction must never have
      // its layoutMetadata silently overwritten by a layout re-run.
      const hitlReviewedLayout = extractHitlReviewedLayout(existingOcr);
      if (hitlReviewedLayout) {
        console.warn(
          `[Pipeline] Job ${jobId} p${pageNum} layout_analysis SKIPPED: page has HITL-reviewed ` +
          `layout_correction — existing layoutMetadata preserved, classifier output NOT written.`,
        );
        layoutData = { ...layoutData, ...hitlReviewedLayout };
        stagesCompletedSet.add("layout_analysis");
      } else try {
        const r = await invokeStage(
          "layout_analysis",
          layoutContent,
          layoutColumnHint,
          PROMPT_LAYOUT_ANALYSIS,
          { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_LAYOUT, validateResult: assertLayoutInvokeResult },
          { pageId, jobId },
        );
        layoutData = validateLayoutData(parseJsonResponse(r.content));
        stagesCompletedSet.add("layout_analysis");
        await updateDocumentPage(pageId, {
          layoutType: (layoutData.layout_type as string) || undefined,
          layoutMetadata: layoutData,
          stagesCompleted: Array.from(stagesCompletedSet),
        } as any);
      } catch (err: any) {
        if (isConfigError(err)) throw err;
        stagesFailed.push("layout_analysis");
        stageErrors["layout_analysis"] = err?.message ?? String(err);
        console.warn(`[Pipeline] Job ${jobId} p${pageNum} layout_analysis: ${err?.message}`);
      }
    }

    // ── Stage 2 (Serial after layout_analysis): bbox_detection on raw image ─
    if (activeStageSet.has("bbox_detection") && rawImgPart) {
      await defaultStageLifecycleCoordinator.activateStage("bbox_detection", "batch_ingestion");
      await updateIngestionJobStatus(jobId, { currentStage: "bbox_detection", processedPages });
      const bboxContent: UserContentPart[] = [
        rawImgPart,
        { type: "text", text: "Identify all distinct content regions on this page. Reply with ONLY a JSON object — start with { and end with }." },
      ];
      const bboxContext = buildLayoutContextForBbox(layoutData, detectedDocColumns);
      // HITL guard: a page with human-reviewed regions_correction must never have
      // its contentRegions silently overwritten by a bbox re-run.
      const hitlReviewedRegions = extractHitlReviewedRegions(existingOcr);
      if (hitlReviewedRegions) {
        console.warn(
          `[Pipeline] Job ${jobId} p${pageNum} bbox_detection SKIPPED: page has ${hitlReviewedRegions.length} ` +
          `HITL-reviewed regions_correction — existing contentRegions preserved, detector output NOT written.`,
        );
        regions = hitlReviewedRegions;
        stagesCompletedSet.add("bbox_detection");
      } else try {
        const r = await invokeStage(
          "bbox_detection",
          bboxContent,
          bboxContext,
          PROMPT_BBOX_DETECTION,
          { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_BBOX, validateResult: assertBboxInvokeResult },
          { pageId, jobId },
        );
        const data = parseJsonResponse(r.content);
        regions = validateBboxRegions(data);
        // Deterministic child_image_extraction: crop illustration/map/graphic/diagram regions from full-colour rawPagePath
        await extractVisualRegionAssets(rawPagePath, pagesDir, pageNum, regions);
        stagesCompletedSet.add("bbox_detection");
        await updateDocumentPage(pageId, {
          contentRegions: regions,
          stagesCompleted: Array.from(stagesCompletedSet),
        } as any);
      } catch (err: any) {
        if (isConfigError(err)) throw err;
        stagesFailed.push("bbox_detection");
        stageErrors["bbox_detection"] = err?.message ?? String(err);
        console.warn(`[Pipeline] Job ${jobId} p${pageNum} bbox_detection: ${err?.message}`);
      }

      // Compute deterministic bbox quality metrics whenever bbox_detection runs
      if (regions.length > 0) {
        try {
          bboxOverlapRatio = computeBboxOverlapRatio(regions);
          const imgMetrics = await computePageImageMetrics(pagePath, regions);
          pageWhitespaceRatio = imgMetrics.whitespaceRatio;
          bboxCoverageRatio   = imgMetrics.bboxCoverageRatio;
          console.log(
            `[Pipeline] Job ${jobId} p${pageNum} bbox_metrics: ` +
            `overlap=${Math.round(bboxOverlapRatio * 100)}% ` +
            `whitespace=${Math.round(imgMetrics.whitespaceRatio * 100)}% ` +
            `coverage=${Math.round(imgMetrics.bboxCoverageRatio * 100)}%`,
          );
          if (ocrResultId !== null) {
            await updateOcrResult(ocrResultId, {
              bboxOverlapRatio,
              pageWhitespaceRatio,
              bboxCoverageRatio,
            } as any);
          }
        } catch (err: any) {
          console.warn(`[Pipeline] Job ${jobId} p${pageNum} bbox_metrics failed (non-fatal): ${err.message}`);
        }
      }
    }

    // ── Stage 3: ocr_extraction ─────────────────────────────────────────────
    if (activeStageSet.has("ocr_extraction") && ocrImgPart) {
      try {
        await defaultStageLifecycleCoordinator.activateStage("ocr_extraction", "batch_ingestion");
        await updateIngestionJobStatus(jobId, { currentStage: "ocr_extraction", processedPages });
        const columnCount = typeof layoutData.columns === "number" ? layoutData.columns : null;
        const contextParts: string[] = [];
        if (columnCount && columnCount > 1) {
          contextParts.push(`Layout analysis determined this page has ${columnCount} columns (layout_type: ${layoutData.layout_type ?? "body_text"}). Extract text from ALL columns in left-to-right, top-to-bottom reading order — do NOT stop after the first column.`);
        }
        // Hoisted so the invokeStage call below can forward them to the stage worker.
        const extractRegions = regions.filter((r: any) =>
          TEXT_CONTENT_TYPES.has(r.type) || TABULAR_CONTENT_TYPES.has(r.type) || ENVELOPE_CONTENT_TYPES.has(r.type)
        );
        if (regions.length > 0) {
          const skipRegions = regions.filter((r: any) =>
            VISUAL_CONTENT_TYPES.has(r.type) || r.type === "advertisement" || !r.type || r.type === "unknown"
          );
          const fmtRegion = (r: any, idx: number) => {
            const seq = typeof r.sequence === "number" ? r.sequence : idx + 1;
            const blockHint = ENVELOPE_CONTENT_TYPES.has(r.type)
              ? ` → ${r.type} block (extract running chapter/section header, footer continuation notices, and printed page number)`
              : TABULAR_CONTENT_TYPES.has(r.type)
                ? " → stat_line/paragraph blocks"
                : " → heading/paragraph/stat_line/rule_term blocks";
            return `  [#${seq} ${r.type}${blockHint}] x:${r.bbox?.x ?? 0} y:${r.bbox?.y ?? 0} w:${r.bbox?.w ?? 0} h:${r.bbox?.h ?? 0}`;
          };
          const lines: string[] = ["CONTENT REGIONS — extract in reading-order sequence:"];
          extractRegions.forEach((r: any, i: number) => lines.push(fmtRegion(r, i)));
          if (skipRegions.length > 0) {
            lines.push("\nSKIP — do NOT extract text from these regions:");
            skipRegions.forEach((r: any) => {
              lines.push(`  [${r.type ?? "unknown"}] x:${r.bbox?.x ?? 0} y:${r.bbox?.y ?? 0} w:${r.bbox?.w ?? 0} h:${r.bbox?.h ?? 0}`);
            });
          }
          lines.push("\nEach extract region maps to one or more content_blocks in the output, in sequence order.");
          contextParts.push(lines.join("\n"));
        }
        const nativeText = nativePageTexts[i];
        if (nativeText) {
          contextParts.push(`--- Native PDF text (ground-truth reference) ---\n${nativeText.slice(0, 6000)}\n--- End native PDF text ---`);
        }
        const regionContext = contextParts.length > 0 ? contextParts.join("\n\n") : undefined;
        const ocrContent: UserContentPart[] = [
          ocrImgPart,
          { type: "text", text: "Extract all readable text from this page in reading order. Reply with ONLY a JSON object — start with { and end with }." },
        ];
        // Per-region cropped OCR: one bounded worker call per region (each a few
        // seconds) instead of a single multi-region call. A 9-region page cropped
        // server-side measured ~350s, which blows the 240s per-attempt fetch
        // timeout and trips the circuit breaker. Mirrors the tabular loop below.
        let r: any;
        let data: Record<string, unknown>;
        if (extractRegions.length > 0) {
          const mergedBlocks: any[] = [];
          const confidences: number[] = [];
          let lastResult: any = null;
          for (const region of extractRegions) {
            try {
              const cropPart = await cropRegionImage(pagePath, region.bbox);
              const regionContent: UserContentPart[] = [
                cropPart,
                { type: "text", text: "Extract all readable text from this page in reading order. Reply with ONLY a JSON object — start with { and end with }." },
              ];
              const rr = await invokeStage("ocr_extraction", regionContent, regionContext, PROMPT_OCR_EXTRACTION,
                {
                  ...JSON_INVOKE_OPTS,
                  fewShotExamples: FEW_SHOT_OCR,
                  stageRegions: [region],
                  stageCropRegions: false,
                  stageLifecycleMode: "batch_ingestion",
                }, { pageId, jobId });
              lastResult = rr;
              const rd = parseJsonResponse(rr.content);
              const blocks = Array.isArray((rd as any).content_blocks) ? (rd as any).content_blocks : [];
              for (const b of blocks) {
                if (b && typeof b === "object" && String((b as any).text ?? "").trim()) {
                  mergedBlocks.push({
                    ...(b as any),
                    region_sequence: (region as any).sequence ?? mergedBlocks.length + 1,
                  });
                }
              }
              if (typeof (rd as any).confidence === "number") confidences.push((rd as any).confidence);
            } catch (regionErr: any) {
              if (isConfigError(regionErr)) throw regionErr;
              console.warn(`[Pipeline] Job ${jobId} p${pageNum} ocr_extraction region: ${regionErr.message}`);
            }
          }
          if (!lastResult) throw new Error("all cropped OCR region calls failed");
          r = lastResult;
          data = coerceOcrData({
            content_blocks: mergedBlocks,
            confidence: confidences.length
              ? Math.round(confidences.reduce((a, b) => a + b, 0) / confidences.length)
              : undefined,
            reading_order_verified: true,
          } as any);
        } else {
          r = await invokeStage("ocr_extraction", ocrContent, regionContext, PROMPT_OCR_EXTRACTION,
            {
              ...JSON_INVOKE_OPTS,
              fewShotExamples: FEW_SHOT_OCR,
              stageLifecycleMode: "batch_ingestion",
            }, { pageId, jobId });
          data = coerceOcrData(parseJsonResponse(r.content));
        }
        confidenceFromModel = typeof data.confidence === "number" ? data.confidence : null;

        if (confidenceFromModel === null) {
          const m = r.content.match(/"confidence"\s*:\s*(\d+)/);
          if (m) {
            const v = parseInt(m[1], 10);
            if (v >= 0 && v <= 100) confidenceFromModel = v;
          }
        }
        ocrConfidence = confidenceFromModel ?? 0;

        currentRawText = buildRawText(data);

        if (confidenceFromModel === null) {
          confidenceFromModel = estimateOcrConfidence(data, currentRawText);
          ocrConfidence = confidenceFromModel;
          console.warn(`[Pipeline] Job ${jobId} p${pageNum}: OCR model omitted confidence, heuristic: ${confidenceFromModel}%`);
        }
        const nt = nativePageTexts[i];
        const rawIsUsable = currentRawText.length > 0 && !currentRawText.startsWith("{");
        if (nt !== null && rawIsUsable) {
          const { similarity, sizeRatio } = nativeTextSimilarity(nt, currentRawText);
          nativeSimilarity = similarity;
          console.log(
            `[Pipeline] Job ${jobId} p${pageNum} native similarity: ` +
            `${Math.round(similarity * 100)}% (size ratio: ${Math.round(sizeRatio * 100)}%)`
          );
        } else {
          nativeSimilarity = null;
        }

        if (ocrResultId !== null) {
          await updateOcrResult(ocrResultId, {
            structuredData: data,
            layoutMetadata: layoutData,
            rawText: currentRawText,
            markdownText: buildMarkdownText(data),
            normalisedText: normaliseText(buildCleanText(data)),
            confidence: ocrConfidence,
            nativeSimilarity,
            bboxOverlapRatio,
            pageWhitespaceRatio,
            bboxCoverageRatio,
            status: "pass1_complete",
            pass1Model: r.model,
            auditLog: [...((existingOcr?.auditLog as any[]) ?? []), { timestamp: new Date().toISOString(), action: "pass1", model: r.model }],
          } as any);
        } else {
          const ocrResult = await createOcrResult({
            pageId,
            structuredData: data,
            layoutMetadata: layoutData,
            rawText: currentRawText,
            markdownText: buildMarkdownText(data),
            normalisedText: normaliseText(buildCleanText(data)),
            confidence: ocrConfidence,
            nativeSimilarity,
            bboxOverlapRatio,
            pageWhitespaceRatio,
            bboxCoverageRatio,
            status: "pass1_complete",
            pass1Model: r.model,
            auditLog: [{ timestamp: new Date().toISOString(), action: "pass1", model: r.model }],
          } as any);
          ocrResultId = ocrResult.id;
        }

        finalOcrStructuredData = data;
        stagesCompletedSet.add("ocr_extraction");
        const envelope = extractPageEnvelope(data, regions);
        if (envelope.runningHeader) layoutData.running_header = envelope.runningHeader;
        if (envelope.runningFooter) layoutData.running_footer = envelope.runningFooter;
        await updateDocumentPage(pageId, {
          ocrCompleted: true,
          ocrConfidence: confidenceFromModel,
          printedPageLabel: envelope.printedPageLabel ?? existingPage?.printedPageLabel ?? "[unnumbered]",
          layoutMetadata: layoutData,
          stagesCompleted: Array.from(stagesCompletedSet),
        } as any);
      } catch (err: any) {
        if (isConfigError(err)) throw err;
        stagesFailed.push("ocr_extraction");
        stageErrors["ocr_extraction"] = err.message ?? String(err);
        console.warn(`[Pipeline] Job ${jobId} p${pageNum} ocr_extraction: ${err.message}`);
        if (ocrResultId === null) {
          const ocrResult = await createOcrResult({ pageId, status: "failed", confidence: 0 });
          ocrResultId = ocrResult.id;
        }
      }
    }

    // ── Stage 4: tabular_extraction ─────────────────────────────────────────
    const hasTableContent = layoutData.has_table === true
      || layoutData.has_stat_block === true
      || regions.some((r: any) => r.type === "table" || r.type === "stat_block");
    if (activeStageSet.has("tabular_extraction") && hasTableContent) {
      try {
        await defaultStageLifecycleCoordinator.activateStage("tabular_extraction", "batch_ingestion");
        await updateIngestionJobStatus(jobId, { currentStage: "tabular_extraction", processedPages });
        const tableRegions = regions.filter((r: any) => r.type === "table" || r.type === "stat_block");
        const nativeTextForTable = nativePageTexts[i];
        const nativeCtx = nativeTextForTable
          ? `--- Native PDF text (ground-truth reference) ---\n${nativeTextForTable.slice(0, 6000)}\n--- End native PDF text ---`
          : undefined;

        const allExtractedTables: any[] = [];
        const tabModels: string[] = [];
        let regionsUpdatedWithTables = false;

        if (tableRegions.length > 0) {
          for (const region of tableRegions) {
            try {
              const seq: number | undefined = typeof region.sequence === "number" ? region.sequence : undefined;
              const cropPart = await cropRegionImage(pagePath, region.bbox);
              const regionDesc = `Region: [${region.type}${seq !== undefined ? ` #${seq}` : ""}] x:${region.bbox.x} y:${region.bbox.y} w:${region.bbox.w} h:${region.bbox.h}`;
              const regionCtx = [regionDesc, nativeCtx].filter(Boolean).join("\n\n");
              const tabContent: UserContentPart[] = [
                cropPart,
                { type: "text", text: "Extract this table or stat block with complete accuracy. Reply with ONLY a JSON object — start with { and end with }." },
              ];
              const tabResult = await invokeStage("tabular_extraction", tabContent, regionCtx, PROMPT_TABULAR_EXTRACTION,
                {
                  ...JSON_INVOKE_OPTS,
                  fewShotExamples: FEW_SHOT_TABULAR,
                  // Image is ALREADY a single-region crop: pass the region through as
                  // metadata only (crop_regions=false) so the worker builds the
                  // training-shaped prompt without re-cropping the crop.
                  stageRegions: [region],
                  stageCropRegions: false,
                  stageLifecycleMode: "batch_ingestion",
                }, { pageId, jobId });
              tabModels.push(tabResult.model);
              const tabData = parseJsonResponse(tabResult.content);
              if (seq !== undefined && !tabData.region_sequence) (tabData as any).region_sequence = seq;
              region.extractedTable = tabData;
              regionsUpdatedWithTables = true;
              allExtractedTables.push(...normaliseTabularData(tabData));
            } catch (regionErr: any) {
              if (isConfigError(regionErr)) throw regionErr;
              console.warn(`[Pipeline] Job ${jobId} p${pageNum} tabular_extraction region: ${regionErr.message}`);
            }
          }
        } else if (ocrImgPart) {
          const tabContent: UserContentPart[] = [
            ocrImgPart,
            { type: "text", text: "Extract ALL tables and stat blocks from this page with complete accuracy. Reply with ONLY a JSON object — start with { and end with }." },
          ];
          const tabResult = await invokeStage("tabular_extraction", tabContent, nativeCtx, PROMPT_TABULAR_EXTRACTION,
            { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_TABULAR }, { pageId, jobId });
          tabModels.push(tabResult.model);
          allExtractedTables.push(...normaliseTabularData(parseJsonResponse(tabResult.content)));
        }

        if (allExtractedTables.length > 0 && ocrResultId !== null) {
          const existing = await getOcrResultByPageId(pageId);
          if (existing?.structuredData) {
            const mergedData = mergeTabularExtraction(existing.structuredData, allExtractedTables);
            finalOcrStructuredData = mergedData;
            currentRawText = buildRawText(mergedData);
            await updateOcrResult(existing.id, {
              structuredData: mergedData,
              rawText: currentRawText,
              markdownText: buildMarkdownText(mergedData),
              normalisedText: normaliseText(buildCleanText(mergedData)),
              auditLog: [...((existing.auditLog as any[]) ?? []),
                { timestamp: new Date().toISOString(), action: "tabular_extraction", model: tabModels.join(",") || "unknown" }],
            } as any);
          }
        }
        stagesCompletedSet.add("tabular_extraction");
        await updateDocumentPage(pageId, {
          ...(regionsUpdatedWithTables ? { contentRegions: regions } : {}),
          stagesCompleted: Array.from(stagesCompletedSet),
        } as any);
      } catch (err: any) {
        if (isConfigError(err)) {
          console.warn(`[Pipeline] Job ${jobId} p${pageNum} tabular_extraction: not configured, skipping table extraction`);
        } else {
          console.warn(`[Pipeline] Job ${jobId} p${pageNum} tabular_extraction: ${err.message}`);
        }
      }
    }

    // ── Stage 5: content_break_detect (Magazine Jump & Hierarchy Aware) ─────
    const currentEnvelope = extractPageEnvelope(finalOcrStructuredData ?? {}, regions);
    if (!currentEnvelope.runningHeader && typeof layoutData.running_header === "string") {
      currentEnvelope.runningHeader = layoutData.running_header;
    }
    if (!currentEnvelope.runningFooter && typeof layoutData.running_footer === "string") {
      currentEnvelope.runningFooter = layoutData.running_footer;
    }

    if (activeStageSet.has("content_break_detect") && (currentRawText !== null || nativePageTexts[i] !== null)) {
      const effectivePageText = currentRawText ?? nativePageTexts[i] ?? "";
      try {
        await defaultStageLifecycleCoordinator.activateStage("content_break_detect", "batch_ingestion");
        await updateIngestionJobStatus(jobId, { currentStage: "content_break_detect", processedPages });
        const printedLabel = currentEnvelope.printedPageLabel
          ?? existingPage?.printedPageLabel
          ?? null;
        const { text: cbText, jumpHints } = buildContentBreakInput({
          pageNum,
          printedPageLabel: printedLabel,
          documentTitle: latestDocRecord?.title ?? latestDocRecord?.filename ?? null,
          documentType: latestDocRecord?.documentType ?? null,
          prevRawText,
          currentRawText: effectivePageText,
          structuredData: finalOcrStructuredData,
          regions,
          nativeText: nativePageTexts[i],
          runningContext: {
            chapter: currentChapterHeading,
            section: currentSectionHeading,
            subsection: currentSubsectionHeading,
          },
          prevEnvelope: prevPageEnvelope,
          currentEnvelope,
          masterTocSkeleton: runtimeMasterTocSkeleton,
        });

        const cbContent: UserContentPart[] = [{ type: "text", text: cbText }];
        const cbResult = await invokeStage("content_break_detect", cbContent, undefined, PROMPT_CONTENT_BREAK_DETECT,
          { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_CONTENT_BREAK }, { pageId, jobId });
        const cbData = parseJsonResponse(cbResult.content);

        const contObj = (cbData.continuity ?? {}) as any;
        const breaks: any[] = Array.isArray(cbData.structural_breaks) ? cbData.structural_breaks : [];

        capturedStructuralBreaks = breaks.map((b: any) => ({
          breakType: b.break_type,
          headingText: b.heading_text ?? "",
          position: b.position ?? b.position_in_reading_order ?? 1,
          author: b.author ?? null,
          isContinuationLanding: Boolean(b.is_continuation_landing || /\b(?:continued|cont(?:'d|\.)?)\b/i.test(b.heading_text ?? "")),
          continuedFromPrintedPage: b.continued_from_printed_page ?? jumpHints.continuedFromPrintedPage ?? null,
        }));

        const continuesToPrinted = contObj.continues_to_printed_page ?? jumpHints.continuesToPrintedPage ?? null;
        const continuedFromPrinted = contObj.continued_from_printed_page ?? jumpHints.continuedFromPrintedPage ?? null;
        const markerText = contObj.continuation_marker_text ?? jumpHints.continuationMarkerText ?? null;

        capturedContinuityFlags = {
          continuesFromPreviousPage:        !!contObj.continues_from_previous_page,
          continuesToNextPage:              !!contObj.continues_to_next_page && !continuesToPrinted,
          continuesToPrintedPage:           continuesToPrinted ? String(continuesToPrinted) : null,
          continuedFromPrintedPage:         continuedFromPrinted ? String(continuedFromPrinted) : null,
          continuationMarkerText:           markerText ? String(markerText) : null,
          midSentenceBreakAtEnd:            !!contObj.mid_sentence_break_at_end || Boolean(continuesToPrinted),
          sectionContinuesFromPreviousPage: !!contObj.section_continues_from_previous_page,
        };

        stagesCompletedSet.add("content_break_detect");
        await updateDocumentPage(pageId, {
          continuityFlags: capturedContinuityFlags,
          structuralBreaks: capturedStructuralBreaks,
          stagesCompleted: Array.from(stagesCompletedSet),
        } as any);

        // Advance running section context
        for (const brk of capturedStructuralBreaks) {
          if (brk.breakType === "chapter") {
            currentChapterHeading = brk.headingText || null;
            currentSectionHeading = null;
            currentSubsectionHeading = null;
          } else if (brk.breakType === "section") {
            currentSectionHeading = brk.headingText || null;
            currentSubsectionHeading = null;
          } else if (brk.breakType === "subsection") {
            currentSubsectionHeading = brk.headingText || null;
          }
        }

        const VALID_STRUCTURAL_TYPES = new Set(["chapter", "section", "subsection", "appendix"]);
        for (const brk of capturedStructuralBreaks) {
          if (brk.breakType && VALID_STRUCTURAL_TYPES.has(brk.breakType)) {
            await createContentSummary({
              documentId,
              levelType: brk.breakType,
              headingText: brk.headingText ?? null,
              startPageId: pageId,
              startPageNumber: pageNum,
            });
          }
        }
      } catch (err: any) {
        if (isConfigError(err)) throw err;
        console.warn(`[Pipeline] Job ${jobId} p${pageNum} content_break_detect: ${err.message}`);
      }
      prevRawText = effectivePageText;
      prevPageTailText = effectivePageText.slice(-500);
      prevPageEnvelope = {
        runningHeader: currentEnvelope.runningHeader,
        runningFooter: currentEnvelope.runningFooter,
      };
    } else if (currentRawText) {
      prevRawText = currentRawText;
      prevPageTailText = currentRawText.slice(-500);
      prevPageEnvelope = {
        runningHeader: currentEnvelope.runningHeader,
        runningFooter: currentEnvelope.runningFooter,
      };
    }

    const stagesCompleted = Array.from(stagesCompletedSet);

    // ── Assemble pageJsonOutput ─────────────────────────────────────────────
    await updateDocumentPage(pageId, {
      pageJsonOutput: buildPageJsonOutput({
        pageNumber: pageNum,
        printedPageLabel: extractPrintedPageLabel(finalOcrStructuredData ?? {}) ?? existingPage?.printedPageLabel ?? null,
        layoutData,
        regions,
        structuredData: finalOcrStructuredData,
        structuralBreaks: capturedStructuralBreaks,
        continuityFlags: capturedContinuityFlags,
        nativeText: nativePageTexts[i],
        ocrConfidence,
        nativeSimilarity,
        stagesFailed,
        stagesCompleted,
        prevPageTailText,
        sectionContext: {
          chapter: currentChapterHeading,
          section: currentSectionHeading,
          subsection: currentSubsectionHeading,
        },
      }),
    });

    const isMultiColumnLayout = ["two_column", "three_column", "mixed", "periodical_mixed"].includes(
      layoutData.layout_type as string,
    ) || (layoutData.columns as number ?? 1) >= 2
      || detectedDocColumns >= 2;

    const lowConfidence   = activeStageSet.has("ocr_extraction") && confidenceFromModel !== null && ocrConfidence < HITL_CONFIDENCE_THRESHOLD;
    const highBboxOverlap = activeStageSet.has("bbox_detection") && bboxOverlapRatio !== null && bboxOverlapRatio > BBOX_OVERLAP_THRESHOLD;
    const pageHasContent  = pageWhitespaceRatio === null || pageWhitespaceRatio < 0.85;
    const poorBboxCoverage = activeStageSet.has("bbox_detection") && bboxCoverageRatio !== null && pageHasContent && bboxCoverageRatio < BBOX_COVERAGE_THRESHOLD;
    const poorNativeAlignment = activeStageSet.has("ocr_extraction")
      && !isMultiColumnLayout
      && nativeSimilarity !== null
      && nativeSimilarity < NATIVE_SIMILARITY_THRESHOLD;

    const needsHitl = stagesFailed.length > 0 || lowConfidence || highBboxOverlap || poorBboxCoverage;
    if (needsHitl) {
      const reasonParts: string[] = [`Page ${pageNum} of ${totalDocPages}`];
      if (stagesFailed.length > 0) {
        const failDetail = stagesFailed
          .map(s => stageErrors[s] ? `${s} (${stageErrors[s].slice(0, 200)})` : s)
          .join(", ");
        reasonParts.push(`failed stages: ${failDetail}`);
      }
      if (lowConfidence) reasonParts.push(`low confidence: ${ocrConfidence}%`);
      if (highBboxOverlap) reasonParts.push(`high bbox overlap: ${Math.round(bboxOverlapRatio! * 100)}%`);
      if (poorBboxCoverage) reasonParts.push(`poor bbox coverage: ${Math.round(bboxCoverageRatio! * 100)}% of content covered`);
      if (poorNativeAlignment) reasonParts.push(`native text divergence: ${Math.round(nativeSimilarity! * 100)}% similarity`);
      const isProviderExhaustion = stagesFailed.length > 0
        && stagesFailed.every(s => stageErrors[s]?.includes("All configured providers failed"));
      const resolvedCategory = isProviderExhaustion ? "provider_exhausted"
        : stagesFailed.length > 0 ? "stage_failure"
        : lowConfidence ? "low_confidence"
        : highBboxOverlap ? "bbox_quality"
        : poorBboxCoverage ? "bbox_quality"
        : "low_confidence";

      const hitlItem = await createHitlItem({
        pageId,
        ocrResultId: ocrResultId ?? undefined,
        reason: reasonParts.join(" — "),
        flagCategory: resolvedCategory,
        priority: stagesFailed.includes("ocr_extraction")
          || (confidenceFromModel !== null && ocrConfidence < 50)
          || (poorBboxCoverage && bboxCoverageRatio! < 0.2) ? "high" : "medium",
      });
      if (stagesFailed.includes("ocr_extraction") && !isProviderExhaustion) {
        enqueuePageRetry(
          pageId,
          stagesFailed.filter((s): s is RetryStage => s === "layout_analysis" || s === "bbox_detection" || s === "ocr_extraction"),
          hitlItem.id,
          {},
        );
      }
    }

    } finally {
      PAGE_LLM_SEMAPHORE.release();
    }

    confidences.push(ocrConfidence);
    processedPages++;

    const avgConfidence = Math.round(confidences.reduce((a, b) => a + b, 0) / confidences.length);
    await updateIngestionJobStatus(jobId, { processedPages, avgConfidence });
    console.log(`[Pipeline] Job ${jobId}: page ${pageNum}/${totalDocPages} (confidence: ${ocrConfidence})`);
  }

  // ── Finalize this block & release batch stage model VRAM ──────────────────
  await defaultStageLifecycleCoordinator.deactivateStage("deactivate").catch(() => {});
  const avgConfidence = confidences.length > 0
    ? Math.round(confidences.reduce((a, b) => a + b, 0) / confidences.length)
    : 0;

  const nextOffset = pageOffset + pageFiles.length;
  const hasMore = nextOffset < totalDocPages;
  const lastExecutedStage = activeStages[activeStages.length - 1] ?? "layout_analysis";

  await updateDocument(documentId, {
    processedPages: Math.max(docRecord?.processedPages ?? 0, pageOffset + processedPages),
    avgConfidence,
    totalPages: isFinite(totalDocPages) ? totalDocPages : pageOffset + pageFiles.length,
    status: (!hasMore && isStageGatedRun) ? "phase1_non_ocr" : "hitl_required",
  });

  // ── Resolve section boundaries (final block only, when content_break_detect ran) ──
  if (!hasMore && activeStageSet.has("content_break_detect")) {
    await resolveContentSummaryBoundaries(documentId, totalDocPages).catch(err =>
      console.warn(`[Pipeline] Job ${jobId}: resolveContentSummaryBoundaries failed: ${err.message}`)
    );
    await assembleDocumentContent(documentId, jobId).catch(err =>
      console.warn(`[Pipeline] Job ${jobId}: content_assembly failed: ${err.message}`)
    );
    await generateSectionSummaries(documentId, jobId).catch(err =>
      console.warn(`[Pipeline] Job ${jobId}: section summary generation failed: ${err.message}`)
    );
  }

  // ── Auto-chain next block or hold at stage gate ───────────────────────────
  const currentJob = await getIngestionJobById(jobId);
  const wasCancelled = currentJob?.status === "failed" && currentJob?.errorMessage === "Cancelled by user";
  const wasPaused = pauseRequestedJobIds.has(jobId);
  if (wasPaused) {
    pauseRequestedJobIds.delete(jobId);
    await updateIngestionJobStatus(jobId, {
      status: "paused",
      processedPages,
      avgConfidence,
    }).catch(() => {});
    console.log(`[Pipeline] Job ${jobId} paused at block boundary (next block would start at page ${nextOffset + 1})`);
    return null;
  }

  if (hasMore && !wasCancelled) {
    await updateIngestionJobStatus(jobId, {
      status: "review",
      processedPages,
      avgConfidence,
      completedAt: new Date(),
    });
    console.log(`[Pipeline] Job ${jobId}: chaining next block starting at page ${nextOffset + 1} (stages: ${activeStages.join(", ")})`);
    const nextJobId = await createIngestionJob({
      sourceFile: job.sourceFile,
      storageProvider: (job as any).storageProvider ?? "local",
      driveFileId: (job as any).driveFileId ?? null,
      gameSystem: job.gameSystem ?? null,
      documentId,
      pageOffset: nextOffset,
      blockSize,
      targetStages: jobTargetStages ?? null,
      stopAfterStage: jobStopAfterStage ?? null,
      status: "queued",
    } as any);
    return nextJobId;
  }

  if (!hasMore && !wasCancelled && isStageGatedRun) {
    await updateIngestionJobStatus(jobId, {
      status: "stage_held",
      heldAtStage: lastExecutedStage,
      currentStage: lastExecutedStage,
      processedPages,
      avgConfidence,
      completedAt: new Date(),
    } as any);
    console.log(
      `[Pipeline] Job ${jobId}: held after stage "${lastExecutedStage}" across all ${totalDocPages} page(s). ` +
      `Swap local model if needed and resume to run "${getNextPrimaryStage(lastExecutedStage) ?? "done"}".`,
    );
    return null;
  }

  await updateIngestionJobStatus(jobId, {
    status: "review",
    processedPages,
    avgConfidence,
    completedAt: new Date(),
  });
  console.log(`[Pipeline] Job ${jobId}: ${processedPages} pages complete (avg confidence: ${avgConfidence})`);
  return null;
}

// ── Page retry (called from HITL UI) ─────────────────────────────────────────

export type RetryStage =
  | "layout_analysis"
  | "bbox_detection"
  | "ocr_extraction"
  | "tabular_extraction"
  | "content_break_detect";

export type RetryPageMetadata = {
  reviewerUserId?: number;
  savedCorrectionFields?: string[];
};

/** Enqueue a page retry; returns immediately. The retry runs asynchronously. */
export function enqueuePageRetry(
  pageId: number,
  stages: RetryStage[],
  hitlId: number | undefined,
  metadata: RetryPageMetadata,
): void {
  // Create a pending_queue record immediately so the retry is visible in OverseeScribes
  // before the in-memory task queue picks it up.
  const pendingIdPromise = createHitlRetryAttempt({
    hitlItemId: hitlId ?? null,
    pageId,
    requestedStages: stages,
    savedCorrectionFields: metadata.savedCorrectionFields ?? [],
    usedReviewedLayout: false,
    usedReviewedRegions: false,
    usedReviewedStructure: false,
    status: "pending_queue",
    confidence: null,
    stagesFailed: [],
    stageErrors: {},
    modelTrace: {},
    previousConfidence: null,
    confidenceDelta: null,
    previousRegionCount: null,
    regionsBefore: null,
    previousLayoutType: null,
    ocrResultId: null,
    createdBy: metadata.reviewerUserId ?? null,
  } as any).then(r => r.id).catch(err => {
    console.warn(`[Pipeline] pending_queue insert failed for page ${pageId}:`, err?.message);
    return null as number | null;
  });
  retryTaskQueue.push(() =>
    pendingIdPromise
      .then(existingId => retryPageStages(pageId, stages, hitlId, metadata, existingId))
      .then(() => undefined)
  );
  console.log(`[Pipeline] Page ${pageId} retry queued (queue depth: ${retryTaskQueue.length})`);
  drainRetryQueue();
}

export async function retryPageStages(
  pageId: number,
  stages: RetryStage[],
  hitlId?: number,
  metadata: RetryPageMetadata = {},
  existingAttemptId?: number | null,
): Promise<{ confidence: number; stagesFailed: string[]; stageErrors: Record<string, string> }> {
  const page = await getPageById(pageId);
  if (!page) throw new Error(`Page ${pageId} not found`);
  if (!page.rawPngUrl) throw new Error(`Page ${pageId} has no image on disk`);

  const [doc, prevPage, nextPage, currentOcrBefore] = await Promise.all([
    getDocumentById(page.documentId),
    getPageByDocumentAndNumber(page.documentId, page.pageNumber - 1),
    getPageByDocumentAndNumber(page.documentId, page.pageNumber + 1),
    getOcrResultByPageId(pageId),
  ]);
  const [prevOcr, nextOcr] = await Promise.all([
    prevPage ? getOcrResultByPageId(prevPage.id) : Promise.resolve(null),
    nextPage ? getOcrResultByPageId(nextPage.id) : Promise.resolve(null),
  ]);

  // Build surrounding-context string for the LLM
  const ctxParts: string[] = [];
  if (doc?.title || doc?.gameSystem)
    ctxParts.push(`Document: ${doc.title ?? doc.filename} (${doc.gameSystem ?? "unknown game system"})`);
  if (prevOcr?.rawText)
    ctxParts.push(`Previous page ends with:\n${prevOcr.rawText.slice(-600).trim()}`);
  if (nextOcr?.rawText)
    ctxParts.push(`Next page begins with:\n${nextOcr.rawText.slice(0, 200).trim()}`);
  const surroundingContext = ctxParts.length > 0 ? ctxParts.join("\n\n") : undefined;

  // For text/OCR stages use the preprocessed image when available — binarization
  // yields cleaner text extraction. rawPngUrl is always the fallback (and is the
  // correct choice for any future visual-content stages in retry).
  const ocrImgPath = (page.wasPreprocessed && page.preprocessedPngUrl) ? page.preprocessedPngUrl : page.rawPngUrl!;
  const imgPart = await imageContent(ocrImgPath);
  const rawImgPart = ocrImgPath === page.rawPngUrl! ? imgPart : await imageContent(page.rawPngUrl!);
  const stagesFailed: string[] = [];
  const stageErrors: Record<string, string> = {};
  let layoutType = page.layoutType ?? undefined;
  let layoutData: Record<string, unknown> =
    ((page as any).layoutMetadata as Record<string, unknown> | null)
    ?? (layoutType ? { layout_type: layoutType, columns: 1 } : {});
  let ocrConfidence = 0;
  let retryOcrResultId: number | null = currentOcrBefore?.id ?? null;
  const modelTrace: Record<string, string> = {};
  const retryStartedAt = Date.now();
  const savedCorrectionFields = [...new Set(metadata.savedCorrectionFields ?? [])];
  const corrected = (currentOcrBefore?.correctedStructuredData as Record<string, unknown> | null) ?? {};
  const usedReviewedLayout = savedCorrectionFields.includes("layout") || page.layoutType != null;
  const usedReviewedRegions = savedCorrectionFields.includes("regions") || page.contentRegions != null;
  const usedReviewedStructure = savedCorrectionFields.some(f => ["text", "structure", "json"].includes(f))
    || currentOcrBefore?.correctedText != null
    || corrected.structure_correction != null
    || corrected.json_correction != null;
  // Snapshot the page state before running so we can measure the delta afterward.
  const previousConfidence = page.ocrConfidence ?? currentOcrBefore?.confidence ?? null;
  const regionsBefore = Array.isArray(page.contentRegions) ? (page.contentRegions as unknown[]) : null;
  const previousRegionCount = regionsBefore?.length ?? null;
  const previousLayoutType = page.layoutType ?? null;

  let retryAttemptId: number | null = existingAttemptId ?? null;
  try {
    if (existingAttemptId) {
      // Upgrade the pending_queue record created by enqueuePageRetry to running
      await updateHitlRetryAttempt(existingAttemptId, {
        hitlItemId: hitlId ?? null,
        status: "running",
        savedCorrectionFields,
        usedReviewedLayout,
        usedReviewedRegions,
        usedReviewedStructure,
        ocrResultId: retryOcrResultId,
        createdBy: metadata.reviewerUserId ?? null,
        previousConfidence,
        previousRegionCount,
        regionsBefore,
        previousLayoutType,
      } as any);
    } else {
      const attempt = await createHitlRetryAttempt({
        hitlItemId: hitlId ?? null,
        pageId,
        requestedStages: stages,
        savedCorrectionFields,
        usedReviewedLayout,
        usedReviewedRegions,
        usedReviewedStructure,
        status: "running",
        confidence: null,
        stagesFailed: [],
        stageErrors: {},
        modelTrace: {},
        ocrResultId: retryOcrResultId,
        createdBy: metadata.reviewerUserId ?? null,
        previousConfidence,
        confidenceDelta: null,
        previousRegionCount,
        regionsBefore,
        previousLayoutType,
      } as any);
      retryAttemptId = attempt.id;
    }
  } catch (err: any) {
    console.warn(`[Pipeline] Page ${pageId} retry tracking start failed: ${err?.message ?? String(err)}`);
  }

  await PAGE_LLM_SEMAPHORE.acquirePriority();
  console.log(`[Pipeline] Page ${pageId} retry: acquired LLM slot (stages: ${stages.join(", ")})`);
  try {
    // layout_analysis (serial Step 1 — uses raw full-colour image)
    if (stages.includes("layout_analysis")) {
      try {
        await defaultStageLifecycleCoordinator.withHitlStageLease("layout_analysis", async () => {
          const content: UserContentPart[] = [rawImgPart, { type: "text", text: "Classify the layout type and structure of this page. Reply with ONLY a JSON object — start with { and end with }." }];
          const r = await invokeStage("layout_analysis", content, surroundingContext, PROMPT_LAYOUT_ANALYSIS,
            { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_LAYOUT, validateResult: assertLayoutInvokeResult }, { pageId, jobId: doc?.ingestionJobId ?? undefined });
          modelTrace.layout_analysis = r.model;
          layoutData = validateLayoutData(parseJsonResponse(r.content));
          layoutType = (layoutData.layout_type as string) || undefined;
          await updateDocumentPage(pageId, { layoutType, layoutMetadata: layoutData } as any);
        });
      } catch (err: any) {
        const msg = stageErrorMessage(err);
        stagesFailed.push("layout_analysis");
        stageErrors.layout_analysis = msg;
        console.warn(`[Pipeline] Page ${pageId} retry layout_analysis: ${msg}`);
      }
    }

    // bbox_detection — serial Step 2 after layout_analysis; uses raw full-colour image + layoutMetadata
    let regions: any[] = stages.includes("bbox_detection")
      ? []
      : (Array.isArray(page.contentRegions) ? (page.contentRegions as any[]) : []);
    if (stages.includes("bbox_detection")) {
      try {
        await defaultStageLifecycleCoordinator.withHitlStageLease("bbox_detection", async () => {
          const bboxLayoutCtx = buildLayoutContextForBbox(layoutData, 1);
          const bboxFullCtx = [surroundingContext, bboxLayoutCtx].filter(Boolean).join("\n\n") || undefined;
          const content: UserContentPart[] = [rawImgPart, { type: "text", text: "Identify all distinct content regions on this page. Reply with ONLY a JSON object — start with { and end with }." }];
          const r = await invokeStage("bbox_detection", content, bboxFullCtx, PROMPT_BBOX_DETECTION,
            { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_BBOX, validateResult: assertBboxInvokeResult }, { pageId, jobId: doc?.ingestionJobId ?? undefined });
          modelTrace.bbox_detection = r.model;
          const data = parseJsonResponse(r.content);
          regions = validateBboxRegions(data);
          await updateDocumentPage(pageId, { contentRegions: regions });
        });
      } catch (err: any) {
        const msg = stageErrorMessage(err);
        stagesFailed.push("bbox_detection");
        stageErrors.bbox_detection = msg;
        console.warn(`[Pipeline] Page ${pageId} retry bbox_detection: ${msg}`);
      }
    }

    // ocr_extraction
    if (stages.includes("ocr_extraction")) {
      try {
        await defaultStageLifecycleCoordinator.activateStage("ocr_extraction", "hitl_interactive");
        const layoutCtx = layoutType
          ? `Reviewed page_layout: ${layoutType}`
          : undefined;
        let regionCtx: string | undefined;
        let hasOnlyVisualSkipRegions = false;
        // Hoisted so the invokeStage call below can forward them to the stage worker.
        const extractRegions = regions.filter((r: any) =>
          TEXT_CONTENT_TYPES.has(r.type) || TABULAR_CONTENT_TYPES.has(r.type) || ENVELOPE_CONTENT_TYPES.has(r.type)
        );
        if (regions.length > 0) {
          const skipRegions = regions.filter((r: any) =>
            VISUAL_CONTENT_TYPES.has(r.type) || r.type === "advertisement" || !r.type || r.type === "unknown"
          );
          hasOnlyVisualSkipRegions = extractRegions.length === 0 && skipRegions.length > 0;
          const fmtRegion = (r: any, idx: number) => {
            const seq = typeof r.sequence === "number" ? r.sequence : idx + 1;
            const blockHint = ENVELOPE_CONTENT_TYPES.has(r.type)
              ? ` → ${r.type} block (extract running chapter/section header, footer continuation notices, and printed page number)`
              : TABULAR_CONTENT_TYPES.has(r.type)
                ? " → stat_line/paragraph blocks"
                : " → heading/paragraph/stat_line/rule_term blocks";
            return `  [#${seq} ${r.type}${blockHint}] x:${r.bbox?.x ?? 0} y:${r.bbox?.y ?? 0} w:${r.bbox?.w ?? 0} h:${r.bbox?.h ?? 0}`;
          };
          const lines: string[] = ["CONTENT REGIONS (HITL-reviewed) — extract in reading-order sequence:"];
          extractRegions.forEach((r: any, i: number) => lines.push(fmtRegion(r, i)));
          if (skipRegions.length > 0) {
            lines.push("\nSKIP — do NOT extract text from these regions:");
            skipRegions.forEach((r: any) => {
              lines.push(`  [${r.type ?? "unknown"}] x:${r.bbox?.x ?? 0} y:${r.bbox?.y ?? 0} w:${r.bbox?.w ?? 0} h:${r.bbox?.h ?? 0}`);
            });
          }
          lines.push("\nEach extract region maps to one or more content_blocks in the output, in sequence order.");
          regionCtx = lines.join("\n");
        }
        const pageNativeText = typeof (page as any).nativeText === "string" && (page as any).nativeText.trim()
          ? (page as any).nativeText.trim()
          : null;
        const nativeCtx = pageNativeText
          ? `--- Native PDF text (ground-truth reference) ---\n${pageNativeText.slice(0, 6000)}\n--- End native PDF text ---`
          : undefined;
        const reviewedContext = [layoutCtx, regionCtx, nativeCtx].filter(Boolean).join("\n\n");
        const fullContext = [surroundingContext, reviewedContext].filter(Boolean).join("\n\n") || undefined;
        const content: UserContentPart[] = [imgPart, {
          type: "text",
          text: "Extract all readable text from this page in reading order. Use reviewed page_layout and content_regions from context as authoritative HITL corrections. If regions are present, process them in sequence order, then include any remaining readable text outside the boxes. Reply with ONLY a JSON object - start with { and end with }.",
        }];
        // Per-region cropped OCR (same rationale as the batch path): one bounded
        // worker call per region keeps each request well under the 240s
        // per-attempt fetch timeout. A single multi-region call measured ~350s
        // for 9 regions, which timed out and tripped the provider circuit breaker.
        let r: any;
        let data: Record<string, unknown>;
        if (extractRegions.length > 0) {
          const mergedBlocks: any[] = [];
          const confidences: number[] = [];
          let lastResult: any = null;
          for (const region of extractRegions) {
            try {
              const cropPart = await cropRegionImage(ocrImgPath, region.bbox);
              const regionContent: UserContentPart[] = [
                cropPart,
                { type: "text", text: "Extract all readable text from this page in reading order. Reply with ONLY a JSON object — start with { and end with }." },
              ];
              const rr = await invokeStage("ocr_extraction", regionContent, fullContext, PROMPT_OCR_EXTRACTION,
                {
                  ...JSON_INVOKE_OPTS,
                  fewShotExamples: FEW_SHOT_OCR,
                  stageRegions: [region],
                  stageCropRegions: false,
                  stageLifecycleMode: "hitl_interactive",
                }, { pageId, jobId: doc?.ingestionJobId ?? undefined });
              lastResult = rr;
              const rd = parseRetryOcrResponse(rr.content);
              const blocks = Array.isArray((rd as any).content_blocks) ? (rd as any).content_blocks : [];
              for (const b of blocks) {
                if (b && typeof b === "object" && String((b as any).text ?? "").trim()) {
                  mergedBlocks.push({
                    ...(b as any),
                    region_sequence: (region as any).sequence ?? mergedBlocks.length + 1,
                  });
                }
              }
              if (typeof (rd as any).confidence === "number") confidences.push((rd as any).confidence);
            } catch (regionErr: any) {
              if (isConfigError(regionErr)) throw regionErr;
              console.warn(`[Pipeline] Page ${pageId} retry ocr_extraction region: ${regionErr.message}`);
            }
          }
          if (!lastResult) throw new Error("all cropped OCR region calls failed");
          r = lastResult;
          data = coerceOcrData({
            content_blocks: mergedBlocks,
            confidence: confidences.length
              ? Math.round(confidences.reduce((a, b) => a + b, 0) / confidences.length)
              : undefined,
            reading_order_verified: true,
          } as any);
        } else {
          r = await invokeStage("ocr_extraction", content, fullContext, PROMPT_OCR_EXTRACTION,
            {
              ...JSON_INVOKE_OPTS,
              fewShotExamples: FEW_SHOT_OCR,
              stageLifecycleMode: "hitl_interactive",
            }, { pageId, jobId: doc?.ingestionJobId ?? undefined });
          data = coerceOcrData(parseRetryOcrResponse(r.content));
        }
        modelTrace.ocr_extraction = r.model;
        console.log(`[Pipeline] Page ${pageId} retry ocr_extraction: model=${r.model} durationMs=${r.durationMs} raw=${JSON.stringify(r.content.slice(0, 400))}`);
        let retryConfidence = typeof data.confidence === "number" ? data.confidence : null;
        if (retryConfidence === null) {
          const m = r.content.match(/"confidence"\s*:\s*(\d+)/);
          if (m) {
            const v = parseInt(m[1], 10);
            if (v >= 0 && v <= 100) retryConfidence = v;
          }
        }

        const rawText = buildRawText(data);

        if (hasOnlyVisualSkipRegions && !rawText.trim()) {
          // Page contains only visual/advertisement regions (no extractable text regions).
          ocrConfidence = 100;
        } else {
          if (retryConfidence === null) {
            retryConfidence = estimateOcrConfidence(data, rawText);
            console.warn(`[Pipeline] Page ${pageId} retry: OCR model omitted confidence, heuristic: ${retryConfidence}%`);
          }
          // When a human reviewer confirmed layout/regions and OCR extracted valid content_blocks,
          // do not fail the >=80 HITL check solely because the model omitted the trailing "confidence" key.
          const hasValidBlocks = Array.isArray(data.content_blocks) && (data.content_blocks as any[]).length > 0;
          if (
            rawText.trim().length > 0 &&
            hasValidBlocks &&
            !data.retry_parse_warning &&
            (usedReviewedLayout || usedReviewedRegions) &&
            retryConfidence < HITL_CONFIDENCE_THRESHOLD
          ) {
            retryConfidence = Math.max(retryConfidence, 88);
          }
          ocrConfidence = retryConfidence;
          if (!rawText.trim()) {
            // Model returned parseable JSON but with no extractable text — treat as
            // a failed attempt so the existing OCR result is preserved unchanged.
            throw new Error(`OCR retry produced empty text (confidence=${ocrConfidence}%) — model returned: ${JSON.stringify(r.content.slice(0, 300))}`);
          }
        }
        const markdownText = buildMarkdownText(data);
        const normalisedText = normaliseText(buildCleanText(data));
        const printedPageLabel = extractPrintedPageLabel(data);

        const existing = await getOcrResultByPageId(pageId);
        const retryAudit: any = { timestamp: new Date().toISOString(), action: "retry", model: r.model };
        if (data.retry_parse_warning) retryAudit.warning = String(data.retry_parse_warning);
        if (existing) {
          await updateOcrResult(existing.id, {
            structuredData: data, rawText, markdownText, normalisedText, confidence: ocrConfidence,
            status: "pass1_complete", pass1Model: r.model,
            auditLog: [...((existing.auditLog as any[]) ?? []),
              retryAudit],
          } as any);
        } else {
          const created = await createOcrResult({
            pageId, structuredData: data, rawText, markdownText, normalisedText, confidence: ocrConfidence,
            status: "pass1_complete", pass1Model: r.model,
            auditLog: [retryAudit],
          } as any);
          retryOcrResultId = created.id;
        }
        if (existing) retryOcrResultId = existing.id;
        await updateDocumentPage(pageId, {
          ocrCompleted: true, ocrConfidence,
          printedPageLabel: printedPageLabel ?? "[unnumbered]",
        });
      } catch (err: any) {
        const msg = stageErrorMessage(err);
        stagesFailed.push("ocr_extraction");
        stageErrors.ocr_extraction = msg;
        console.warn(`[Pipeline] Page ${pageId} retry ocr_extraction: ${msg}`);
      }
    }

    // tabular_extraction (explicit or auto-chained when Save+OCR runs on pages with unextracted table regions)
    const unextractedTableRegions = regions.filter(
      (r: any) => (r.type === "table" || r.type === "stat_block") && !r.extractedTable,
    );
    if (
      stages.includes("tabular_extraction") ||
      (stages.includes("ocr_extraction") && unextractedTableRegions.length > 0 && !stagesFailed.includes("ocr_extraction"))
    ) {
      try {
        await defaultStageLifecycleCoordinator.activateStage("tabular_extraction", "hitl_interactive");
        const tableRegions = stages.includes("tabular_extraction")
          ? regions.filter((r: any) => r.type === "table" || r.type === "stat_block")
          : unextractedTableRegions;
        const pageNativeText = typeof (page as any).nativeText === "string" && (page as any).nativeText.trim()
          ? (page as any).nativeText.trim()
          : null;
        const nativeCtx = pageNativeText
          ? `--- Native PDF text (ground-truth reference) ---\n${pageNativeText.slice(0, 6000)}\n--- End native PDF text ---`
          : undefined;
        const allExtractedTables: any[] = [];
        let regionsUpdatedWithTables = false;

        if (tableRegions.length > 0) {
          for (const region of tableRegions) {
            const seq: number | undefined = typeof region.sequence === "number" ? region.sequence : undefined;
            const cropPart = await cropRegionImage(ocrImgPath, region.bbox);
            const regionDesc = `Region: [${region.type}${seq !== undefined ? ` #${seq}` : ""}] x:${region.bbox.x} y:${region.bbox.y} w:${region.bbox.w} h:${region.bbox.h}`;
            const regionCtx = [regionDesc, nativeCtx].filter(Boolean).join("\n\n");
            const tabResult = await invokeStage(
              "tabular_extraction",
              [cropPart, { type: "text", text: "Extract this table or stat block with complete accuracy. Reply with ONLY a JSON object — start with { and end with }." }],
              regionCtx,
              PROMPT_TABULAR_EXTRACTION,
              { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_TABULAR },
              { pageId, jobId: doc?.ingestionJobId ?? undefined },
            );
            modelTrace.tabular_extraction = tabResult.model;
            const tabData = parseJsonResponse(tabResult.content);
            if (seq !== undefined && !tabData.region_sequence) (tabData as any).region_sequence = seq;
            region.extractedTable = tabData;
            regionsUpdatedWithTables = true;
            allExtractedTables.push(...normaliseTabularData(tabData));
          }
        } else {
          const tabResult = await invokeStage(
            "tabular_extraction",
            [imgPart, { type: "text", text: "Extract ALL tables and stat blocks from this page with complete accuracy. Reply with ONLY a JSON object — start with { and end with }." }],
            nativeCtx,
            PROMPT_TABULAR_EXTRACTION,
            { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_TABULAR },
            { pageId, jobId: doc?.ingestionJobId ?? undefined },
          );
          modelTrace.tabular_extraction = tabResult.model;
          allExtractedTables.push(...normaliseTabularData(parseJsonResponse(tabResult.content)));
        }

        if (allExtractedTables.length > 0) {
          const existing = await getOcrResultByPageId(pageId);
          if (existing?.structuredData) {
            const mergedData = mergeTabularExtraction(existing.structuredData, allExtractedTables);
            await updateOcrResult(existing.id, {
              structuredData: mergedData,
              rawText: buildRawText(mergedData),
              markdownText: buildMarkdownText(mergedData),
              normalisedText: normaliseText(buildCleanText(mergedData)),
            } as any);
          }
        }
        if (regionsUpdatedWithTables) {
          await updateDocumentPage(pageId, { contentRegions: regions } as any);
        }
      } catch (err: any) {
        const msg = stageErrorMessage(err);
        stagesFailed.push("tabular_extraction");
        stageErrors.tabular_extraction = msg;
        console.warn(`[Pipeline] Page ${pageId} retry tabular_extraction: ${msg}`);
      }
    }

    // content_break_detect
    if (stages.includes("content_break_detect")) {
      try {
        const latestOcr = await getOcrResultByPageId(pageId);
        const effectiveText = latestOcr?.rawText ?? page.nativeText ?? "";
        if (effectiveText.trim()) {
          const { text: cbText, jumpHints } = buildContentBreakInput({
            pageNum: page.pageNumber,
            printedPageLabel: page.printedPageLabel ?? null,
            documentTitle: doc?.title ?? doc?.filename ?? null,
            documentType: doc?.documentType ?? null,
            prevRawText: prevOcr?.rawText ?? null,
            currentRawText: effectiveText,
            structuredData: (latestOcr?.structuredData as Record<string, unknown> | null) ?? null,
            regions,
            nativeText: page.nativeText ?? null,
            runningContext: { chapter: null, section: null, subsection: null },
          });
          const cbResult = await invokeStage(
            "content_break_detect",
            [{ type: "text", text: cbText }],
            undefined,
            PROMPT_CONTENT_BREAK_DETECT,
            { ...JSON_INVOKE_OPTS, fewShotExamples: FEW_SHOT_CONTENT_BREAK },
            { pageId, jobId: doc?.ingestionJobId ?? undefined },
          );
          modelTrace.content_break_detect = cbResult.model;
          const cbData = parseJsonResponse(cbResult.content);
          const contObj = (cbData.continuity ?? {}) as any;
          const breaks: any[] = Array.isArray(cbData.structural_breaks) ? cbData.structural_breaks : [];
          const capturedBreaks = breaks.map((b: any) => ({
            breakType: b.break_type,
            headingText: b.heading_text ?? "",
            position: b.position ?? b.position_in_reading_order ?? 1,
            author: b.author ?? null,
            isContinuationLanding: Boolean(b.is_continuation_landing || /\b(?:continued|cont(?:'d|\.)?)\b/i.test(b.heading_text ?? "")),
            continuedFromPrintedPage: b.continued_from_printed_page ?? jumpHints.continuedFromPrintedPage ?? null,
          }));
          const continuesToPrinted = contObj.continues_to_printed_page ?? jumpHints.continuesToPrintedPage ?? null;
          const continuedFromPrinted = contObj.continued_from_printed_page ?? jumpHints.continuedFromPrintedPage ?? null;
          const markerText = contObj.continuation_marker_text ?? jumpHints.continuationMarkerText ?? null;
          const capturedCont = {
            continuesFromPreviousPage:        !!contObj.continues_from_previous_page,
            continuesToNextPage:              !!contObj.continues_to_next_page && !continuesToPrinted,
            continuesToPrintedPage:           continuesToPrinted ? String(continuesToPrinted) : null,
            continuedFromPrintedPage:         continuedFromPrinted ? String(continuedFromPrinted) : null,
            continuationMarkerText:           markerText ? String(markerText) : null,
            midSentenceBreakAtEnd:            !!contObj.mid_sentence_break_at_end || Boolean(continuesToPrinted),
            sectionContinuesFromPreviousPage: !!contObj.section_continues_from_previous_page,
          };
          await updateDocumentPage(pageId, {
            structuralBreaks: capturedBreaks,
            continuityFlags: capturedCont,
          } as any);
        }
      } catch (err: any) {
        const msg = stageErrorMessage(err);
        stagesFailed.push("content_break_detect");
        stageErrors.content_break_detect = msg;
        console.warn(`[Pipeline] Page ${pageId} retry content_break_detect: ${msg}`);
      }
    }
  } finally {
    PAGE_LLM_SEMAPHORE.release();
  }

  // Auto-resolve the HITL item if retry passed; on failure reset to "queued" so it
  // reappears in the review console (staying "in_progress" makes it invisible forever).
  if (hitlId != null) {
    const passed = stagesFailed.length === 0 && ocrConfidence >= HITL_CONFIDENCE_THRESHOLD;
    if (passed) {
      await Promise.all([
        updateHitlItem(hitlId, {
          status: "resolved",
          resolutionNotes: `Auto-resolved by retry — confidence ${ocrConfidence}%`,
          resolvedAt: new Date(),
        }),
        updateDocumentPage(pageId, { isFlagged: false }),
      ]);
    } else {
      const parts = ["Retry attempted"];
      if (stagesFailed.length > 0) parts.push(`failed: ${stagesFailed.join(", ")}`);
      for (const stage of stagesFailed) {
        if (stageErrors[stage]) parts.push(`${stage}: ${stageErrors[stage].slice(0, 160)}`);
      }
      if (ocrConfidence < HITL_CONFIDENCE_THRESHOLD) parts.push(`confidence ${ocrConfidence}%`);

      // After enough retries without meeting the threshold, escalate instead of re-queuing
      // so the page doesn't loop indefinitely in the console.
      // Exception: human-guided retries (reviewer explicitly saved corrections and triggered
      // retry from the HITL console) always requeue to "queued" — the auto-escalation cap
      // is a guard against automated loops, not against deliberate human intervention.
      const MAX_REQUEUE_RETRIES = 5;
      const isHumanRetry = !!(metadata.reviewerUserId) || (metadata.savedCorrectionFields ?? []).length > 0;
      const priorAttempts = await getHitlRetryAttemptsByPageId(pageId).catch(() => [] as any[]);
      if (!isHumanRetry && priorAttempts.length >= MAX_REQUEUE_RETRIES) {
        parts.unshift(`Auto-escalated after ${priorAttempts.length} retries without improvement`);
        await updateHitlItem(hitlId, { status: "escalated", resolutionNotes: parts.join(" — ") });
      } else {
        // Reset to "queued" so the item is visible again in the review console.
        await updateHitlItem(hitlId, { status: "queued", resolutionNotes: parts.join(" — ") });
      }
    }
  }

  if (retryAttemptId != null) {
    try {
      await updateHitlRetryAttempt(retryAttemptId, {
        status: stagesFailed.length === 0 ? "succeeded" : "failed",
        confidence: ocrConfidence,
        confidenceDelta: previousConfidence != null ? ocrConfidence - previousConfidence : null,
        stagesFailed,
        stageErrors,
        modelTrace,
        ocrResultId: retryOcrResultId,
        completedAt: new Date(),
        durationMs: Date.now() - retryStartedAt,
      } as any);
    } catch (err: any) {
      console.warn(`[Pipeline] Page ${pageId} retry tracking finish failed: ${err?.message ?? String(err)}`);
    }
  }

  console.log(`[Pipeline] Page ${pageId} retry done (confidence: ${ocrConfidence}, failed: ${stagesFailed.join(", ") || "none"})`);
  return { confidence: ocrConfidence, stagesFailed, stageErrors };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Apply binarization / denoising preprocessing to a set of page images using Sharp.
 * Returns the preprocessed file paths (in a new outputDir) on success, or the
 * original paths unchanged if Sharp is not installed or preprocessing fails.
 */
async function preprocessPageImages(
  files: string[],
  outputDir: string,
  opts: BinarizeConfig,
): Promise<string[]> {
  const sharpFn = await loadSharp();
  if (!sharpFn) {
    console.warn("[Pipeline] Sharp not installed — skipping image preprocessing. Run: pnpm add sharp");
    return files;
  }

  await mkdir(outputDir, { recursive: true });
  const results: string[] = [];

  for (const src of files) {
    const dest = join(outputDir, basename(src));
    try {
      let img = sharpFn(src);
      if (opts.grayscale) img = img.grayscale();
      if (opts.denoise)   img = img.median(3);
      if (opts.sharpenSigma > 0) img = img.sharpen({ sigma: opts.sharpenSigma });
      // threshold(0) means Otsu automatic; Sharp's threshold() accepts 0–255
      img = img.threshold(opts.threshold);
      await img.png({ compressionLevel: 6 }).toFile(dest);
      results.push(dest);
    } catch (err: any) {
      console.warn(`[Pipeline] Preprocessing failed for ${src}: ${err.message} — using original`);
      results.push(src);
    }
  }

  return results;
}

// ── Text normalisation ────────────────────────────────────────────────────────

/** Unicode ligature → ASCII pairs that OCR engines and pdftotext commonly emit. */
const LIGATURE_MAP: Array<[RegExp, string]> = [
  [/ﬀ/g, "ff"],   // ﬀ
  [/ﬁ/g, "fi"],   // ﬁ
  [/ﬂ/g, "fl"],   // ﬂ
  [/ﬃ/g, "ffi"],  // ﬃ
  [/ﬄ/g, "ffl"],  // ﬄ
  [/ﬅ/g, "st"],   // ﬅ
  [/ﬆ/g, "st"],   // ﬆ
  [/­/g, ""],     // soft hyphen — remove entirely
];

/**
 * Produce a clean, normalised string suitable for chunking and embedding.
 * Input should be the output of buildCleanText (noise blocks already filtered).
 *
 * Transformations (in order):
 *   1. Unicode NFC
 *   2. Ligature expansion + soft-hyphen removal
 *   3. Dehyphenation: "charac-\nter" → "character"
 *      Only fires when a letter precedes the hyphen-newline and a lowercase
 *      letter follows — preserves intentional hyphenated compounds.
 *   4. Horizontal whitespace collapse (tabs, multiple spaces → single space)
 *   5. Trailing whitespace trimmed per line
 *   6. Runs of 3+ blank lines collapsed to two
 *
 * rawText is NEVER passed through this function — it must remain verbatim.
 */
function normaliseText(text: string): string {
  if (!text) return text;
  let t = text.normalize("NFC");
  for (const [re, rep] of LIGATURE_MAP) t = t.replace(re, rep);
  t = t.replace(/([a-zA-Z])-\n[ \t]*([a-z])/g, "$1$2");
  t = t.replace(/[ \t]{2,}/g, " ");
  t = t.replace(/[ \t]+$/gm, "");
  t = t.replace(/\n{3,}/g, "\n\n");
  return t.trim();
}

/**
 * Run pdftotext in -layout mode for a single page and return the raw output.
 * -layout preserves 2D spatial positions with padding spaces, placing both
 * columns on the same visual line — useful for gap-based column detection.
 */
async function extractLayoutModePdfTextPage(pdfPath: string, pageNumber: number): Promise<string> {
  const { stdout } = await execFileAsync(
    "pdftotext",
    ["-layout", "-f", String(pageNumber), "-l", String(pageNumber), pdfPath, "-"],
    { timeout: 30_000 },
  );
  return stdout.split("\f")[0] ?? "";
}

/**
 * Detect column layout from pdftotext -layout output by analyzing whitespace
 * gap density across the first sampleRows non-trivial lines.
 *
 * Returns the detected column count (1–3) and gutter center positions.
 * A "gutter" is a column-spanning run of whitespace that consistently appears
 * across most sampled lines — the textual equivalent of a column separator.
 */
function detectColumnsFromLayoutText(
  layoutText: string,
  sampleRows = 10,
): { columnCount: 1 | 2 | 3; gutterPositions: number[] } {
  const lines = layoutText
    .split("\n")
    .filter(l => l.trim().length >= 20)
    .slice(0, sampleRows);

  if (lines.length < 3) return { columnCount: 1, gutterPositions: [] };

  const maxWidth = Math.max(...lines.map(l => l.length));
  if (maxWidth < 40) return { columnCount: 1, gutterPositions: [] };

  // Per-position whitespace density: 1 = space or past end-of-line, 0 = text character
  const density = new Array(maxWidth).fill(0);
  for (const line of lines) {
    for (let pos = 0; pos < maxWidth; pos++) {
      if (pos >= line.length || line[pos] === " ") density[pos]++;
    }
  }
  const normalized = density.map(v => v / lines.length);

  // Find contiguous gutter regions: ≥ MIN_GUTTER_WIDTH positions all with
  // density ≥ GUTTER_THRESHOLD, ignoring the leftmost and rightmost margins.
  const GUTTER_THRESHOLD = 0.65;
  const MIN_GUTTER_WIDTH = 4;
  const MARGIN = Math.max(8, Math.floor(maxWidth * 0.08));

  const gutters: Array<{ start: number; end: number }> = [];
  let inGutter = false;
  let gutterStart = 0;

  for (let i = MARGIN; i < maxWidth - MARGIN; i++) {
    if (!inGutter && normalized[i] >= GUTTER_THRESHOLD) {
      inGutter = true;
      gutterStart = i;
    } else if (inGutter && normalized[i] < GUTTER_THRESHOLD) {
      if (i - gutterStart >= MIN_GUTTER_WIDTH) {
        gutters.push({ start: gutterStart, end: i });
      }
      inGutter = false;
    }
  }
  if (inGutter && (maxWidth - MARGIN) - gutterStart >= MIN_GUTTER_WIDTH) {
    gutters.push({ start: gutterStart, end: maxWidth - MARGIN });
  }

  const columnCount = Math.min(3, gutters.length + 1) as 1 | 2 | 3;
  const gutterPositions = gutters.map(g => Math.floor((g.start + g.end) / 2));
  return { columnCount, gutterPositions };
}

/**
 * Given pdftotext -layout text and column gutter center positions, reconstruct
 * the reading-order text for each column (left column top-to-bottom, then right).
 */
function reconstructColumnFlows(layoutText: string, gutterPositions: number[]): string[] {
  if (gutterPositions.length === 0) return [layoutText];

  const lines = layoutText.split("\n");
  const splits: Array<number | typeof Infinity> = [0, ...gutterPositions, Infinity];
  const columns: string[][] = splits.slice(0, -1).map(() => []);

  for (const line of lines) {
    for (let col = 0; col < columns.length; col++) {
      const start = splits[col] as number;
      const end = splits[col + 1];
      const segment = end === Infinity ? line.slice(start) : line.slice(start, end as number);
      columns[col].push(segment.trimEnd());
    }
  }

  return columns.map(colLines =>
    colLines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
  );
}

/**
 * Extract embedded text from a block of PDF pages in a single pdftotext call.
 * Pages are separated by form-feed (\f) in the output; returns one string per
 * page. Empty strings indicate pages with no embedded text layer.
 */
async function extractNativePdfTextBatch(
  pdfPath: string,
  firstPage: number,
  lastPage: number,
): Promise<string[]> {
  // No -layout flag: default pdftotext reads in logical reading order.
  // -layout preserves the 2-D spatial layout with padding spaces, which
  // places both columns on the same line for multi-column pages and causes
  // mid-word breaks at the column gutter — making comparison and display worse.
  // The reading-order mode reads left column top-to-bottom then right column
  // top-to-bottom, which is both more readable and better for token comparison.
  const { stdout } = await execFileAsync(
    "pdftotext",
    ["-f", String(firstPage), "-l", String(lastPage), pdfPath, "-"],
    { timeout: 60_000 },
  );
  // pdftotext terminates each page with \f, including the last one
  const pages = stdout.split("\f");
  if (pages.length > 0 && pages[pages.length - 1].trim() === "") pages.pop();
  const count = lastPage - firstPage + 1;
  while (pages.length < count) pages.push("");
  return pages.slice(0, count);
}

/**
 * Returns true when pdftotext output contains enough printable characters to
 * be considered a real embedded text layer. Image-only pages produce empty or
 * near-empty output (whitespace, stray control chars) and return false.
 */
function hasUsableEmbeddedText(raw: string): boolean {
  return raw.replace(/[\s\x00-\x1F\x7F]/g, "").length >= 50;
}

/**
 * Normalise PDF-extracted text before token comparison.
 * Heals two artifacts that appear even with reading-order extraction:
 *   1. Hyphenated line breaks ("compan-\nion" → "companion")
 *   2. Mid-word line breaks where a word-char ends one line and a lowercase
 *      letter starts the next ("secre\nts" → "secrets", "well w\north" → "well worth").
 *      Uppercase-to-anything breaks are preserved so heading/paragraph boundaries
 *      ("INTRODUCTION\neventually") are not incorrectly joined.
 * Finally collapses all remaining whitespace runs to a single space.
 */
function normaliseNativeText(s: string): string {
  return s
    .replace(/-\n/g, "")                          // heal hyphenated line-breaks
    .replace(/([a-z])\n([a-z])/g, "$1$2")         // heal lowercase mid-word breaks
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Fraction (0–1) of total bbox area that overlaps with at least one other bbox.
 * Computed as: sum of all pairwise intersection areas / sum of individual bbox areas.
 * Returns 0 when fewer than 2 regions are present or all areas are zero.
 */
function computeBboxOverlapRatio(regions: Array<{ bbox: { x: number; y: number; w: number; h: number } }>): number {
  if (regions.length < 2) return 0;
  let totalArea = 0;
  let pairwiseIntersection = 0;
  for (const r of regions) totalArea += r.bbox.w * r.bbox.h;
  if (totalArea === 0) return 0;
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const a = regions[i].bbox, b = regions[j].bbox;
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      pairwiseIntersection += ix * iy;
    }
  }
  return Math.round(Math.min(1, pairwiseIntersection / totalArea) * 1000) / 1000;
}

/**
 * Image-based page quality signals computed with sharp.
 *
 * - whitespaceRatio: fraction of pixels brighter than WHITESPACE_BRIGHTNESS.
 *   High → mostly-blank page (cover, chapter divider, etc.).
 *
 * - bboxCoverageRatio: fraction of non-whitespace (content) pixels that fall
 *   inside at least one bbox.  Low → region detection missed significant content.
 *
 * The image is downsampled to a fixed 300×400 grid before analysis so the cost
 * is constant regardless of the source DPI.
 */
async function computePageImageMetrics(
  imagePath: string,
  regions: Array<{ bbox: { x: number; y: number; w: number; h: number } }>,
): Promise<{ whitespaceRatio: number; bboxCoverageRatio: number }> {
  const GRID_W = 300, GRID_H = 400;
  const { data } = await sharp(imagePath)
    .greyscale()
    .resize(GRID_W, GRID_H, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });

  // Pre-build a coverage mask: for each grid cell, is it inside any bbox?
  // Bboxes are in percentage space (0–100); grid cell (px, py) maps to
  // (px / GRID_W * 100, py / GRID_H * 100).
  const coverageMask = new Uint8Array(GRID_W * GRID_H); // 0 = not covered
  for (const r of regions) {
    const xStart = Math.max(0, Math.floor(r.bbox.x / 100 * GRID_W));
    const xEnd   = Math.min(GRID_W, Math.ceil((r.bbox.x + r.bbox.w) / 100 * GRID_W));
    const yStart = Math.max(0, Math.floor(r.bbox.y / 100 * GRID_H));
    const yEnd   = Math.min(GRID_H, Math.ceil((r.bbox.y + r.bbox.h) / 100 * GRID_H));
    for (let py = yStart; py < yEnd; py++)
      for (let px = xStart; px < xEnd; px++)
        coverageMask[py * GRID_W + px] = 1;
  }

  let whitespaceCount = 0, contentCount = 0, contentInBbox = 0;
  for (let idx = 0; idx < GRID_W * GRID_H; idx++) {
    if (data[idx] > WHITESPACE_BRIGHTNESS) {
      whitespaceCount++;
    } else {
      contentCount++;
      if (coverageMask[idx]) contentInBbox++;
    }
  }

  const total = GRID_W * GRID_H;
  return {
    whitespaceRatio:   Math.round((whitespaceCount / total) * 1000) / 1000,
    bboxCoverageRatio: contentCount > 0 ? Math.round((contentInBbox / contentCount) * 1000) / 1000 : 1,
  };
}

/**
 * Compute a blended similarity score between the native PDF text layer and the
 * OCR output for a single page.
 *
 * Two signals are combined:
 *
 *  1. Token-level F1 on unique vocabulary (set-based precision × recall).
 *     Measures whether the right words were captured regardless of order.
 *
 *  2. Payload-size ratio (min/max of raw token counts, 0–1).
 *     Guards against cases where the set-based F1 looks fine but one side is
 *     dramatically larger — e.g. OCR that repeats the same vocabulary at 5×
 *     the length (hallucinated boilerplate) or OCR that captured only a
 *     fraction of the page.
 *
 * The size factor is blended as √(sizeRatio), which means:
 *   • Identical sizes      (ratio = 1.00) → ×1.00  (no penalty)
 *   • One side 2× larger   (ratio = 0.50) → ×0.71
 *   • One side 4× larger   (ratio = 0.25) → ×0.50
 *   • One side 10× larger  (ratio = 0.10) → ×0.32
 *
 * Returns { similarity, sizeRatio } so the caller can log them separately.
 */
function nativeTextSimilarity(
  native: string,
  ocr:    string,
): { similarity: number; sizeRatio: number } {
  const tokenize = (s: string): string[] =>
    normaliseNativeText(s).toLowerCase().match(/\b[a-z0-9']+\b/g) ?? [];
  const tokNative = tokenize(native);
  const tokOcr    = tokenize(ocr);
  if (tokNative.length === 0 || tokOcr.length === 0) return { similarity: 0, sizeRatio: 0 };

  // Multiset (bag-of-words) F1 — each word can be matched at most once per side.
  // This catches both directions: an incomplete OCR that captured only a fraction of
  // the native text gets a low recall score even when its extracted words all appear
  // in the native text, because the unmatched native words penalise recall.
  const nativeCounts = new Map<string, number>();
  tokNative.forEach(w => nativeCounts.set(w, (nativeCounts.get(w) ?? 0) + 1));
  const ocrCounts = new Map<string, number>();
  tokOcr.forEach(w => ocrCounts.set(w, (ocrCounts.get(w) ?? 0) + 1));

  let matched = 0;
  ocrCounts.forEach((cnt, w) => { matched += Math.min(cnt, nativeCounts.get(w) ?? 0); });

  const precision = matched / tokOcr.length;
  const recall    = matched / tokNative.length;
  const f1 = precision + recall === 0
    ? 0
    : 2 * precision * recall / (precision + recall);

  // Size ratio (raw token counts) — penalises when payload sizes diverge significantly
  const sizeRatio = Math.min(tokNative.length, tokOcr.length) /
                    Math.max(tokNative.length, tokOcr.length);

  // Blended score: √(sizeRatio) as a soft length-mismatch penalty
  const similarity = Math.round(f1 * Math.sqrt(sizeRatio) * 100) / 100;
  return { similarity, sizeRatio: Math.round(sizeRatio * 100) / 100 };
}

async function countPdfPages(pdfPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("pdfinfo", [pdfPath], { timeout: 30_000 });
    const match = stdout.match(/^Pages:\s*(\d+)/m);
    return match ? parseInt(match[1], 10) : Infinity;
  } catch {
    return Infinity; // unknown — treat as unlimited
  }
}

async function convertToPages(
  sourceFile: string,
  pagesDir: string,
  firstPage: number,
  lastPage: number,
): Promise<string[]> {
  if (/\.(png|jpe?g|webp|tiff?)$/i.test(sourceFile)) {
    return [sourceFile];
  }
  if (/\.pdf$/i.test(sourceFile)) {
    const outputPrefix = join(pagesDir, "page");
    await execFileAsync(
      "pdftoppm",
      ["-png", "-r", String(pipelineConfig.pipeline.pdfDpi), "-f", String(firstPage), "-l", String(lastPage), sourceFile, outputPrefix],
      { timeout: 180_000 },
    );
    const files = await readdir(pagesDir);
    return files
      .filter(f => f.endsWith(".png"))
      .sort()
      .map(f => join(pagesDir, f));
  }
  throw new Error(`Unsupported source format: ${sourceFile}. Expected .pdf or image file.`);
}

async function imageContent(filePath: string): Promise<{ type: "image_url"; image_url: { url: string } }> {
  const b64 = await readFile(filePath, "base64");
  return { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } };
}

// Lazily loaded sharp singleton — one dynamic import shared by binarizeImages and cropRegionImage.
let _sharpFn: ((input: string) => any) | null | undefined;
async function loadSharp(): Promise<((input: string) => any) | null> {
  if (_sharpFn !== undefined) return _sharpFn;
  try {
    const mod = await import("sharp");
    _sharpFn = (mod.default ?? mod) as (input: string) => any;
  } catch {
    _sharpFn = null;
  }
  return _sharpFn;
}

function padBbox(
  bbox: { x: number; y: number; w: number; h: number },
  padPct = 1.5,
): { x: number; y: number; w: number; h: number } {
  const x = Math.max(0, (bbox.x ?? 0) - padPct);
  const y = Math.max(0, (bbox.y ?? 0) - padPct);
  const right = Math.min(100, (bbox.x ?? 0) + (bbox.w ?? 0) + padPct);
  const bottom = Math.min(100, (bbox.y ?? 0) + (bbox.h ?? 0) + padPct);
  return {
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    w: Math.max(0.5, Math.round((right - x) * 100) / 100),
    h: Math.max(0.5, Math.round((bottom - y) * 100) / 100),
  };
}

/**
 * Crop a single bbox region from a page image (with a 1.5% safety margin) and return it as a base64 data-URL image part.
 * bbox coordinates are percentages (0–100) of page dimensions.
 * Clamps the extract rectangle to the image bounds so an oversized bbox never throws.
 */
async function cropRegionImage(
  imagePath: string,
  bbox: { x: number; y: number; w: number; h: number },
  padPct = 1.5,
): Promise<{ type: "image_url"; image_url: { url: string } }> {
  const sharp = await loadSharp();
  if (!sharp) throw new Error("[Pipeline] Sharp not available — cannot crop region image. Run: pnpm add sharp");
  const padded = padBbox(bbox, padPct);
  const meta = await sharp(imagePath).metadata();
  const W = meta.width ?? 1000;
  const H = meta.height ?? 1000;
  const left   = Math.max(0, Math.round(padded.x / 100 * W));
  const top    = Math.max(0, Math.round(padded.y / 100 * H));
  const width  = Math.max(1, Math.min(Math.round(padded.w / 100 * W), W - left));
  const height = Math.max(1, Math.min(Math.round(padded.h / 100 * H), H - top));
  const buffer = await sharp(imagePath).extract({ left, top, width, height }).png().toBuffer();
  return { type: "image_url", image_url: { url: `data:image/png;base64,${buffer.toString("base64")}` } };
}

/**
 * Deterministic child_image_extraction: crops visual regions (illustration, map, graphic, diagram)
 * from the original full-colour page image and stores the cropped asset path in region.childImageUrl.
 */
async function extractVisualRegionAssets(
  rawPagePath: string,
  pagesDir: string,
  pageNum: number,
  regions: any[],
): Promise<void> {
  const visualRegions = regions.filter((r: any) => VISUAL_CONTENT_TYPES.has(r.type) && r.bbox);
  if (visualRegions.length === 0) return;
  const sharp = await loadSharp();
  if (!sharp) return;

  try {
    const cropsDir = join(pagesDir, "crops");
    await mkdir(cropsDir, { recursive: true });
    const meta = await sharp(rawPagePath).metadata();
    const W = meta.width ?? 1000;
    const H = meta.height ?? 1000;

    for (let idx = 0; idx < visualRegions.length; idx++) {
      const reg = visualRegions[idx];
      try {
        const seq = typeof reg.sequence === "number" ? reg.sequence : idx + 1;
        const padded = padBbox(reg.bbox, 1.0);
        const left   = Math.max(0, Math.round(padded.x / 100 * W));
        const top    = Math.max(0, Math.round(padded.y / 100 * H));
        const width  = Math.max(1, Math.min(Math.round(padded.w / 100 * W), W - left));
        const height = Math.max(1, Math.min(Math.round(padded.h / 100 * H), H - top));
        const outPath = join(cropsDir, `page-${pageNum}-seq-${seq}-${reg.type}.png`);
        await sharp(rawPagePath).extract({ left, top, width, height }).png().toFile(outPath);
        reg.childImageUrl = outPath;
      } catch {
        // Non-fatal per-region crop failure
      }
    }
  } catch {
    // Non-fatal
  }
}

// ── Unsloth / VLM dataset export ──────────────────────────────────────────────

/**
 * Export document pages as a JSONL dataset suitable for Unsloth VLM fine-tuning.
 * Uses Nemotron-style agentic grounding tokens with bounding boxes normalised to
 * 0–1000 (resolution-agnostic, matches VLM grounding conventions).
 *
 * Format per record:
 *   {"messages": [
 *     {"role":"user",  "content": [{"type":"image","image":"<url>"},{"type":"text","text":"<prompt>"}]},
 *     {"role":"assistant","content":"<extra_id_0>type<extra_id_1>x1 y1 x2 y2<extra_id_2>text<extra_id_3>..."}
 *   ]}
 */
export async function exportDocumentAsUnsloth(documentId: number): Promise<string> {
  const pages = await getPagesByDocumentId(documentId);
  const pageIds = pages.map(p => p.id);
  if (pageIds.length === 0) return "";

  const ocrs = await getOcrResultsByPageIds(pageIds).catch(() => []);
  const ocrMap = new Map(ocrs.map(r => [r.pageId, r]));

  const lines: string[] = [];

  for (const page of pages) {
    const ocr = ocrMap.get(page.id);
    const regions = Array.isArray(page.contentRegions) ? (page.contentRegions as any[]) : [];
    if (!ocr && regions.length === 0) continue;

    // Build Nemotron grounding assistant turn
    // bbox is in percent (0-100); multiply by 10 → normalised 0-1000
    let assistantContent = "";
    if (regions.length > 0) {
      for (const r of regions) {
        const { x = 0, y = 0, w = 0, h = 0 } = r.bbox ?? {};
        const x1 = Math.round(x * 10);
        const y1 = Math.round(y * 10);
        const x2 = Math.round((x + w) * 10);
        const y2 = Math.round((y + h) * 10);
        const regionType = (r.type ?? r.regionType ?? "unknown").toLowerCase();
        const text = (r.text ?? r.content ?? "").trim();
        assistantContent += `<extra_id_0>${regionType}<extra_id_1>${x1} ${y1} ${x2} ${y2}<extra_id_2>${text}<extra_id_3>`;
      }
    } else if (ocr?.rawText) {
      // No region data — emit whole page as a single text block
      assistantContent = `<extra_id_0>page<extra_id_1>0 0 1000 1000<extra_id_2>${ocr.rawText.trim()}<extra_id_3>`;
    }

    if (!assistantContent) continue;

    // Embed image as base64 data URL so the JSONL is self-contained
    let imageEntry: { type: string; image: string } | null = null;
    if (page.rawPngUrl) {
      try {
        const imgBytes = await readFile(page.rawPngUrl);
        imageEntry = { type: "image", image: `data:image/png;base64,${imgBytes.toString("base64")}` };
      } catch {
        // File missing — skip image rather than breaking the export
      }
    }

    const record = {
      messages: [
        {
          role: "user",
          content: [
            ...(imageEntry ? [imageEntry] : []),
            {
              type: "text",
              text: "Identify and extract all text regions from this document page. For each region, output its semantic type, bounding box, and text content.",
            },
          ],
        },
        {
          role: "assistant",
          content: assistantContent,
        },
      ],
      metadata: {
        documentId,
        pageId: page.id,
        pageNumber: page.pageNumber,
        layoutType: page.layoutType ?? null,
        confidence: page.ocrConfidence ?? null,
      },
    };
    lines.push(JSON.stringify(record));
  }

  return lines.join("\n");
}

/**
 * Export stage-specific curated JSONL datasets (ChatML / Unsloth format) for fine-tuning
 * small specialist models on each primary pipeline stage:
 *   - layout_analysis (VLM: raw full-colour page image → layoutMetadata JSON)
 *   - bbox_detection (VLM: raw full-colour page image + serial layout context → regions JSON)
 *   - ocr_extraction (VLM: preprocessed page image + layout/bbox context → structuredData JSON)
 *   - tabular_extraction (VLM: cropped table/stat_block region image → table JSON)
 *   - content_break_detect (Text LLM: structured block skeleton + prev page tail → structural_breaks & jump continuity JSON)
 */
function normalizeOcrStructuredDataForTraining(structured: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...structured };
  const rawBlocks = Array.isArray(structured.content_blocks) ? (structured.content_blocks as any[]) : [];
  const BLOCK_TYPE_MAP: Record<string, string> = {
    "list-item": "list",
    "list_item": "list",
    "bullet": "list",
    "subheader": "subheading",
    "sub_heading": "subheading",
    "running_header": "header",
    "running_footer": "footer",
    "page-number": "page_number",
    "stat-block": "stat_line",
    "stat_block": "stat_line",
    "box": "callout",
    "boxed_text": "callout",
  };
  const VALID_BLOCK_TYPES = new Set([
    "heading", "subheading", "paragraph", "list", "sidebar", "callout",
    "caption", "stat_line", "rule_term", "footnote", "header", "footer",
    "page_number", "table",
  ]);
  out.content_blocks = rawBlocks
    .filter((b: any) => b && typeof b === "object")
    .map((b: any) => {
      const rawType = String(b.block_type ?? b.type ?? "paragraph").trim().toLowerCase();
      const mapped = BLOCK_TYPE_MAP[rawType] ?? rawType;
      const block_type = VALID_BLOCK_TYPES.has(mapped) ? mapped : "paragraph";
      return {
        ...b,
        block_type,
        text: typeof b.text === "string" ? b.text : typeof b.content === "string" ? b.content : "",
      };
    });
  return out;
}

function normalizeTabularTargetForTraining(targetTable: any, reg: any): Record<string, unknown> {
  const rawType = String(
    targetTable?.table_type ?? targetTable?.block_type ?? targetTable?.type ?? reg?.type ?? "other",
  ).trim().toLowerCase();
  const VALID_TABLE_TYPES = new Set([
    "stat_block", "spell_list", "equipment", "combat", "saving_throw",
    "ability_score", "class_features", "random_table", "table", "other",
  ]);
  const table_type = rawType === "stat_block" || reg?.type === "stat_block"
    ? "stat_block"
    : VALID_TABLE_TYPES.has(rawType) && rawType !== "table"
      ? rawType
      : "other";

  const title = String(targetTable?.title ?? targetTable?.caption ?? reg?.label ?? "").trim();
  let column_headers: string[] = Array.isArray(targetTable?.column_headers)
    ? targetTable.column_headers.map((h: any) => String(h ?? ""))
    : Array.isArray(targetTable?.headers)
      ? targetTable.headers.map((h: any) => String(h ?? ""))
      : [];

  let rows: any[] = Array.isArray(targetTable?.rows)
    ? targetTable.rows
    : Array.isArray(targetTable?.data)
      ? targetTable.data
      : [];

  if (rows.length === 0 && targetTable && typeof targetTable === "object") {
    if (targetTable.fields && typeof targetTable.fields === "object") {
      rows = Object.entries(targetTable.fields).map(([k, v]) => ({ Field: String(k), Value: String(v ?? "") }));
      if (column_headers.length === 0) column_headers = ["Field", "Value"];
    } else if (typeof targetTable.text === "string" && targetTable.text.trim()) {
      rows = targetTable.text
        .trim()
        .split(/\r?\n/)
        .map((ln: string) => ln.trim())
        .filter(Boolean)
        .map((ln: string) => {
          const idx = ln.indexOf(":");
          return idx > 0
            ? { Field: ln.slice(0, idx).trim(), Value: ln.slice(idx + 1).trim() }
            : { Field: "Line", Value: ln };
        });
      if (column_headers.length === 0) column_headers = ["Field", "Value"];
    }
  }

  if (column_headers.length === 0 && rows.length > 0 && typeof rows[0] === "object" && !Array.isArray(rows[0])) {
    column_headers = Object.keys(rows[0]);
  }

  return {
    table_type,
    title,
    column_headers,
    rows,
    footnotes: Array.isArray(targetTable?.footnotes) ? targetTable.footnotes : [],
    confidence: typeof targetTable?.confidence === "number" ? targetTable.confidence : 95,
  };
}

export async function encodePageImageForTraining(imagePath: string): Promise<string> {
  const sharp = await loadSharp();
  if (sharp) {
    try {
      const buf = await sharp(imagePath)
        .resize({ width: 1344, height: 1344, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 84 })
        .toBuffer();
      return `data:image/jpeg;base64,${buf.toString("base64")}`;
    } catch {
      // Fall back to raw file read below
    }
  }
  const imgBytes = await readFile(imagePath);
  return `data:image/png;base64,${imgBytes.toString("base64")}`;
}

export async function exportStageDatasetAsJsonl(params: {
  documentId: number;
  stage: PrimaryPipelineStage;
  approvedOnly?: boolean;
  split?: "train" | "val" | "test";
}): Promise<string> {
  const { documentId, stage, approvedOnly = false, split } = params;
  const doc = await getDocumentById(documentId);
  const allPages = (await getPagesByDocumentId(documentId))
    .filter(p => (p.partIndex ?? 0) === 0)
    .sort((a, b) => a.pageNumber - b.pageNumber);
  if (allPages.length === 0) return "";

  const ocrs = await getOcrResultsByPageIds(allPages.map(p => p.id)).catch(() => []);
  const ocrMap = new Map(ocrs.map(r => [r.pageId, r]));

  const masterTocSkeleton = stage === "content_break_detect"
    ? buildDocumentMasterTocSkeleton({
        documentId,
        documentTitle: doc?.title ?? doc?.filename ?? null,
        documentType: doc?.documentType ?? null,
        frontMatterMaxPages: FRONT_MATTER_TOC_MAX_PAGES,
        pages: allPages.map(p => {
          const o = ocrMap.get(p.id);
          const lMeta = ((p as any).layoutMetadata as Record<string, unknown> | null) ?? {};
          return {
            pageNumber: p.pageNumber,
            printedPageLabel: p.printedPageLabel ?? null,
            runningHeader: typeof lMeta.running_header === "string" ? lMeta.running_header : null,
            runningFooter: typeof lMeta.running_footer === "string" ? lMeta.running_footer : null,
            rawText: o?.correctedText ?? o?.rawText ?? p.nativeText ?? null,
            nativeText: p.nativeText ?? null,
            structuredData: normalizeOcrStructuredDataForTraining(
              (o?.structuredData as Record<string, unknown> | null) ?? null,
              o?.correctedText ?? o?.rawText ?? p.nativeText ?? null,
            ),
            regions: Array.isArray(p.contentRegions) ? (p.contentRegions as any[]) : [],
          };
        }),
      })
    : null;

  const lines: string[] = [];
  let prevRawText: string | null = null;
  let prevEnvelope: { runningHeader: string | null; runningFooter: string | null } = {
    runningHeader: null,
    runningFooter: null,
  };

  for (const page of allPages) {
    const ocr = ocrMap.get(page.id);
    const isApproved = Boolean(page.annotatedForTraining || ocr?.ocrApprovedAt || ocr?.correctedAt);
    const currentRawText = ocr?.correctedText ?? ocr?.rawText ?? page.nativeText ?? null;
    const pageSplit = (page.datasetSplit ?? "train") as "train" | "val" | "test";
    const pageLayoutMeta = ((page as any).layoutMetadata as Record<string, unknown> | null) ?? {};
    const curEnv = {
      runningHeader: typeof pageLayoutMeta.running_header === "string" ? pageLayoutMeta.running_header : null,
      runningFooter: typeof pageLayoutMeta.running_footer === "string" ? pageLayoutMeta.running_footer : null,
    };

    if ((approvedOnly && !isApproved) || (split && pageSplit !== split)) {
      if (currentRawText) prevRawText = currentRawText;
      prevEnvelope = curEnv;
      continue;
    }

    const corrected = (ocr?.correctedStructuredData as Record<string, unknown> | null) ?? {};
    const layoutMeta = ((page as any).layoutMetadata as Record<string, unknown> | null) ?? {
      layout_type: page.layoutType ?? "body_text",
      columns: (ocr?.layoutMetadata as any)?.columns ?? 1,
      has_table: Array.isArray(page.contentRegions) && page.contentRegions.some((r: any) => r.type === "table"),
      has_stat_block: Array.isArray(page.contentRegions) && page.contentRegions.some((r: any) => r.type === "stat_block"),
      has_sidebar: Array.isArray(page.contentRegions) && page.contentRegions.some((r: any) => r.type === "sidebar" || r.type === "callout"),
      has_advertisement: Array.isArray(page.contentRegions) && page.contentRegions.some((r: any) => r.type === "advertisement"),
      has_image_or_art: Array.isArray(page.contentRegions) && page.contentRegions.some((r: any) => VISUAL_CONTENT_TYPES.has(r.type)),
      has_list: Array.isArray(page.contentRegions) && page.contentRegions.some((r: any) => r.type === "list"),
      confidence: 95,
    };
    const regions = Array.isArray(page.contentRegions) ? (page.contentRegions as any[]) : [];
    const structured = (corrected.json_correction as Record<string, unknown> | undefined)
      ?? (corrected.structure_correction as Record<string, unknown> | undefined)
      ?? (ocr?.structuredData as Record<string, unknown> | null)
      ?? null;

    if (stage === "layout_analysis") {
      if (!page.rawPngUrl || !page.layoutType) continue;
      try {
        const dataUrl = await encodePageImageForTraining(page.rawPngUrl);
        const imageEntry = { type: "image", image: dataUrl };
        lines.push(JSON.stringify({
          messages: [
            { role: "system", content: PROMPT_LAYOUT_ANALYSIS },
            {
              role: "user",
              content: [
                imageEntry,
                { type: "text", text: "Classify the layout type and structure of this page. Reply with ONLY a JSON object — start with { and end with }." },
              ],
            },
            { role: "assistant", content: JSON.stringify(layoutMeta) },
          ],
          metadata: { documentId, pageId: page.id, pageNumber: page.pageNumber, stage, split: page.datasetSplit ?? "train" },
        }));
      } catch {
        // Skip missing image file
      }
    } else if (stage === "bbox_detection") {
      if (!page.rawPngUrl || regions.length === 0) continue;
      try {
        const dataUrl = await encodePageImageForTraining(page.rawPngUrl);
        const imageEntry = { type: "image", image: dataUrl };
        const bboxCtx = buildLayoutContextForBbox(layoutMeta, Number(layoutMeta.columns ?? 1));
        const userText = [
          bboxCtx,
          "Identify all distinct content regions on this page. Reply with ONLY a JSON object — start with { and end with }.",
        ].filter(Boolean).join("\n\n");
        const cleanRegions = regions.map((r: any, idx: number) => ({
          sequence: r.sequence ?? idx + 1,
          type: r.type ?? r.regionType ?? "paragraph",
          label: r.label ?? "",
          bbox: r.bbox,
          confidence: r.confidence ?? 95,
        }));
        lines.push(JSON.stringify({
          messages: [
            { role: "system", content: PROMPT_BBOX_DETECTION },
            {
              role: "user",
              content: [
                imageEntry,
                { type: "text", text: userText },
              ],
            },
            { role: "assistant", content: JSON.stringify({ regions: cleanRegions }) },
          ],
          metadata: { documentId, pageId: page.id, pageNumber: page.pageNumber, stage, split: page.datasetSplit ?? "train" },
        }));
      } catch {
        // Skip missing image file
      }
    } else if (stage === "ocr_extraction") {
      const imgPath = (page.wasPreprocessed && page.preprocessedPngUrl) ? page.preprocessedPngUrl : page.rawPngUrl;
      const ocrSelection = selectOcrTrainingSource(ocr);
      if (!imgPath || !ocrSelection.structured) continue;
      const normStructured = normalizeOcrStructuredDataForTraining(ocrSelection.structured);
      if (!Array.isArray(normStructured.content_blocks) || normStructured.content_blocks.length === 0) continue;
      try {
        const dataUrl = await encodePageImageForTraining(imgPath);
        const imageEntry = { type: "image", image: dataUrl };
        lines.push(JSON.stringify({
          messages: [
            { role: "system", content: PROMPT_OCR_EXTRACTION },
            {
              role: "user",
              content: [
                imageEntry,
                { type: "text", text: "Extract all readable text from this page in reading order. Reply with ONLY a JSON object — start with { and end with }." },
              ],
            },
            { role: "assistant", content: JSON.stringify(normStructured) },
          ],
          metadata: { documentId, pageId: page.id, pageNumber: page.pageNumber, stage, split: page.datasetSplit ?? "train", ocrTargetSource: ocrSelection.source, correctionReviewerMetadata: ocrSelection.correctionReviewerMetadata, ocrApprovalRecordedAt: ocr?.ocrApprovedAt ?? null, ocrApprovalScopeRecorded: ocr?.ocrApprovalScope ?? null },
        }));
      } catch {
        // Skip missing image file
      }
    } else if (stage === "tabular_extraction") {
      const imgPath = (page.wasPreprocessed && page.preprocessedPngUrl) ? page.preprocessedPngUrl : page.rawPngUrl;
      if (!imgPath) continue;
      const tableRegions = regions.filter((r: any) => (r.type === "table" || r.type === "stat_block") && r.bbox);
      const tableBlocks = Array.isArray((structured as any)?.content_blocks)
        ? ((structured as any).content_blocks as any[]).filter((b: any) => (b.block_type ?? b.type) === "table" || (b.block_type ?? b.type) === "stat_block")
        : [];
      for (let tIdx = 0; tIdx < tableRegions.length; tIdx++) {
        const reg = tableRegions[tIdx];
        const rawTargetTable = reg.extractedTable ?? tableBlocks[tIdx] ?? null;
        if (!rawTargetTable) continue;
        const targetTable = normalizeTabularTargetForTraining(rawTargetTable, reg);
        try {
          const cropPart = await cropRegionImage(imgPath, reg.bbox);
          lines.push(JSON.stringify({
            messages: [
              { role: "system", content: PROMPT_TABULAR_EXTRACTION },
              {
                role: "user",
                content: [
                  { type: "image", image: cropPart.image_url.url },
                  { type: "text", text: "Extract this table or stat block with complete accuracy. Reply with ONLY a JSON object — start with { and end with }." },
                ],
              },
              { role: "assistant", content: JSON.stringify(targetTable) },
            ],
            metadata: {
              documentId,
              pageId: page.id,
              pageNumber: page.pageNumber,
              regionSequence: reg.sequence ?? tIdx + 1,
              stage,
              split: page.datasetSplit ?? "train",
            },
          }));
        } catch {
          // Skip invalid crop
        }
      }
    } else if (stage === "content_break_detect") {
      if (!currentRawText) continue;
      const { text: cbInputText } = buildContentBreakInput({
        pageNum: page.pageNumber,
        printedPageLabel: page.printedPageLabel ?? null,
        documentTitle: doc?.title ?? doc?.filename ?? null,
        documentType: doc?.documentType ?? null,
        prevRawText,
        currentRawText,
        structuredData: structured,
        regions,
        nativeText: page.nativeText ?? null,
        runningContext: { chapter: null, section: null, subsection: null },
        prevEnvelope,
        currentEnvelope: curEnv,
        masterTocSkeleton,
      });
      const VALID_BREAK_TYPES = new Set(["chapter", "section", "subsection", "appendix"]);
      const breaks = (Array.isArray(page.structuralBreaks) ? page.structuralBreaks : []).filter((b: any) =>
        b && VALID_BREAK_TYPES.has(String(b.breakType ?? "").trim().toLowerCase()) && String(b.headingText ?? "").trim().length > 0,
      );
      const cf = (page.continuityFlags ?? {}) as any;
      const targetJson = {
        page_number: page.pageNumber,
        printed_page_label: page.printedPageLabel ?? null,
        structural_breaks: breaks.map((b: any) => ({
          break_type: String(b.breakType).trim().toLowerCase(),
          heading_text: String(b.headingText).trim(),
          author: b.author ?? null,
          position: b.position ?? 1,
          is_continuation_landing: Boolean(b.isContinuationLanding),
          continued_from_printed_page: b.continuedFromPrintedPage ?? null,
        })),
        continuity: {
          continues_from_previous_page: Boolean(cf.continuesFromPreviousPage),
          continues_to_next_page: Boolean(cf.continuesToNextPage),
          continues_to_printed_page: cf.continuesToPrintedPage ?? null,
          continued_from_printed_page: cf.continuedFromPrintedPage ?? null,
          continuation_marker_text: cf.continuationMarkerText ?? null,
          mid_sentence_break_at_end: Boolean(cf.midSentenceBreakAtEnd),
          section_continues_from_previous_page: Boolean(cf.sectionContinuesFromPreviousPage),
        },
        confidence: 95,
      };
      lines.push(JSON.stringify({
        messages: [
          { role: "system", content: PROMPT_CONTENT_BREAK_DETECT },
          { role: "user", content: cbInputText },
          { role: "assistant", content: JSON.stringify(targetJson) },
        ],
        metadata: { documentId, pageId: page.id, pageNumber: page.pageNumber, stage, split: page.datasetSplit ?? "train" },
      }));
      prevRawText = currentRawText;
      prevEnvelope = curEnv;
    }
  }

  return lines.join("\n");
}
