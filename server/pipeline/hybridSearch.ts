/**
 * hybridSearch.ts — Phase 3 Reciprocal Rank Fusion (RRF) Hybrid Search Engine,
 * Small-to-Big Context Assembly, `The Referee` Rules Arbiter & `Voice of Arkanum`
 * Lore Weaver for Evos' Infinite Kodex.
 *
 * Responsibilities (Kanban card t_3a1cb2d1 — E3):
 *   1. `reciprocalRankFusion(vectorHits, keywordHits, k = 60)` — deterministic RRF
 *      rank combiner merging semantic vector similarity (`pgvector <=>` cosine distance)
 *      with exact keyword / full-text (`tsvector`) + `JSONB` metadata filter hits.
 *   2. `hybridArkanumSearch(params)` — executes keyword/tsvector + JSONB filter query
 *      against `document_content_blocks` joined with `documents`, `document_pages`,
 *      and `content_summaries` (always works even when vector embeddings have not been
 *      generated yet), and when an embedding provider is active and vectors exist,
 *      executes `pgvector` cosine similarity (`<=>`) and fuses rankings via RRF.
 *   3. `askTheReferee(params)` — retrieves relevant rules context via `hybridArkanumSearch`
 *      and invokes `invokeStage("referee", ...)` to produce structured rulings with
 *      authoritative book, section, and printed page citations.
 *   4. `generateVoiceOfArkanumLore(params)` — retrieves lore/mechanics passages via
 *      `hybridArkanumSearch` and invokes `invokeStage("voice_of_arkanum", ...)` to
 *      synthesize atmospheric setting lore and associated mechanics.
 */

import { sql, type SQL } from "drizzle-orm";
import { getDb } from "../db";
import { invokeStage, parseJsonResponse } from "./invoke";
import { STAGE_PROFILES } from "./stageProfiles";
import {
  generateEmbedding,
  toPgVectorLiteral,
  DEFAULT_EMBEDDING_DIMENSIONS,
} from "./embeddings";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RankedSearchCandidate {
  id: number;
  title?: string;
  gameSystem?: string | null;
  documentType?: string | null;
  documentId?: number;
  documentTitle?: string;
  sectionHeading?: string | null;
  sectionSummary?: string | null;
  runningHeader?: string | null;
  printedPageLabel?: string | null;
  pageNumber?: number;
  blockType?: string;
  content?: string | null;
  tableData?: {
    caption: string | null;
    headers: string[];
    rows: unknown[][];
  } | null;
  /** Raw similarity or keyword rank score from the individual retrieval leg */
  score?: number;
}

export interface ArkanumSearchResultCard {
  id: number;
  title: string;
  gameSystem: string | null;
  documentType?: string | null;
  documentId?: number;
  documentTitle: string;
  sectionHeading: string | null;
  sectionSummary?: string | null;
  runningHeader: string | null;
  printedPageLabel: string | null;
  pageNumber: number;
  blockType: string;
  content: string;
  tableData: {
    caption: string | null;
    headers: string[];
    rows: unknown[][];
  } | null;
  score: number;
  vectorRank?: number | null;
  keywordRank?: number | null;
}

export interface HybridArkanumSearchParams {
  query: string;
  gameSystem?: string;
  documentType?: string;
  blockType?: string;
  limit?: number;
}

export interface RefereeCitation {
  source: string;
  section: string;
  page: string;
  excerpt: string;
}

export interface AskTheRefereeParams {
  question: string;
  gameSystem?: string;
  limit?: number;
}

export interface AskTheRefereeResult {
  question: string;
  gameSystem: string | null;
  ruling: string;
  citations: RefereeCitation[];
  ambiguityNotes: string | null;
  confidence: number;
  retrievedCount: number;
  retrievedCards: ArkanumSearchResultCard[];
  model: string;
}

export interface GenerateVoiceOfArkanumParams {
  gameSystem?: string;
  seedTopic?: string;
  limit?: number;
}

export interface GenerateVoiceOfArkanumResult {
  topic: string;
  loreText: string;
  associatedMechanics: string[];
  gameSystem: string | null;
  retrievedCount: number;
  retrievedCards: ArkanumSearchResultCard[];
  model: string;
}

// ─── 1. Reciprocal Rank Fusion (RRF, k = 60) ─────────────────────────────────

