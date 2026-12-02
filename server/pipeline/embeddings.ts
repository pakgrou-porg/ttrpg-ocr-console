/**
 * embeddings.ts — Phase 3 OpenAI-compatible & Google Gemini Matryoshka Embedding Client
 * for Evos' Infinite Kodex.
 *
 * Responsibilities (Kanban card t_3a1cb2d1 — E3):
 *   1. Calls OpenAI-compatible `/embeddings` endpoints:
 *        - Local LMStudio on Pipboy (`http://10.116.2.145:1234/v1`) serving
 *          `text-embedding-nomic-embed-text-v1.5` (768 dimensions)
 *        - Google Gemini OpenAI-compatible endpoint
 *          (`https://generativelanguage.googleapis.com/v1beta/openai/embeddings`)
 *          serving `gemini-embedding-001` or `text-embedding-004` with
 *          `dimensions: 768` (Matryoshka Representation Learning)
 *        - OpenRouter / custom OpenAI-compatible embedding endpoints
 *   2. Formats embedding input text with hierarchy + page-envelope breadcrumbs:
 *        `[Game: ...] [Book: ...] [Section: ...] [Header: ...] [Page: ...] <content>`
 *   3. Provides `embedDocumentContent(documentId: number)` to embed pending
 *      `content_summaries` and `document_content_blocks` rows into PostgreSQL
 *      `vector(768)` columns.
 */

import { sql } from "drizzle-orm";
import {
  getDb,
  getDocumentById,
  getPagesByDocumentId,
  getContentSummariesByDocument,
  getContentBlocksByDocument,
  getStageInscriptionByStage,
  getLlmProviderById,
  getAllLlmProviders,
  insertLlmTimingMetric,
} from "../db";
import { decryptSecret } from "../crypto";
import { FLEET_ENDPOINTS, FLEET_MODELS } from "./stageProfiles";
import type { ContentSummary, Document, DocumentContentBlock, DocumentPage, LlmProvider } from "../../drizzle/schema";

// ─── Constants & Types ────────────────────────────────────────────────────────

export const DEFAULT_EMBEDDING_DIMENSIONS = 768;

export interface EmbeddingBreadcrumbInput {
  gameSystem?: string | null;
  documentTitle?: string | null;
  sectionHeading?: string | null;
  runningHeader?: string | null;
  printedPageLabel?: string | number | null;
  content: string;
}

export interface EmbeddingEndpointConfig {
  providerId: number | null;
  providerName: string;
  providerType: string;
  endpointUrl: string;
  model: string;
  dimensions: number;
  bearerToken?: string;
}

export interface GenerateEmbeddingsOptions {
  endpointConfig?: Partial<EmbeddingEndpointConfig>;
  dimensions?: number;
  timeoutMs?: number;
}

export interface EmbedDocumentResult {
  documentId: number;
  providerName: string;
  model: string;
  dimensions: number;
  summariesEmbedded: number;
  summariesFailed: number;
  blocksEmbedded: number;
  blocksFailed: number;
}

// ─── Vector Literal & Breadcrumb Formatting ──────────────────────────────────

/**
 * Formats a numeric vector array as a PostgreSQL `pgvector` literal string
 * (`[0.0123,-0.0456,...]`) suitable for `::vector(768)` casts.
 */
export function toPgVectorLiteral(vector: readonly number[], expectedDimensions = DEFAULT_EMBEDDING_DIMENSIONS): string {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error("Cannot format empty embedding vector for pgvector.");
  }
  const normalized: number[] = [];
  for (let i = 0; i < expectedDimensions; i++) {
    const raw = Number(vector[i] ?? 0);
    normalized.push(Number.isFinite(raw) ? raw : 0);
  }
  return `[${normalized.join(",")}]`;
}

function cleanLabel(value: string | number | null | undefined, fallback: string): string {
  if (value === null || value === undefined) return fallback;
  const cleaned = String(value).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!cleaned || cleaned === "[unnumbered]") return fallback;
  return cleaned;
}

/**
 * Formats embedding input text with hierarchy and page-envelope breadcrumbs:
 * `[Game: ...] [Book: ...] [Section: ...] [Header: ...] [Page: ...] <content>`
 */