/**
 * Combines semantic vector hits and exact keyword/full-text hits using
 * Reciprocal Rank Fusion:
 *   `RRF_score(d) = 1 / (k + rank_vector(d)) + 1 / (k + rank_keyword(d))`
 * where ranks are 1-based (`1, 2, 3, ...`).
 *
 * Preserves rich metadata fields from whichever hit list carries them, preferring
 * non-null fields and breaking RRF score ties deterministically by best individual
 * rank then original score.
 */
export function reciprocalRankFusion<T extends RankedSearchCandidate>(
  vectorHits: readonly T[],
  keywordHits: readonly T[],
  k = 60,
): Array<T & { score: number; vectorRank: number | null; keywordRank: number | null }> {
  const safeK = Number.isFinite(k) && k > 0 ? k : 60;

  type AccEntry = {
    item: T;
    rrfScore: number;
    vectorRank: number | null;
    keywordRank: number | null;
    bestSingleRank: number;
    rawMaxScore: number;
  };

  const merged = new Map<number, AccEntry>();

  vectorHits.forEach((hit, idx) => {
    if (!hit || typeof hit.id !== "number") return;
    const rank = idx + 1;
    const contribution = 1 / (safeK + rank);
    const existing = merged.get(hit.id);
    const rawScore = typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0;

    if (!existing) {
      merged.set(hit.id, {
        item: { ...hit },
        rrfScore: contribution,
        vectorRank: rank,
        keywordRank: null,
        bestSingleRank: rank,
        rawMaxScore: rawScore,
      });
    } else if (existing.vectorRank === null) {
      existing.rrfScore += contribution;
      existing.vectorRank = rank;
      existing.bestSingleRank = Math.min(existing.bestSingleRank, rank);
      existing.rawMaxScore = Math.max(existing.rawMaxScore, rawScore);
      existing.item = mergeCandidateFields(existing.item, hit);
    }
  });

  keywordHits.forEach((hit, idx) => {
    if (!hit || typeof hit.id !== "number") return;
    const rank = idx + 1;
    const contribution = 1 / (safeK + rank);
    const existing = merged.get(hit.id);
    const rawScore = typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0;

    if (!existing) {
      merged.set(hit.id, {
        item: { ...hit },
        rrfScore: contribution,
        vectorRank: null,
        keywordRank: rank,
        bestSingleRank: rank,
        rawMaxScore: rawScore,
      });
    } else if (existing.keywordRank === null) {
      existing.rrfScore += contribution;
      existing.keywordRank = rank;
      existing.bestSingleRank = Math.min(existing.bestSingleRank, rank);
      existing.rawMaxScore = Math.max(existing.rawMaxScore, rawScore);
      existing.item = mergeCandidateFields(existing.item, hit);
    }
  });

  return Array.from(merged.values())
    .sort((a, b) => {
      if (Math.abs(b.rrfScore - a.rrfScore) > 1e-12) {
        return b.rrfScore - a.rrfScore;
      }
      if (a.bestSingleRank !== b.bestSingleRank) {
        return a.bestSingleRank - b.bestSingleRank;
      }
      if (b.rawMaxScore !== a.rawMaxScore) {
        return b.rawMaxScore - a.rawMaxScore;
      }
      return a.item.id - b.item.id;
    })
    .map(entry => ({
      ...entry.item,
      score: Number(entry.rrfScore.toFixed(6)),
      vectorRank: entry.vectorRank,
      keywordRank: entry.keywordRank,
    }));
}

function mergeCandidateFields<T extends RankedSearchCandidate>(base: T, incoming: T): T {
  const out: Record<string, unknown> = { ...(base as unknown as Record<string, unknown>) };
  for (const [key, val] of Object.entries(incoming as unknown as Record<string, unknown>)) {
    if ((out[key] === undefined || out[key] === null || out[key] === "") && val !== undefined && val !== null) {
      out[key] = val;
    }
  }
  return out as unknown as T;
}

// ─── Card Normalization & Title Synthesis ────────────────────────────────────

function deriveCardTitle(row: Record<string, unknown>): string {
  const meta = (row.metadata && typeof row.metadata === "object" ? row.metadata : {}) as Record<string, unknown>;
  const tableData = (row.table_data && typeof row.table_data === "object"
    ? row.table_data
    : row.tableData && typeof row.tableData === "object"
      ? row.tableData
      : null) as { caption?: string | null } | null;

  if (typeof row.title === "string" && row.title.trim()) return row.title.trim();
  if (typeof meta.term === "string" && meta.term.trim()) return meta.term.trim();
  if (typeof meta.caption === "string" && meta.caption.trim()) return meta.caption.trim();
  if (tableData?.caption && String(tableData.caption).trim()) return String(tableData.caption).trim();

  const blockType = String(row.block_type ?? row.blockType ?? "paragraph");
  const content = String(row.content ?? "").trim();

  if (blockType === "heading" && content) {
    return content.slice(0, 120);
  }
  const sectionHeading = (row.section_heading ?? row.sectionHeading) as string | null | undefined;
  if (sectionHeading && String(sectionHeading).trim()) {
    return String(sectionHeading).trim();
  }
  if (content) {
    const firstLine = content.split("\n")[0].trim();
    return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
  }
  return `${blockType.replace(/_/g, " ").toUpperCase()} #${row.id ?? 0}`;
}

function normalizeRowToCard(row: Record<string, unknown>, fallbackScore = 0): ArkanumSearchResultCard {
  const meta = (row.metadata && typeof row.metadata === "object" ? row.metadata : {}) as Record<string, unknown>;
  const pageLayoutMeta = (row.page_layout_metadata && typeof row.page_layout_metadata === "object"
    ? row.page_layout_metadata
    : {}) as Record<string, unknown>;

  const rawTableData = (row.table_data ?? row.tableData ?? null) as {
    caption?: string | null;
    headers?: unknown[];
    rows?: unknown[][];
  } | null;

  const tableData =
    rawTableData && typeof rawTableData === "object"
      ? {
          caption: typeof rawTableData.caption === "string" ? rawTableData.caption : null,
          headers: Array.isArray(rawTableData.headers) ? rawTableData.headers.map(h => String(h ?? "")) : [],
          rows: Array.isArray(rawTableData.rows) ? rawTableData.rows : [],
        }
      : null;

  const pageNumber = Number(row.start_page_number ?? row.pageNumber ?? row.page_number ?? 1);
  const printedPageLabelRaw =
    (typeof row.printed_page_label === "string" && row.printed_page_label.trim()) ||
    (typeof row.printedPageLabel === "string" && row.printedPageLabel.trim()) ||
    (typeof meta.printedPageLabel === "string" && meta.printedPageLabel.trim()) ||
    null;
  const printedPageLabel =
    printedPageLabelRaw && printedPageLabelRaw !== "[unnumbered]"
      ? printedPageLabelRaw
      : String(pageNumber);

  const runningHeader =
    (typeof row.running_header === "string" && row.running_header.trim()) ||
    (typeof row.runningHeader === "string" && row.runningHeader.trim()) ||
    (typeof meta.runningHeader === "string" && meta.runningHeader.trim()) ||
    (typeof pageLayoutMeta.running_header === "string" && pageLayoutMeta.running_header.trim()) ||
    null;

  const sectionHeading =
    (typeof row.section_heading === "string" && row.section_heading.trim()) ||
    (typeof row.sectionHeading === "string" && row.sectionHeading.trim()) ||
    null;

  const sectionSummary =
    (typeof row.section_summary === "string" && row.section_summary.trim()) ||
    (typeof row.sectionSummary === "string" && row.sectionSummary.trim()) ||
    null;

  const documentTitle =
    (typeof row.document_title === "string" && row.document_title.trim()) ||
    (typeof row.documentTitle === "string" && row.documentTitle.trim()) ||
    (typeof row.filename === "string" && row.filename.trim()) ||
    "Untitled Sourcebook";

  const gameSystem =
    (typeof row.game_system === "string" && row.game_system.trim()) ||
    (typeof row.gameSystem === "string" && row.gameSystem.trim()) ||
    null;

  const documentType =
    (typeof row.document_type === "string" && row.document_type.trim()) ||
    (typeof row.documentType === "string" && row.documentType.trim()) ||
    null;

  const content = String(row.content ?? "").trim();
  const rawScore = Number(row.score ?? row.rank_score ?? fallbackScore);

  return {
    id: Number(row.id),
    title: deriveCardTitle(row),
    gameSystem,
    documentType,
    documentId: row.document_id !== undefined ? Number(row.document_id) : row.documentId !== undefined ? Number(row.documentId) : undefined,
    documentTitle,
    sectionHeading,
    sectionSummary,
    runningHeader,
    printedPageLabel,
    pageNumber,
    blockType: String(row.block_type ?? row.blockType ?? "paragraph"),
    content,
    tableData,
    score: Number.isFinite(rawScore) ? Number(rawScore.toFixed(6)) : 0,
    vectorRank: typeof row.vectorRank === "number" ? row.vectorRank : null,
    keywordRank: typeof row.keywordRank === "number" ? row.keywordRank : null,
  };
}