export function formatEmbeddingBreadcrumbText(input: EmbeddingBreadcrumbInput): string {
  const game = cleanLabel(input.gameSystem, "Unknown Game");
  const book = cleanLabel(input.documentTitle, "Untitled Tome");
  const section = cleanLabel(input.sectionHeading, "General");
  const header = cleanLabel(input.runningHeader, section);
  const page = cleanLabel(input.printedPageLabel, "?");
  const body = String(input.content ?? "").trim();

  return `[Game: ${game}] [Book: ${book}] [Section: ${section}] [Header: ${header}] [Page: ${page}] ${body}`.trim();
}

/**
 * Formats a `document_content_blocks` row (including structured `tableData` when present)
 * into breadcrumb-prefixed text ready for embedding.
 */
export function formatBlockForEmbedding(
  block: Pick<DocumentContentBlock, "blockType" | "content" | "tableData" | "startPageNumber" | "endPageNumber" | "metadata">,
  context: {
    doc?: Pick<Document, "title" | "filename" | "gameSystem"> | null;
    sectionHeading?: string | null;
    page?: Pick<DocumentPage, "printedPageLabel" | "layoutMetadata"> | null;
  },
): string {
  const meta = (block.metadata ?? {}) as Record<string, unknown>;
  const pageLayoutMeta = ((context.page?.layoutMetadata ?? {}) as Record<string, unknown>);

  const runningHeader =
    (typeof meta.runningHeader === "string" && meta.runningHeader.trim()) ||
    (typeof pageLayoutMeta.running_header === "string" && pageLayoutMeta.running_header.trim()) ||
    null;

  const printedPageLabel =
    (typeof meta.printedPageLabel === "string" && meta.printedPageLabel.trim()) ||
    (typeof context.page?.printedPageLabel === "string" && context.page.printedPageLabel.trim()) ||
    String(block.startPageNumber ?? "?");

  const parts: string[] = [];
  if (typeof meta.term === "string" && meta.term.trim()) {
    parts.push(`Rule Term: ${meta.term.trim()}`);
  }
  if (block.content && block.content.trim()) {
    parts.push(block.content.trim());
  }
  if (block.tableData) {
    const td = block.tableData;
    const tableLines: string[] = [];
    if (td.caption) tableLines.push(`Table: ${td.caption}`);
    if (Array.isArray(td.headers) && td.headers.length > 0) {
      tableLines.push(td.headers.map(h => String(h ?? "")).join(" | "));
    }
    if (Array.isArray(td.rows)) {
      for (const row of td.rows.slice(0, 20)) {
        if (Array.isArray(row)) {
          tableLines.push(row.map(c => String(c ?? "")).join(" | "));
        } else if (row && typeof row === "object") {
          tableLines.push(
            Object.entries(row as Record<string, unknown>)
              .map(([k, v]) => `${k}: ${String(v ?? "")}`)
              .join(", "),
          );
        }
      }
    }
    const tableText = tableLines.join("\n").trim();
    if (tableText && !parts.includes(tableText)) {
      parts.push(tableText);
    }
  }

  return formatEmbeddingBreadcrumbText({
    gameSystem: context.doc?.gameSystem ?? null,
    documentTitle: context.doc?.title ?? context.doc?.filename ?? null,
    sectionHeading: context.sectionHeading ?? null,
    runningHeader,
    printedPageLabel,
    content: parts.join("\n\n"),
  });
}

/**
 * Formats a `content_summaries` row into breadcrumb-prefixed text ready for embedding.
 */
export function formatSummaryForEmbedding(
  summary: Pick<ContentSummary, "levelType" | "headingText" | "shortSummary" | "longSummary" | "keyTerms" | "keyEntities" | "startPageNumber" | "endPageNumber" | "pageSegments">,
  context: {
    doc?: Pick<Document, "title" | "filename" | "gameSystem"> | null;
    runningHeader?: string | null;
    printedPageLabel?: string | null;
  },
): string {
  const segments = Array.isArray(summary.pageSegments) ? summary.pageSegments : [];
  const segmentPageLabel =
    segments.length > 0
      ? segments
          .map(seg => {
            const pStart = seg.printedStart ?? String(seg.startPageNumber);
            const pEnd = seg.printedEnd ?? String(seg.endPageNumber);
            return pStart === pEnd ? pStart : `${pStart}-${pEnd}`;
          })
          .join(", ")
      : summary.endPageNumber && summary.endPageNumber !== summary.startPageNumber
        ? `${summary.startPageNumber}-${summary.endPageNumber}`
        : String(summary.startPageNumber);

  const printedPageLabel = context.printedPageLabel ?? segmentPageLabel;

  const contentParts: string[] = [];
  if (summary.headingText) contentParts.push(`${summary.levelType.toUpperCase()}: ${summary.headingText}`);
  if (summary.shortSummary) contentParts.push(summary.shortSummary);
  if (summary.longSummary && summary.longSummary !== summary.shortSummary) {
    contentParts.push(summary.longSummary);
  }
  const keyTerms = Array.isArray(summary.keyTerms) ? summary.keyTerms.filter(Boolean) : [];
  const keyEntities = Array.isArray(summary.keyEntities) ? summary.keyEntities.filter(Boolean) : [];
  if (keyTerms.length > 0) contentParts.push(`Key Terms: ${keyTerms.join(", ")}`);
  if (keyEntities.length > 0) contentParts.push(`Key Entities: ${keyEntities.join(", ")}`);

  return formatEmbeddingBreadcrumbText({
    gameSystem: context.doc?.gameSystem ?? null,
    documentTitle: context.doc?.title ?? context.doc?.filename ?? null,
    sectionHeading: summary.headingText ?? summary.levelType,
    runningHeader: context.runningHeader ?? summary.headingText ?? null,
    printedPageLabel,
    content: contentParts.join("\n"),
  });
}

// ─── Endpoint Resolution & OpenAI-Compatible Embeddings Dispatch ─────────────

/**
 * Normalizes a provider's baseUrl/port/apiPrefix into the full `/embeddings` URL.
 */
export function buildEmbeddingsEndpointUrl(provider: {
  baseUrl: string;
  port?: number | null;
  apiPrefix?: string | null;
  providerType?: string | null;
}): string {
  const rawBase = provider.baseUrl.replace(/\/$/, "");
  if (rawBase.endsWith("/embeddings")) {
    return rawBase;
  }
  const portStr = provider.port ? `:${provider.port}` : "";
  let prefix = (provider.apiPrefix ?? "/v1").replace(/\/$/, "");
  if (
    (provider.providerType === "google" || rawBase.includes("generativelanguage.googleapis.com")) &&
    rawBase.includes("generativelanguage.googleapis.com") &&
    !rawBase.endsWith("/openai") &&
    (prefix === "/v1" || prefix === "/v1beta" || prefix === "")
  ) {
    prefix = "/v1beta/openai";
  }
  const baseWithPrefix = rawBase.endsWith(prefix) ? rawBase : `${rawBase}${portStr}${prefix}`;
  return `${baseWithPrefix.replace(/\/$/, "")}/embeddings`;
}

function decryptProviderApiKey(provider: Partial<LlmProvider>): string | undefined {
  if (!provider.encryptedApiKey) return undefined;
  try {
    return decryptSecret({
      ciphertext: provider.encryptedApiKey,
      iv: provider.keyIv ?? "",
      authTag: provider.keyAuthTag ?? "",
    });
  } catch {
    return undefined;
  }
}

function toConfigFromProvider(
  provider: LlmProvider,
  inscriptionSettings?: Record<string, unknown> | null,
): EmbeddingEndpointConfig {
  const settings = inscriptionSettings ?? {};
  const rawModel =
    (typeof settings.model === "string" && settings.model.trim()) ||
    (typeof provider.modelId === "string" && provider.modelId.trim()) ||
    (provider.providerType === "google"
      ? FLEET_MODELS.GOOGLE_EMBEDDING
      : FLEET_MODELS.LOCAL_NOMIC_EMBED);

  const dimsRaw = Number(settings.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS);
  const dimensions = Number.isFinite(dimsRaw) && dimsRaw > 0 ? Math.round(dimsRaw) : DEFAULT_EMBEDDING_DIMENSIONS;

  return {
    providerId: provider.id,
    providerName: provider.displayName ?? provider.name,
    providerType: provider.providerType,
    endpointUrl: buildEmbeddingsEndpointUrl(provider),
    model: rawModel,
    dimensions,
    bearerToken: decryptProviderApiKey(provider),
  };
}