// ─── 2. Hybrid Arkanum Search (Keyword/tsvector + JSONB + pgvector RRF) ──────

const QUESTION_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "could", "describe",
  "did", "do", "does", "explain", "for", "from", "get", "give", "gives", "grant",
  "grants", "had", "has", "have", "how", "i", "if", "in", "into", "is", "it",
  "its", "many", "may", "might", "much", "must", "of", "on", "or", "rule",
  "rules", "shall", "should", "tell", "that", "the", "their", "them", "there",
  "these", "they", "this", "to", "us", "was", "we", "were", "what", "when",
  "where", "which", "who", "whom", "why", "will", "with", "work", "works", "would", "you", "your",
]);

/**
 * Extracts core domain keywords from a natural-language question or search query
 * and builds both a strict phrase/AND query and a broad OR tsquery string (`tok1 | tok2 | ...`)
 * so multi-clause questions still retrieve high-relevance passages.
 */
export function buildNaturalLanguageSearchQueries(rawQuery: string): {
  coreQuery: string;
  orTsQuery: string;
} {
  const cleaned = rawQuery
    .replace(/[^\w\s+-]/g, " ")
    .split(/\s+/)
    .map(w => w.trim())
    .filter(w => w.length >= 2);
  const coreTokens = cleaned.filter(w => !QUESTION_STOP_WORDS.has(w.toLowerCase()));
  const effectiveTokens = coreTokens.length > 0 ? coreTokens : cleaned;
  const uniqueSafeTokens = Array.from(
    new Set(
      effectiveTokens
        .map(w => w.replace(/[^a-zA-Z0-9]/g, "").toLowerCase())
        .filter(w => w.length >= 2),
    ),
  );
  return {
    coreQuery: effectiveTokens.join(" ") || rawQuery.trim(),
    orTsQuery: uniqueSafeTokens.join(" | ") || rawQuery.trim(),
  };
}

function buildMetadataFilterConditions(params: {
  gameSystem?: string;
  documentType?: string;
  blockType?: string;
}): SQL[] {
  const filters: SQL[] = [];
  if (params.gameSystem && params.gameSystem.trim()) {
    const gs = `%${params.gameSystem.trim()}%`;
    filters.push(sql`d.game_system ILIKE ${gs}`);
  }
  if (params.documentType && params.documentType.trim()) {
    const dt = params.documentType.trim().toLowerCase();
    filters.push(sql`LOWER(d.document_type) = ${dt}`);
  }
  if (params.blockType && params.blockType.trim()) {
    const bt = params.blockType.trim().toLowerCase();
    filters.push(sql`LOWER(dcb.block_type) = ${bt}`);
  }
  return filters;
}

/**
 * Executes hybrid search across `document_content_blocks` joined with `documents`,
 * `document_pages`, and parent `content_summaries` (Small-to-Big context enrichment):
 *   1. Always runs the full-text (`websearch_to_tsquery` + `ILIKE` mechanical token fallback)
 *      + `JSONB` metadata filter query so searches work even before embeddings are generated.
 *   2. When an embedding endpoint is reachable and embedded rows exist in `document_content_blocks`,
 *      runs a `pgvector` HNSW cosine distance (`<=>`) query and fuses both ranked lists
 *      via `reciprocalRankFusion(vectorHits, keywordHits, 60)`.
 */
export async function hybridArkanumSearch(
  params: HybridArkanumSearchParams,
): Promise<ArkanumSearchResultCard[]> {
  const db = await getDb();
  if (!db) return [];

  const queryText = (params.query ?? "").trim();
  const limit = Math.max(1, Math.min(100, params.limit ?? 20));
  const candidatePoolSize = Math.max(limit * 2, 30);

  const filterClauses = buildMetadataFilterConditions(params);
  const whereMetadataSql =
    filterClauses.length > 0
      ? sql`AND ${sql.join(filterClauses, sql` AND `)}`
      : sql``;

  // ── Leg A: Keyword / tsvector + exact TTRPG mechanical substring + JSONB filter query ──
  const { coreQuery, orTsQuery } = buildNaturalLanguageSearchQueries(queryText);
  const likePattern = `%${coreQuery}%`;
  const keywordSql = queryText
    ? sql`
        SELECT
          dcb.id,
          dcb.document_id,
          dcb.block_type,
          dcb.content,
          dcb.table_data,
          dcb.start_page_number,
          dcb.end_page_number,
          dcb.metadata,
          d.title AS document_title,
          d.filename,
          d.game_system,
          d.document_type,
          dp.printed_page_label,
          dp.layout_metadata AS page_layout_metadata,
          COALESCE(
            CASE
              WHEN nh.start_page_number IS NOT NULL AND (cs.start_page_number IS NULL OR nh.start_page_number > cs.start_page_number)
              THEN nh.content
              ELSE cs.heading_text
            END,
            nh.content,
            cs.heading_text
          ) AS section_heading,
          COALESCE(cs.long_summary, cs.short_summary) AS section_summary,
          (
            ts_rank_cd(
              to_tsvector(
                'english',
                COALESCE(dcb.content, '') || ' ' ||
                COALESCE(dcb.metadata->>'term', '') || ' ' ||
                COALESCE(dcb.metadata->>'caption', '') || ' ' ||
                COALESCE(dcb.metadata->>'runningHeader', '') || ' ' ||
                COALESCE(dcb.table_data::text, '') || ' ' ||
                COALESCE(nh.content, cs.heading_text, '')
              ),
              websearch_to_tsquery('english', ${coreQuery})
            ) * 2.0 +
            ts_rank_cd(
              to_tsvector(
                'english',
                COALESCE(dcb.content, '') || ' ' ||
                COALESCE(dcb.metadata->>'term', '') || ' ' ||
                COALESCE(dcb.metadata->>'caption', '') || ' ' ||
                COALESCE(dcb.metadata->>'runningHeader', '') || ' ' ||
                COALESCE(dcb.table_data::text, '') || ' ' ||
                COALESCE(nh.content, cs.heading_text, '')
              ),
              to_tsquery('english', ${orTsQuery})
            ) +
            CASE
              WHEN COALESCE(dcb.content, '') ILIKE ${likePattern}
                OR COALESCE(dcb.metadata->>'term', '') ILIKE ${likePattern}
                OR COALESCE(dcb.table_data::text, '') ILIKE ${likePattern}
                OR COALESCE(nh.content, '') ILIKE ${likePattern}
              THEN 0.5
              ELSE 0.0
            END
          ) AS rank_score
        FROM document_content_blocks dcb
        JOIN documents d ON d.id = dcb.document_id
        LEFT JOIN document_pages dp
          ON dp.id = dcb.start_page_id
          OR (dcb.start_page_id IS NULL AND dp.document_id = dcb.document_id AND dp.page_number = dcb.start_page_number AND dp.part_index = 0)
        LEFT JOIN LATERAL (
          SELECT s.heading_text, s.short_summary, s.long_summary, s.start_page_number
          FROM content_summaries s
          WHERE s.document_id = dcb.document_id
            AND s.start_page_number <= dcb.start_page_number
            AND COALESCE(s.end_page_number, s.start_page_number) >= dcb.start_page_number
          ORDER BY
            s.start_page_number DESC,
            CASE s.level_type
              WHEN 'subsection' THEN 3
              WHEN 'section' THEN 2
              WHEN 'chapter' THEN 1
              ELSE 0
            END DESC
          LIMIT 1
        ) cs ON TRUE
        LEFT JOIN LATERAL (
          SELECT h.content, h.start_page_number
          FROM document_content_blocks h
          WHERE h.document_id = dcb.document_id
            AND h.block_type = 'heading'
            AND h.id <= dcb.id
            AND h.start_page_number >= dcb.start_page_number - 3
            AND LOWER(TRIM(BOTH ':' FROM TRIM(COALESCE(h.content, '')))) NOT IN ('combat', 'habitat/society', 'ecology', 'general', 'psionics summary', 'notes')
          ORDER BY h.id DESC
          LIMIT 1
        ) nh ON TRUE
        WHERE (
          to_tsvector(
            'english',
            COALESCE(dcb.content, '') || ' ' ||
            COALESCE(dcb.metadata->>'term', '') || ' ' ||
            COALESCE(dcb.metadata->>'caption', '') || ' ' ||
            COALESCE(dcb.metadata->>'runningHeader', '') || ' ' ||
            COALESCE(dcb.table_data::text, '') || ' ' ||
            COALESCE(nh.content, cs.heading_text, '')
          ) @@ to_tsquery('english', ${orTsQuery})
          OR COALESCE(dcb.content, '') ILIKE ${likePattern}
          OR COALESCE(dcb.metadata->>'term', '') ILIKE ${likePattern}
          OR COALESCE(dcb.table_data::text, '') ILIKE ${likePattern}
          OR COALESCE(cs.heading_text, '') ILIKE ${likePattern}
          OR COALESCE(nh.content, '') ILIKE ${likePattern}
        )
        ${whereMetadataSql}
        ORDER BY rank_score DESC, dcb.id ASC
        LIMIT ${candidatePoolSize}
      `
    : sql`
        SELECT
          dcb.id,
          dcb.document_id,
          dcb.block_type,
          dcb.content,
          dcb.table_data,
          dcb.start_page_number,
          dcb.end_page_number,
          dcb.metadata,
          d.title AS document_title,
          d.filename,
          d.game_system,
          d.document_type,
          dp.printed_page_label,
          dp.layout_metadata AS page_layout_metadata,
          cs.heading_text AS section_heading,
          COALESCE(cs.long_summary, cs.short_summary) AS section_summary,
          1.0 AS rank_score
        FROM document_content_blocks dcb
        JOIN documents d ON d.id = dcb.document_id
        LEFT JOIN document_pages dp
          ON dp.id = dcb.start_page_id
          OR (dcb.start_page_id IS NULL AND dp.document_id = dcb.document_id AND dp.page_number = dcb.start_page_number AND dp.part_index = 0)
        LEFT JOIN LATERAL (
          SELECT s.heading_text, s.short_summary, s.long_summary
          FROM content_summaries s
          WHERE s.document_id = dcb.document_id
            AND s.start_page_number <= dcb.start_page_number
            AND COALESCE(s.end_page_number, s.start_page_number) >= dcb.start_page_number
          ORDER BY
            CASE s.level_type
              WHEN 'subsection' THEN 3
              WHEN 'section' THEN 2
              WHEN 'chapter' THEN 1
              ELSE 0
            END DESC,
            s.start_page_number DESC
          LIMIT 1
        ) cs ON TRUE
        WHERE (dcb.content IS NOT NULL OR dcb.table_data IS NOT NULL)
        ${whereMetadataSql}
        ORDER BY dcb.document_id DESC, dcb.sequence ASC
        LIMIT ${candidatePoolSize}
      `;

  let keywordHits: ArkanumSearchResultCard[] = [];
  try {
    const keywordRows = (await db.execute(keywordSql)) as unknown as Array<Record<string, unknown>>;
    keywordHits = keywordRows.map(r => normalizeRowToCard(r, 0.5));
  } catch (err) {
    console.warn("[hybridSearch] Keyword leg failed:", (err as Error)?.message ?? err);
  }

  // If no query text was provided, return filtered browse results immediately
  if (!queryText) {
    return keywordHits.slice(0, limit);
  }

  // ── Leg B: pgvector HNSW Cosine Similarity (`<=>`) when vectors exist ─────
  let vectorHits: ArkanumSearchResultCard[] = [];
  try {
    const queryVector = await generateEmbedding(queryText, {
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      timeoutMs: 8_000,
    });
    const vectorLiteral = toPgVectorLiteral(queryVector, DEFAULT_EMBEDDING_DIMENSIONS);

    const vectorSql = sql`
      SELECT
        dcb.id,
        dcb.document_id,
        dcb.block_type,
        dcb.content,
        dcb.table_data,
        dcb.start_page_number,
        dcb.end_page_number,
        dcb.metadata,
        d.title AS document_title,
        d.filename,
        d.game_system,
        d.document_type,
        dp.printed_page_label,
        dp.layout_metadata AS page_layout_metadata,
        cs.heading_text AS section_heading,
        COALESCE(cs.long_summary, cs.short_summary) AS section_summary,
        (1.0 - (dcb.embedding <=> ${vectorLiteral}::vector(768))) AS rank_score
      FROM document_content_blocks dcb
      JOIN documents d ON d.id = dcb.document_id
      LEFT JOIN document_pages dp
        ON dp.id = dcb.start_page_id
        OR (dcb.start_page_id IS NULL AND dp.document_id = dcb.document_id AND dp.page_number = dcb.start_page_number AND dp.part_index = 0)
      LEFT JOIN LATERAL (
        SELECT s.heading_text, s.short_summary, s.long_summary
        FROM content_summaries s
        WHERE s.document_id = dcb.document_id
          AND s.start_page_number <= dcb.start_page_number
          AND COALESCE(s.end_page_number, s.start_page_number) >= dcb.start_page_number
        ORDER BY
          CASE s.level_type
            WHEN 'subsection' THEN 3
            WHEN 'section' THEN 2
            WHEN 'chapter' THEN 1
            ELSE 0
          END DESC,
          s.start_page_number DESC
        LIMIT 1
      ) cs ON TRUE
      WHERE dcb.embedding IS NOT NULL
      ${whereMetadataSql}
      ORDER BY dcb.embedding <=> ${vectorLiteral}::vector(768) ASC
      LIMIT ${candidatePoolSize}
    `;

    const vectorRows = (await db.execute(vectorSql)) as unknown as Array<Record<string, unknown>>;
    vectorHits = vectorRows.map(r => normalizeRowToCard(r, 0.5));
  } catch {
    // Gracefully degrade to keyword-only search if embedding host is offline or vector column isn't populated yet
  }

  if (vectorHits.length === 0) {
    return keywordHits.slice(0, limit);
  }
  if (keywordHits.length === 0) {
    return vectorHits.slice(0, limit);
  }

  const fused = reciprocalRankFusion(vectorHits, keywordHits, 60);
  return fused.slice(0, limit);
}