/**
 * Resolves the active ordered list of embedding endpoint candidates from:
 *   1. `stage_inscriptions` for `"embedding_generation"` (primary -> secondary -> fallback)
 *   2. Any active `llm_providers` row with `supportsEmbedding = true`
 *   3. Environment fallback (`GEMINI_API_KEY` / `GOOGLE_API_KEY` -> Google `gemini-embedding-001` 768d,
 *      or default Pipboy LMStudio `http://10.116.2.145:1234/v1/embeddings` with `text-embedding-nomic-embed-text-v1.5`).
 */
export async function resolveEmbeddingEndpointCandidates(): Promise<EmbeddingEndpointConfig[]> {
  const candidates: EmbeddingEndpointConfig[] = [];
  const seenProviderIds = new Set<number>();

  try {
    const inscription = await getStageInscriptionByStage("embedding_generation");
    if (inscription && inscription.isActive) {
      const settings = (inscription.llmSettings ?? {}) as Record<string, unknown>;
      const providerIds = [
        inscription.primaryProviderId,
        inscription.secondaryProviderId,
        inscription.fallbackProviderId,
      ].filter((id): id is number => typeof id === "number");

      for (const pid of providerIds) {
        if (seenProviderIds.has(pid)) continue;
        const provider = await getLlmProviderById(pid);
        if (provider && provider.isActive) {
          seenProviderIds.add(pid);
          candidates.push(toConfigFromProvider(provider, settings));
        }
      }
    }
  } catch {
    // Database may not be initialized in unit test environments
  }

  try {
    const allProviders = await getAllLlmProviders();
    for (const provider of allProviders) {
      if (!provider.isActive || !provider.supportsEmbedding) continue;
      if (seenProviderIds.has(provider.id)) continue;
      seenProviderIds.add(provider.id);
      candidates.push(toConfigFromProvider(provider));
    }
  } catch {
    // Ignore DB lookup errors in offline/test mode
  }

  // Cloud env key fallback if configured
  const googleKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (googleKey) {
    candidates.push({
      providerId: null,
      providerName: "google-gemini-embedding-env",
      providerType: "google",
      endpointUrl: `${FLEET_ENDPOINTS.GOOGLE_OPENAI}/embeddings`,
      model: FLEET_MODELS.GOOGLE_EMBEDDING,
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      bearerToken: googleKey,
    });
  }

  // Default LAN Pipboy LMStudio Nomic v1.5 fallback
  if (candidates.length === 0) {
    candidates.push({
      providerId: null,
      providerName: "pipboy-nomic-embed",
      providerType: "lm_studio",
      endpointUrl: `${FLEET_ENDPOINTS.PIPBOY_LMSTUDIO}/embeddings`,
      model: FLEET_MODELS.LOCAL_NOMIC_EMBED,
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    });
  }

  return candidates;
}

/**
 * Normalizes a vector to `targetDimensions` (Matryoshka slicing + L2 renormalization
 * when a provider returns a wider vector such as 1536d or 3072d, or zero-padding if shorter).
 */
export function normalizeEmbeddingDimension(
  vector: number[],
  targetDimensions = DEFAULT_EMBEDDING_DIMENSIONS,
): number[] {
  if (vector.length === targetDimensions) {
    return vector.map(v => (Number.isFinite(Number(v)) ? Number(v) : 0));
  }
  const sliced = vector.slice(0, targetDimensions).map(v => (Number.isFinite(Number(v)) ? Number(v) : 0));
  while (sliced.length < targetDimensions) {
    sliced.push(0);
  }
  // L2 re-normalize after Matryoshka truncation so cosine similarity remains well-calibrated
  let normSq = 0;
  for (const v of sliced) normSq += v * v;
  const norm = Math.sqrt(normSq);
  if (norm > 1e-12) {
    return sliced.map(v => v / norm);
  }
  return sliced;
}

async function callSingleEmbeddingsEndpoint(
  inputs: string[],
  config: EmbeddingEndpointConfig,
  timeoutMs = 30_000,
): Promise<{ vectors: number[][]; model: string; tokensUsed: number; durationMs: number }> {
  const startMs = Date.now();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.bearerToken) {
    headers.Authorization = `Bearer ${config.bearerToken}`;
  }

  const isGoogleOrMrlModel =
    config.providerType === "google" ||
    config.endpointUrl.includes("generativelanguage.googleapis.com") ||
    /gemini-embedding|text-embedding-004|text-embedding-3|nomic-embed/i.test(config.model);

  const requestBody: Record<string, unknown> = {
    model: config.model,
    input: inputs.length === 1 ? inputs[0] : inputs,
  };
  if (isGoogleOrMrlModel && config.dimensions) {
    requestBody.dimensions = config.dimensions;
  }

  let res = await fetch(config.endpointUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(timeoutMs),
  });

  // Some local OpenAI-compatible servers reject the `dimensions` parameter with HTTP 400;
  // retry once without `dimensions` and slice via Matryoshka normalization.
  if (!res.ok && res.status === 400 && "dimensions" in requestBody) {
    const errText = await res.text().catch(() => "");
    if (/dimensions/i.test(errText)) {
      const { dimensions: _dim, ...bodyWithoutDims } = requestBody;
      res = await fetch(config.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyWithoutDims),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } else {
      throw new Error(
        `[embedding_generation] Provider ${config.providerName} HTTP ${res.status}: ${errText.slice(0, 500)}`,
      );
    }
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `[embedding_generation] Provider ${config.providerName} HTTP ${res.status}: ${errText.slice(0, 500)}`,
    );
  }

  const payload = (await res.json()) as {
    data?: Array<{ embedding?: number[]; index?: number }>;
    model?: string;
    usage?: { total_tokens?: number };
  };

  const rows = Array.isArray(payload.data) ? [...payload.data] : [];
  if (rows.length === 0) {
    throw new Error(`[embedding_generation] Provider ${config.providerName} returned no embedding vectors.`);
  }

  rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const targetDims = config.dimensions || DEFAULT_EMBEDDING_DIMENSIONS;
  const vectors = rows.map(row => {
    if (!Array.isArray(row.embedding) || row.embedding.length === 0) {
      throw new Error(`[embedding_generation] Provider ${config.providerName} returned an invalid embedding array.`);
    }
    return normalizeEmbeddingDimension(row.embedding, targetDims);
  });

  return {
    vectors,
    model: payload.model ?? config.model,
    tokensUsed: payload.usage?.total_tokens ?? 0,
    durationMs: Date.now() - startMs,
  };
}

/**
 * Generates 768-dimensional embeddings for one or more input strings across
 * configured OpenAI-compatible `/embeddings` endpoints (local LMStudio Nomic v1.5,
 * Google Gemini `gemini-embedding-001` MRL 768d, or OpenRouter).
 */
export async function generateEmbeddings(
  inputs: string[],
  options?: GenerateEmbeddingsOptions,
): Promise<{
  vectors: number[][];
  model: string;
  providerName: string;
  dimensions: number;
  tokensUsed: number;
}> {
  if (inputs.length === 0) {
    return {
      vectors: [],
      model: options?.endpointConfig?.model ?? FLEET_MODELS.LOCAL_NOMIC_EMBED,
      providerName: options?.endpointConfig?.providerName ?? "none",
      dimensions: options?.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS,
      tokensUsed: 0,
    };
  }

  const targetDims = options?.dimensions ?? options?.endpointConfig?.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const candidates: EmbeddingEndpointConfig[] = options?.endpointConfig?.endpointUrl
    ? [
        {
          providerId: options.endpointConfig.providerId ?? null,
          providerName: options.endpointConfig.providerName ?? "custom-embedding",
          providerType: options.endpointConfig.providerType ?? "openai_compatible",
          endpointUrl: options.endpointConfig.endpointUrl,
          model: options.endpointConfig.model ?? FLEET_MODELS.LOCAL_NOMIC_EMBED,
          dimensions: targetDims,
          bearerToken: options.endpointConfig.bearerToken,
        },
      ]
    : await resolveEmbeddingEndpointCandidates();

  const errors: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = { ...candidates[i], dimensions: targetDims };
    try {
      const result = await callSingleEmbeddingsEndpoint(inputs, candidate, options?.timeoutMs);
      if (candidate.providerId) {
        insertLlmTimingMetric({
          stage: "embedding_generation",
          providerId: candidate.providerId,
          providerName: candidate.providerName,
          model: result.model,
          durationMs: result.durationMs,
          tokensUsed: result.tokensUsed,
          isFallback: i > 0,
          success: true,
        }).catch(() => {});
      }
      return {
        vectors: result.vectors,
        model: result.model,
        providerName: candidate.providerName,
        dimensions: targetDims,
        tokensUsed: result.tokensUsed,
      };
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      errors.push(`${candidate.providerName}: ${msg}`);
      if (candidate.providerId) {
        insertLlmTimingMetric({
          stage: "embedding_generation",
          providerId: candidate.providerId,
          providerName: candidate.providerName,
          model: candidate.model,
          durationMs: 0,
          tokensUsed: 0,
          isFallback: i > 0,
          success: false,
          errorMessage: msg.slice(0, 500),
        }).catch(() => {});
      }
    }
  }

  throw new Error(`[embedding_generation] All embedding providers failed: ${errors.join(" | ")}`);
}