// ─── Small-to-Big Context Assembly Formatter ─────────────────────────────────

function buildRetrievedContextPacket(cards: readonly ArkanumSearchResultCard[]): string {
  if (cards.length === 0) {
    return "No exact matching passages were found in the Arkanum database.";
  }

  return cards
    .map((card, idx) => {
      const headerParts = [
        `[Excerpt #${idx + 1}]`,
        `Source Book: ${card.documentTitle}`,
        card.gameSystem ? `Game System: ${card.gameSystem}` : null,
        card.sectionHeading ? `Section: ${card.sectionHeading}` : null,
        card.runningHeader ? `Running Header: ${card.runningHeader}` : null,
        `Printed Page: ${card.printedPageLabel ?? String(card.pageNumber)} (PDF p.${card.pageNumber})`,
        `Block Type: ${card.blockType}`,
      ].filter(Boolean);

      const lines: string[] = [headerParts.join(" | ")];
      if (card.sectionSummary) {
        lines.push(`Parent Section Context: ${card.sectionSummary}`);
      }
      if (card.content) {
        lines.push(`Passage: ${card.content}`);
      }
      if (card.tableData) {
        const td = card.tableData;
        const tLines: string[] = [];
        if (td.caption) tLines.push(`Table Caption: ${td.caption}`);
        if (td.headers.length > 0) tLines.push(td.headers.join(" | "));
        for (const r of td.rows.slice(0, 12)) {
          if (Array.isArray(r)) {
            tLines.push(r.map(c => String(c ?? "")).join(" | "));
          } else if (r && typeof r === "object") {
            tLines.push(
              Object.entries(r as Record<string, unknown>)
                .map(([k, v]) => `${k}: ${String(v ?? "")}`)
                .join(", "),
            );
          }
        }
        lines.push(`Structured Table:\n${tLines.join("\n")}`);
      }
      return lines.join("\n");
    })
    .join("\n\n---\n\n");
}