/**
 * Convenience helper to embed a single query or passage string into a 768-d vector.
 */
export async function generateEmbedding(
  text: string,
  options?: GenerateEmbeddingsOptions,
): Promise<number[]> {
  const res = await generateEmbeddings([text], options);
  return res.vectors[0];
}

// ─── Document Content & Summary Embedding Pipeline ───────────────────────────

/**
 * Finds the best matching `ContentSummary` heading for a given page number
 * (checking both contiguous `[startPageNumber..endPageNumber]` and magazine `pageSegments`).
 */
export function findSectionHeadingForPage(
  pageNumber: number,
  summaries: ReadonlyArray<Pick<ContentSummary, "levelType" | "headingText" | "startPageNumber" | "endPageNumber" | "pageSegments">>,
): string | null {
  const LEVEL_PRIORITY: Record<string, number> = {
    subsection: 3,
    section: 2,
    chapter: 1,
    appendix: 1,
    page: 0,
  };

  let bestHeading: string | null = null;
  let bestPriority = -1;

  for (const s of summaries) {
    if (!s.headingText) continue;
    const segments = Array.isArray(s.pageSegments) && s.pageSegments.length > 0
      ? s.pageSegments
      : [{ startPageNumber: s.startPageNumber, endPageNumber: s.endPageNumber ?? s.startPageNumber }];

    const matchesPage = segments.some(
      seg => pageNumber >= seg.startPageNumber && pageNumber <= (seg.endPageNumber ?? seg.startPageNumber),
    );
    if (!matchesPage) continue;

    const priority = LEVEL_PRIORITY[s.levelType] ?? 0;
    if (priority >= bestPriority) {
      bestPriority = priority;
      bestHeading = s.headingText;
    }
  }

  return bestHeading;
}

/**
 * Embeds all pending `content_summaries` and `document_content_blocks` for `documentId`
 * into PostgreSQL `pgvector` `vector(768)` columns, formatting each chunk with
 * hierarchy and page-envelope breadcrumbs (`[Game: ...] [Book: ...] [Section: ...] [Header: ...] [Page: ...]`).
 */
export async function embedDocumentContent(
  documentId: number,
  options?: GenerateEmbeddingsOptions & { batchSize?: number; forceReembed?: boolean },
): Promise<EmbedDocumentResult> {
  const db = await getDb();
  if (!db) {
    throw new Error("Database not available for embedDocumentContent");
  }

  const doc = await getDocumentById(documentId);
  if (!doc) {
    throw new Error(`Document ${documentId} not found`);
  }

  const [pages, summaries, blocks] = await Promise.all([
    getPagesByDocumentId(documentId),
    getContentSummariesByDocument(documentId),
    getContentBlocksByDocument(documentId),
  ]);

  const primaryPages = pages.filter(p => (p.partIndex ?? 0) === 0);
  const pageById = new Map(pages.map(p => [p.id, p]));
  const pageByNumber = new Map(primaryPages.map(p => [p.pageNumber, p]));

  const force = options?.forceReembed ?? false;
  const batchSize = Math.max(1, Math.min(64, options?.batchSize ?? 16));

  let providerName = "none";
  let modelUsed = FLEET_MODELS.LOCAL_NOMIC_EMBED as string;
  const dimensions = options?.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  let summariesEmbedded = 0;
  let summariesFailed = 0;
  let blocksEmbedded = 0;
  let blocksFailed = 0;

  // 1. Embed pending content_summaries
  const pendingSummaries = summaries.filter(s => {
    const hasText = Boolean((s.shortSummary && s.shortSummary.trim()) || (s.longSummary && s.longSummary.trim()) || (s.headingText && s.headingText.trim()));
    if (!hasText) return false;
    return force || s.embeddingStatus !== "embedded";
  });

  for (let i = 0; i < pendingSummaries.length; i += batchSize) {
    const batch = pendingSummaries.slice(i, i + batchSize);
    const texts = batch.map(summary => {
      const startPage = pageById.get(summary.startPageId) ?? pageByNumber.get(summary.startPageNumber);
      const layoutMeta = ((startPage?.layoutMetadata ?? {}) as Record<string, unknown>);
      const runningHeader =
        typeof layoutMeta.running_header === "string" && layoutMeta.running_header.trim()
          ? layoutMeta.running_header.trim()
          : summary.headingText ?? null;
      return formatSummaryForEmbedding(summary, {
        doc,
        runningHeader,
        printedPageLabel: startPage?.printedPageLabel ?? null,
      });
    });

    try {
      const res = await generateEmbeddings(texts, options);
      providerName = res.providerName;
      modelUsed = res.model;

      for (let j = 0; j < batch.length; j++) {
        const summary = batch[j];
        const vectorLiteral = toPgVectorLiteral(res.vectors[j], dimensions);
        await db.execute(sql`
          UPDATE content_summaries
          SET embedding = ${vectorLiteral}::vector(768),
              embedding_status = 'embedded',
              updated_at = NOW()
          WHERE id = ${summary.id}
        `);
        summariesEmbedded++;
      }
    } catch (err) {
      console.warn(`[embeddings] Failed to embed summary batch for doc ${documentId}:`, (err as Error)?.message ?? err);
      for (const summary of batch) {
        summariesFailed++;
        await db.execute(sql`
          UPDATE content_summaries
          SET embedding_status = 'failed',
              updated_at = NOW()
          WHERE id = ${summary.id}
        `).catch(() => {});
      }
    }
  }

  // 2. Embed pending document_content_blocks
  const embeddableBlocks = blocks.filter(b => {
    const hasContent = Boolean((b.content && b.content.trim()) || b.tableData);
    if (!hasContent) return false;
    const status = (b as Record<string, unknown>).embeddingStatus as string | undefined;
    return force || status !== "embedded";
  });

  for (let i = 0; i < embeddableBlocks.length; i += batchSize) {
    const batch = embeddableBlocks.slice(i, i + batchSize);
    const texts = batch.map(block => {
      const page =
        (block.startPageId ? pageById.get(block.startPageId) : undefined) ??
        pageByNumber.get(block.startPageNumber);
      const sectionHeading = findSectionHeadingForPage(block.startPageNumber, summaries);
      return formatBlockForEmbedding(block, {
        doc,
        sectionHeading,
        page,
      });
    });

    try {
      const res = await generateEmbeddings(texts, options);
      providerName = res.providerName;
      modelUsed = res.model;

      for (let j = 0; j < batch.length; j++) {
        const block = batch[j];
        const vectorLiteral = toPgVectorLiteral(res.vectors[j], dimensions);
        await db.execute(sql`
          UPDATE document_content_blocks
          SET embedding = ${vectorLiteral}::vector(768),
              embedding_status = 'embedded',
              updated_at = NOW()
          WHERE id = ${block.id}
        `);
        blocksEmbedded++;
      }
    } catch (err) {
      console.warn(`[embeddings] Failed to embed block batch for doc ${documentId}:`, (err as Error)?.message ?? err);
      for (const block of batch) {
        blocksFailed++;
        await db.execute(sql`
          UPDATE document_content_blocks
          SET embedding_status = 'failed',
              updated_at = NOW()
          WHERE id = ${block.id}
        `).catch(() => {});
      }
    }
  }

  return {
    documentId,
    providerName,
    model: modelUsed,
    dimensions,
    summariesEmbedded,
    summariesFailed,
    blocksEmbedded,
    blocksFailed,
  };
}