// ─── 3. The Referee (Authoritative Rules Arbiter over Retrieved Context) ─────

/**
 * Answers a TTRPG rules question using `hybridArkanumSearch` for Small-to-Big
 * context retrieval and `invokeStage("referee", ...)` for authoritative arbitration
 * with explicit book, section, and printed page citations.
 */
export async function askTheReferee(params: AskTheRefereeParams): Promise<AskTheRefereeResult> {
  const question = (params.question ?? "").trim();
  if (!question) {
    throw new Error("A rules question is required to consult The Referee.");
  }

  const retrievedCards = await hybridArkanumSearch({
    query: question,
    gameSystem: params.gameSystem,
    limit: params.limit ?? 8,
  });

  const contextPacket = buildRetrievedContextPacket(retrievedCards);
  const refereeProfile = STAGE_PROFILES.referee;

  const userPrompt = [
    params.gameSystem ? `Target Game System: ${params.gameSystem}` : "Target Game System: Any / Inferred from Sources",
    `Rules Question: ${question}`,
    "",
    "=== RETRIEVED ARKANUM SOURCE EXCERPTS ===",
    contextPacket,
    "",
    "Provide your authoritative ruling in the required JSON schema (`ruling`, `citations`, `ambiguity_notes`, `confidence`).",
  ].join("\n");

  const stageRes = await invokeStage(
    "referee",
    [{ type: "text", text: userPrompt }],
    undefined,
    refereeProfile.canonicalPrompt,
    { prefillJson: true },
  );

  const parsed = parseJsonResponse(stageRes.content);
  const ruling =
    typeof parsed.ruling === "string" && parsed.ruling.trim()
      ? parsed.ruling.trim()
      : stageRes.content.trim();

  const rawCitations = Array.isArray(parsed.citations) ? parsed.citations : [];
  const citations: RefereeCitation[] = rawCitations
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map(c => ({
      source: String(c.source ?? "Unknown Source"),
      section: String(c.section ?? "General"),
      page: String(c.page ?? "?"),
      excerpt: String(c.excerpt ?? ""),
    }));

  // If the model omitted structured citations but we retrieved cards, attach top source citations
  if (citations.length === 0 && retrievedCards.length > 0) {
    for (const card of retrievedCards.slice(0, 3)) {
      citations.push({
        source: card.documentTitle,
        section: card.sectionHeading ?? card.runningHeader ?? card.title,
        page: card.printedPageLabel ?? String(card.pageNumber),
        excerpt: card.content.slice(0, 220),
      });
    }
  }

  const ambiguityNotes =
    typeof parsed.ambiguity_notes === "string" && parsed.ambiguity_notes.trim()
      ? parsed.ambiguity_notes.trim()
      : null;

  const confNum = Number(parsed.confidence);
  const confidence = Number.isFinite(confNum)
    ? Math.max(0, Math.min(100, Math.round(confNum)))
    : 90;

  return {
    question,
    gameSystem: params.gameSystem ?? retrievedCards[0]?.gameSystem ?? null,
    ruling,
    citations,
    ambiguityNotes,
    confidence,
    retrievedCount: retrievedCards.length,
    retrievedCards,
    model: stageRes.model,
  };
}

// ─── 4. Voice of Arkanum (RAG-Grounded Lore Weaver) ──────────────────────────

/**
 * Generates atmospheric TTRPG lore grounded in retrieved `hybridArkanumSearch`
 * passages using `invokeStage("voice_of_arkanum", ...)`.
 */
export async function generateVoiceOfArkanumLore(
  params: GenerateVoiceOfArkanumParams = {},
): Promise<GenerateVoiceOfArkanumResult> {
  const seedTopic = (params.seedTopic ?? "").trim();
  const retrievedCards = await hybridArkanumSearch({
    query: seedTopic,
    gameSystem: params.gameSystem,
    limit: params.limit ?? 6,
  });

  const contextPacket = buildRetrievedContextPacket(retrievedCards);
  const voiceProfile = STAGE_PROFILES.voice_of_arkanum;

  const userPrompt = [
    params.gameSystem ? `Preferred Game System: ${params.gameSystem}` : "Preferred Game System: Any Tabletop Realm",
    seedTopic ? `Seed Topic / Prompt: ${seedTopic}` : "Seed Topic: Channel a notable entity, relic, spell, or chronicle from the retrieved passages.",
    "",
    "=== RETRIEVED ARKANUM LORE & MECHANICS PASSAGES ===",
    contextPacket,
    "",
    "Weave atmospheric lore grounded in these passages and output the required JSON (`topic`, `lore_text`, `associated_mechanics`).",
  ].join("\n");

  const stageRes = await invokeStage(
    "voice_of_arkanum",
    [{ type: "text", text: userPrompt }],
    undefined,
    voiceProfile.canonicalPrompt,
    { prefillJson: true },
  );

  const parsed = parseJsonResponse(stageRes.content);
  const topic =
    (typeof parsed.topic === "string" && parsed.topic.trim()) ||
    seedTopic ||
    retrievedCards[0]?.title ||
    "Whispers from the Arkanum";

  const loreText =
    (typeof parsed.lore_text === "string" && parsed.lore_text.trim()) ||
    (typeof parsed.loreText === "string" && parsed.loreText.trim()) ||
    stageRes.content.trim();

  const rawMechanics = Array.isArray(parsed.associated_mechanics)
    ? parsed.associated_mechanics
    : Array.isArray(parsed.associatedMechanics)
      ? parsed.associatedMechanics
      : [];
  const associatedMechanics = rawMechanics.map(m => String(m ?? "").trim()).filter(Boolean);

  return {
    topic,
    loreText,
    associatedMechanics,
    gameSystem: params.gameSystem ?? retrievedCards[0]?.gameSystem ?? null,
    retrievedCount: retrievedCards.length,
    retrievedCards,
    model: stageRes.model,
  };
}
