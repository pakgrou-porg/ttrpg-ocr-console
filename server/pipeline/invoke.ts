import { getLlmProviderById, getStageInscriptionByStage, getSystemPromptByName, insertLlmTimingMetric, insertProviderExchangeLog, updateLlmProvider } from "../db";
import { decryptSecret } from "../crypto";
import { fetchWithRetry, PER_ATTEMPT_TIMEOUT_MS } from "../_core/fetch-retry";

// ─── Circuit Breaker ──────────────────────────────────────────────────────────
// Tracks consecutive full-call failures per provider (in-memory, process lifetime).
// After CIRCUIT_TRIP_THRESHOLD exhaustion failures the circuit opens; the provider
// is skipped entirely until the cooldown window elapses (half-open probe is then
// allowed — success resets the circuit, failure re-trips it immediately).

interface CircuitState {
  failCount: number;
  trippedAt: number | null;
  lastFailedAt: number;
}

const providerCircuit = new Map<number, CircuitState>();

const CIRCUIT_TRIP_THRESHOLD = 4;
export const CIRCUIT_COOLDOWN_MS = 60 * 1000; // 60 seconds

function getCircuit(id: number): CircuitState {
  let state = providerCircuit.get(id);
  if (!state) {
    state = { failCount: 0, trippedAt: null, lastFailedAt: 0 };
    providerCircuit.set(id, state);
  }
  return state;
}

/** Returns ms remaining in the cooldown window, or 0 if the circuit is closed/absent. */
function getCircuitCooldownRemaining(id: number): number {
  const state = providerCircuit.get(id);
  if (!state?.trippedAt) return 0;
  return Math.max(0, CIRCUIT_COOLDOWN_MS - (Date.now() - state.trippedAt));
}

function recordProviderSuccess(id: number): void {
  const state = providerCircuit.get(id);
  if (!state) return;
  const wasTripped = state.trippedAt !== null;
  state.failCount = 0;
  state.trippedAt = null;
  if (wasTripped) {
    console.log(`[circuit] Provider ${id} recovered — circuit closed.`);
  }
}

function recordProviderFailure(id: number): void {
  const state = getCircuit(id);
  state.failCount++;
  state.lastFailedAt = Date.now();
  if (state.failCount >= CIRCUIT_TRIP_THRESHOLD) {
    const wasAlreadyTripped = state.trippedAt !== null;
    state.trippedAt = Date.now();
    if (!wasAlreadyTripped) {
      console.warn(`[circuit] Provider ${id} tripped after ${state.failCount} consecutive failures. Cooling down for ${CIRCUIT_COOLDOWN_MS / 1000}s.`);
    } else {
      console.warn(`[circuit] Provider ${id} failed again in half-open state — re-tripped.`);
    }
  }
}

export interface CircuitBreakerState {
  providerId: number;
  failCount: number;
  trippedAt: number | null;
  lastFailedAt: number;
  cooldownRemainingMs: number;
}

export function getAllCircuitBreakerStates(): CircuitBreakerState[] {
  return Array.from(providerCircuit.entries()).map(([providerId, state]) => ({
    providerId,
    failCount: state.failCount,
    trippedAt: state.trippedAt,
    lastFailedAt: state.lastFailedAt,
    cooldownRemainingMs: getCircuitCooldownRemaining(providerId),
  }));
}

export interface StageContent {
  type: "text";
  text: string;
}

export interface StageImageContent {
  type: "image_url";
  image_url: { url: string };
}

export type UserContentPart = StageContent | StageImageContent;

export interface StageInvokeResult {
  content: string;
  model: string;
  tokensUsed: number;
  providerId: number;
  /** Wall-clock milliseconds from request dispatch to valid response, including retries. */
  durationMs: number;
}

export interface InvokeContext {
  pageId?: number;
  jobId?: number;
}

export interface InvokeOptions {
  /** Pre-fill the assistant turn with "{" to force immediate JSON output. */
  prefillJson?: boolean;
  /** Few-shot examples inserted before the real user message. */
  fewShotExamples?: Array<{ user: string; assistant: string }>;
  /** Merged last, overriding inscription and provider settings. */
  overrideBody?: Record<string, unknown>;
  /** Optional semantic validation after a provider returns content. */
  validateResult?: (result: StageInvokeResult) => void;
  /**
   * Reviewed content regions forwarded to the Stage Lifecycle GPU worker so it can
   * perform the same bbox-cropped inference the adapter was trained on.
   *
   * Semantics depend on `stageCropRegions`:
   *   - `true`  -> the supplied image is the FULL PAGE; the worker crops each
   *                region itself (pad 1.2%) and aggregates the per-region results.
   *   - `false` -> the supplied image is ALREADY a single region crop; the regions
   *                array carries metadata only (type / sequence / bbox) so the
   *                worker can build the training-shaped prompt.
   *
   * Ignored by ordinary HTTP providers (Asus / Halo / OpenRouter).
   */
  stageRegions?: any[];
  /** Layout metadata (columns, layout_type, etc.) forwarded to the stage worker. */
  stageLayoutMetadata?: Record<string, unknown>;
  /** Whether the worker should crop `stageRegions` out of the supplied image. */
  stageCropRegions?: boolean;
  /** Lifecycle mode forwarded to the worker (batch_ingestion | hitl_interactive). */
  stageLifecycleMode?: "batch_ingestion" | "hitl_interactive";
}

type ProviderCandidate = {
  role: "primary" | "secondary" | "cloud_fallback";
  id: number;
  withRetry: boolean;
};

function cleanModelId(modelId: unknown): string | undefined {
  if (typeof modelId !== "string") return undefined;
  const trimmed = modelId.trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function providerBaseUrl(provider: any): string {
  const host = provider.baseUrl.replace(/\/$/, "");
  const portStr = provider.port ? `:${provider.port}` : "";
  let prefix = (provider.apiPrefix ?? "/v1").replace(/\/$/, "");
  if (
    provider.providerType === "google" &&
    host.includes("generativelanguage.googleapis.com") &&
    !host.endsWith("/openai") &&
    (prefix === "/v1" || prefix === "/v1beta")
  ) {
    prefix = "/v1beta/openai";
  }
  return `${host}${portStr}${prefix}`;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local")) return true;
  if (/^(127\.|10\.)/.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  const match172 = host.match(/^172\.(\d+)\./);
  return !!match172 && Number(match172[1]) >= 16 && Number(match172[1]) <= 31;
}

function canDiscoverLoadedModel(provider: any): boolean {
  if (provider.providerType === "lm_studio" || provider.providerType === "custom") return true;
  if (provider.providerType !== "openai_compatible") return false;
  try {
    const url = new URL(provider.baseUrl);
    return isPrivateOrLocalHost(url.hostname);
  } catch {
    return false;
  }
}

async function discoverLoadedModels(provider: any, headers: Record<string, string>): Promise<string[]> {
  // For LM Studio, /api/v0/models reports `state: "loaded"` vs `"not-loaded"`,
  // whereas /v1/models lists every downloaded GGUF on disk. Prefer loaded models first.
  if (provider.providerType === "lm_studio") {
    try {
      const host = provider.baseUrl.replace(/\/$/, "");
      const portStr = provider.port ? `:${provider.port}` : "";
      const v0Res = await fetch(`${host}${portStr}/api/v0/models`, {
        headers,
        signal: AbortSignal.timeout(8_000),
      });
      if (v0Res.ok) {
        const v0Data = await v0Res.json() as { data?: Array<{ id?: string; state?: string; type?: string }> };
        const all = v0Data.data ?? [];
        const loaded = all
          .filter(m => m.state === "loaded" && m.type !== "embeddings" && m.id)
          .map(m => m.id!);
        if (loaded.length > 0) return loaded;
      }
    } catch {
      // Fall through to /v1/models
    }
  }
  const res = await fetch(`${providerBaseUrl(provider)}/models`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return [];
  const data = await res.json() as { data?: Array<{ id?: string }> };
  return (data.data ?? []).map(model => model.id).filter((id): id is string => !!id);
}

function isMissingModelResponse(status: number, body: string): boolean {
  if (status === 404 && /model[\s\S]{0,160}(does not exist|not found)/i.test(body)) return true;
  if (status === 400 && /failed to load model|model[\s\S]{0,160}(not found|not loaded|does not exist)/i.test(body)) return true;
  return false;
}

function isUnsupportedResponseFormat(status: number, body: string): boolean {
  return status === 400 && /response_format/i.test(body);
}

async function buildProviderCall(
  provider: any,
  messages: any[],
  inscription: { temperature?: number | null; maxTokens?: number | null; llmSettings?: unknown },
  options?: InvokeOptions,
): Promise<{ url: string; headers: Record<string, string>; body: Record<string, unknown>; prefillStripped: boolean }> {
  const url = `${providerBaseUrl(provider)}/chat/completions`;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (provider.encryptedApiKey) {
    try {
      const apiKey = decryptSecret({
        ciphertext: provider.encryptedApiKey,
        iv: provider.keyIv ?? "",
        authTag: provider.keyAuthTag ?? "",
      });
      headers.Authorization = `Bearer ${apiKey}`;
    } catch {
      throw new Error(`Failed to decrypt API key for provider ${provider.name}`);
    }
  }

  const body: Record<string, unknown> = {
    messages,
    temperature: inscription.temperature ?? provider.defaultTemperature ?? 0.2,
    max_tokens: inscription.maxTokens ?? 4096,
  };
  const configuredModel = cleanModelId(provider.modelId);
  if (configuredModel) body.model = configuredModel;
  if (inscription.llmSettings) Object.assign(body, inscription.llmSettings);
  if (options?.overrideBody) Object.assign(body, options.overrideBody);

  // ── Stage Lifecycle worker pass-through ────────────────────────────────────
  // Forward reviewed regions / layout metadata so the GPU worker reproduces the
  // bbox-cropped inference the adapter was trained on. Ordinary OpenAI-compatible
  // providers (Asus / Halo / OpenRouter) ignore these extra top-level keys.
  if (options?.stageRegions && Array.isArray(options.stageRegions) && options.stageRegions.length > 0) {
    body.regions = options.stageRegions;
    body.crop_regions = options.stageCropRegions ?? false;
  }
  if (options?.stageLayoutMetadata && Object.keys(options.stageLayoutMetadata).length > 0) {
    body.layout_metadata = options.stageLayoutMetadata;
  }
  if (options?.stageLifecycleMode) {
    body.lifecycle_mode = options.stageLifecycleMode;
  }

  // Strip non-chat internal metadata keys before sending to OpenAI-compatible /chat/completions
  for (const internalKey of ["lora_adapter", "vllm_max_lora_rank", "cloud_teacher_model", "dimensions"]) {
    delete body[internalKey];
  }
  const finalModel = cleanModelId(body.model);
  if (finalModel) body.model = finalModel;
  else delete body.model;

  // Extended thinking / reasoning models are incompatible with an assistant prefill turn.
  // Strip the trailing `{"role":"assistant","content":"{"}` when thinking is enabled;
  // the post-processing step already handles prepending "{" to responses that don't start with it.
  // Also covers server-side reasoning models (e.g. nemotron-*-reasoning-*) that don't expose the
  // flag in the request body but still reject assistant prefill with the same error.
  // Extended thinking / reasoning models and Google Gemini/Gemma / OpenRouter endpoints
  // are incompatible with a trailing assistant prefill turn (`{"role":"assistant","content":"{"}`).
  // Strip the trailing assistant prefill for these models/providers; parseJsonResponse and
  // response_format: json_object handle JSON extraction cleanly without double-brace corruption.
  const modelId = typeof body.model === "string" ? body.model : "";
  const shouldStripPrefill =
    "enable_thinking" in body ||
    "thinking" in body ||
    "reasoning_effort" in body ||
    provider.providerType === "google" ||
    provider.providerType === "openrouter" ||
    /\b(?:reasoning|gemini|gemma|o1|o3|o4|qwq|deepseek-r1)\b/i.test(modelId);
  let prefillStripped = false;
  if (shouldStripPrefill) {
    const msgs = body.messages as any[];
    if (msgs.length > 0 && msgs[msgs.length - 1].role === "assistant" && msgs[msgs.length - 1].content === "{") {
      body.messages = msgs.slice(0, -1);
      prefillStripped = true;
    }
  }

  return { url, headers, body, prefillStripped };
}

async function dispatchToProvider(
  stage: string,
  provider: any,
  messages: any[],
  inscription: { temperature?: number | null; maxTokens?: number | null; llmSettings?: unknown },
  options?: InvokeOptions,
  withRetry = true,
  context?: InvokeContext,
): Promise<StageInvokeResult> {
  const { url, headers, body, prefillStripped: initialPrefillStripped } = await buildProviderCall(provider, messages, inscription, options);
  let prefillStripped = initialPrefillStripped;

  const startMs = Date.now();
  const postChat = (requestBody: Record<string, unknown>) => {
    const init = { method: "POST", headers, body: JSON.stringify(requestBody) };
    return withRetry
      ? fetchWithRetry(url, init)
      : fetch(url, { ...init, signal: AbortSignal.timeout(PER_ATTEMPT_TIMEOUT_MS) });
  };

  let usedModel = typeof body.model === "string" ? body.model : undefined;
  const logFailure = (errorMessage: string) => {
    const { messages: _msgs, ...restBody } = body as any;
    logExchange({
      providerId: provider.id,
      providerName: provider.displayName ?? provider.name,
      stage,
      jobId: context?.jobId ?? null,
      pageId: context?.pageId ?? null,
      model: usedModel ?? cleanModelId(provider.modelId) ?? null,
      requestMessages: sanitizeMessagesForLog(messages),
      requestMeta: restBody as Record<string, unknown>,
      responseRaw: null,
      durationMs: Date.now() - startMs,
      tokensUsed: 0,
      success: false,
      errorMessage,
    });
  };

  let res = await postChat(body);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    if (isMissingModelResponse(res.status, errText) && canDiscoverLoadedModel(provider)) {
      const models = await discoverLoadedModels(provider, headers).catch(() => []);
      const fallbackModel = models.find(model => model === cleanModelId(provider.modelId)) ?? models[0];
      if (fallbackModel && fallbackModel !== usedModel) {
        console.warn(
          `[invoke] ${stage} provider ${provider.name} rejected model ${usedModel ?? "(none)"}; retrying loaded model ${fallbackModel}.`,
        );
        res = await postChat({ ...body, model: fallbackModel });
        usedModel = fallbackModel;
        if (res.ok) {
          updateLlmProvider(provider.id, { modelId: fallbackModel, availableModels: models } as any)
            .catch(err => console.warn(`[invoke] failed to persist discovered model for ${provider.name}: ${err?.message}`));
        }
      }
      if (!res.ok) {
        const retryText = await res.text().catch(() => "");
        const errMsg = `[${stage}] Provider ${provider.name} HTTP ${res.status}: ${retryText.slice(0, 1000)} (after model discovery: ${models.join(", ") || "none"})`;
        logFailure(errMsg);
        throw new Error(errMsg);
      }
    } else if (isUnsupportedResponseFormat(res.status, errText) && "response_format" in body) {
      // Provider rejected response_format (e.g. only accepts 'json_schema' or 'text', not 'json_object').
      // Retry without it — prefillJson + explicit user instruction still steers JSON output.
      console.warn(
        `[invoke] ${stage} provider ${provider.name} rejected response_format; retrying without it.`,
      );
      const { response_format: _rf, ...bodyWithout } = body as any;
      res = await postChat(bodyWithout);
      if (!res.ok) {
        const retryText = await res.text().catch(() => "");
        const errMsg = `[${stage}] Provider ${provider.name} HTTP ${res.status}: ${retryText.slice(0, 1000)} (after dropping response_format)`;
        logFailure(errMsg);
        throw new Error(errMsg);
      }
    } else if (res.status === 400 && /min_p|logit_bias|repetition_penalty|speculative decoding|extra_forbidden|unrecognized request argument/i.test(errText)) {
      // Provider (e.g. vLLM with speculative decoding) rejected non-standard sampling parameters like min_p or repetition_penalty.
      console.warn(
        `[invoke] ${stage} provider ${provider.name} rejected sampling parameters (${errText.slice(0, 140)}); retrying with standard OpenAI sampling keys only.`,
      );
      const { min_p: _mp, logit_bias: _lb, repetition_penalty: _rp, ...cleanBody } = body as any;
      res = await postChat(cleanBody);
      if (!res.ok) {
        const retryText = await res.text().catch(() => "");
        const errMsg = `[${stage}] Provider ${provider.name} HTTP ${res.status}: ${retryText.slice(0, 1000)} (after dropping non-standard sampling keys)`;
        logFailure(errMsg);
        throw new Error(errMsg);
      }
    } else if (res.status === 400 && /enable_thinking|assistant|last message|user role|prefill/i.test(errText)) {
      // Provider rejected the trailing assistant prefill (thinking model or Google Gemini API).
      // Retry without the trailing assistant turn.
      const msgs = body.messages as any[];
      const lastIsAssistant = msgs.length > 0 && msgs[msgs.length - 1]?.role === "assistant";
      if (lastIsAssistant) {
        console.warn(`[invoke] ${stage} provider ${provider.name} rejected assistant prefill; retrying without it.`);
        prefillStripped = true;
        res = await postChat({ ...body, messages: msgs.slice(0, -1) });
        if (!res.ok) {
          const retryText = await res.text().catch(() => "");
          const errMsg = `[${stage}] Provider ${provider.name} HTTP ${res.status}: ${retryText.slice(0, 1000)} (after dropping assistant prefill)`;
          logFailure(errMsg);
          throw new Error(errMsg);
        }
      } else {
        const errMsg = `[${stage}] Provider ${provider.name} HTTP ${res.status}: ${errText.slice(0, 1000)}`;
        logFailure(errMsg);
        throw new Error(errMsg);
      }
    } else {
      const errMsg = `[${stage}] Provider ${provider.name} HTTP ${res.status}: ${errText.slice(0, 1000)}`;
      logFailure(errMsg);
      throw new Error(errMsg);
    }
  }

  const data = await res.json() as any;
  const durationMs = Date.now() - startMs;
  const msgObj = data.choices?.[0]?.message ?? {};
  const rawContent = msgObj.content || msgObj.reasoning_content || "";
  let content = typeof rawContent === "string"
    ? rawContent
    : (rawContent as any[])
      .filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("");

  if (
    options?.prefillJson &&
    !prefillStripped &&
    !content.trimStart().startsWith("{") &&
    !content.trimStart().startsWith("```") &&
    !content.trimStart().startsWith("<think>")
  ) {
    content = "{" + content;
  }

  const resolvedModel = data.model ?? usedModel ?? cleanModelId(provider.modelId) ?? "";
  const durationMsFinal = Date.now() - startMs;

  // Strip images and log the exchange to the ring buffer (fire-and-forget).
  const { messages: _msgs, ...restBody } = body as any;
  logExchange({
    providerId: provider.id,
    providerName: provider.displayName ?? provider.name,
    stage,
    jobId: context?.jobId ?? null,
    pageId: context?.pageId ?? null,
    model: resolvedModel,
    requestMessages: sanitizeMessagesForLog(messages),
    requestMeta: restBody as Record<string, unknown>,
    responseRaw: content,
    durationMs: durationMsFinal,
    tokensUsed: data.usage?.total_tokens ?? 0,
    success: true,
  });

  return {
    content,
    model: resolvedModel,
    tokensUsed: data.usage?.total_tokens ?? 0,
    providerId: provider.id,
    durationMs: durationMsFinal,
  };
}

function logMetric(row: Parameters<typeof insertLlmTimingMetric>[0]): void {
  insertLlmTimingMetric(row).catch(err =>
    console.warn("[invoke] metric insert failed:", err?.message)
  );
}

/**
 * Replace base64 image data in a messages array with a size placeholder so
 * the exchange log row stays a manageable size (typically a few KB vs. several MB).
 */
function sanitizeMessagesForLog(messages: any[]): any[] {
  return messages.map(msg => {
    if (!Array.isArray(msg.content)) return msg;
    return {
      ...msg,
      content: msg.content.map((part: any) => {
        if (part.type !== "image_url") return part;
        const url: string = part.image_url?.url ?? "";
        const kb = Math.round(url.length * 0.75 / 1024);
        return { type: "image_url", image_url: { url: `[image omitted: ~${kb} kb]` } };
      }),
    };
  });
}

function logExchange(data: Parameters<typeof insertProviderExchangeLog>[0]): void {
  insertProviderExchangeLog(data).catch(err =>
    console.warn("[invoke] exchange log insert failed:", err?.message)
  );
}

function buildProviderOrder(inscription: any): ProviderCandidate[] {
  const candidates = [
    { role: "primary" as const, id: inscription.primaryProviderId, withRetry: true },
    { role: "secondary" as const, id: inscription.secondaryProviderId, withRetry: true },
    { role: "cloud_fallback" as const, id: inscription.fallbackProviderId, withRetry: false },
  ].filter((candidate): candidate is ProviderCandidate => typeof candidate.id === "number");

  const seen = new Set<number>();
  return candidates.filter(candidate => {
    if (seen.has(candidate.id)) return false;
    seen.add(candidate.id);
    return true;
  });
}

export async function invokeStage(
  stage: string,
  userContent: UserContentPart[],
  extraSystemContext?: string,
  fallbackSystemPrompt?: string,
  options?: InvokeOptions,
  context?: InvokeContext,
): Promise<StageInvokeResult> {
  const inscription = await getStageInscriptionByStage(stage);
  if (!inscription) throw new Error(`[CONFIG] No stage inscription configured for "${stage}". Add an inscription in Conclave -> Stage Inscriptions.`);
  if (!inscription.isActive) throw new Error(`Stage ${stage} inscription is inactive`);
  if (!inscription.primaryProviderId) throw new Error(`[CONFIG] No provider assigned to stage "${stage}". Assign a provider in Conclave -> Stage Inscriptions.`);

  let systemPrompt = "";
  if (inscription.promptName) {
    const prompt = await getSystemPromptByName(inscription.promptName);
    if (prompt?.promptText) systemPrompt = prompt.promptText;
  }
  if (!systemPrompt && fallbackSystemPrompt) {
    systemPrompt = fallbackSystemPrompt;
  }
  if (extraSystemContext) {
    systemPrompt = systemPrompt ? `${systemPrompt}\n\n${extraSystemContext}` : extraSystemContext;
  }

  const messages: any[] = [];
  if (systemPrompt.trim()) messages.push({ role: "system", content: systemPrompt });
  if (options?.fewShotExamples) {
    for (const ex of options.fewShotExamples) {
      messages.push({ role: "user", content: ex.user });
      messages.push({ role: "assistant", content: ex.assistant });
    }
  }
  messages.push({ role: "user", content: userContent });
  if (options?.prefillJson) {
    messages.push({ role: "assistant", content: "{" });
  }

  const hasImageInput = userContent.some(part => part.type === "image_url");
  const providerOrder = buildProviderOrder(inscription);
  const failures: string[] = [];
  for (const candidate of providerOrder) {
    // Skip providers whose circuit breaker is open (cooling down after repeated failures).
    const cooldownMs = getCircuitCooldownRemaining(candidate.id);
    if (cooldownMs > 0) {
      const remainingSec = Math.ceil(cooldownMs / 1000);
      const msg = `circuit breaker open — ${remainingSec}s cooldown remaining`;
      failures.push(`${candidate.role}: ${msg}`);
      console.warn(`[invoke] ${stage} skipping ${candidate.role} provider ${candidate.id}: ${msg}`);
      continue;
    }

    const provider = await getLlmProviderById(candidate.id);
    if (!provider) {
      failures.push(`${candidate.role}: provider ${candidate.id} not found`);
      continue;
    }

    if (hasImageInput && provider.supportsVision === false) {
      const msg = `provider "${provider.displayName ?? provider.name}" (${provider.baseUrl}) is text-only (supportsVision=false) and cannot process image inputs for stage "${stage}"`;
      failures.push(`${candidate.role}: ${msg}`);
      console.warn(`[invoke] ${stage} skipping ${candidate.role} ${msg}`);
      continue;
    }

    try {
      const result = await dispatchToProvider(stage, provider, messages, inscription, options, candidate.withRetry, context);
      options?.validateResult?.(result);
      recordProviderSuccess(candidate.id);
      if (candidate.role !== "primary") {
        console.log(`[invoke] ${stage} ${candidate.role} provider succeeded (model: ${result.model})`);
      }
      logMetric({
        jobId: context?.jobId,
        pageId: context?.pageId,
        stage,
        providerId: provider.id,
        providerName: provider.displayName ?? provider.name,
        model: result.model,
        durationMs: result.durationMs,
        tokensUsed: result.tokensUsed,
        isFallback: candidate.role !== "primary",
        success: true,
      });
      return result;
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      recordProviderFailure(candidate.id);
      failures.push(`${candidate.role}: ${msg.slice(0, 240)}`);
      if (candidate !== providerOrder[providerOrder.length - 1]) {
        console.warn(`[invoke] ${stage} ${candidate.role} provider failed (${msg.slice(0, 120)}), trying next provider.`);
      }
    }
  }

  throw new Error(`[${stage}] All configured providers failed. ${failures.join(" | ")}`);
}

export function parseJsonResponse(content: string): Record<string, unknown> {
  const cleaned = content
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim()
    .replace(/^\{?\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  try { return JSON.parse(cleaned); } catch {}

  const start = cleaned.indexOf("{");
  if (start !== -1) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    let lastDepth1Close = -1;

    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (esc) { esc = false; continue; }
      if (ch === "\\" && inStr) { esc = true; continue; }
      if (ch === "\"") { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === "{") depth++;
      if (ch === "}") {
        if (--depth === 0) {
          try { return JSON.parse(cleaned.slice(start, i + 1)); } catch {}
          break;
        }
        if (depth === 1) lastDepth1Close = i;
      }
    }

    if (lastDepth1Close > start) {
      const suffixes = ["]}", "], \"page_summary\": \"(truncated)\"}"];
      for (const suffix of suffixes) {
        try { return JSON.parse(cleaned.slice(start, lastDepth1Close + 1) + suffix); } catch {}
      }
    }

    const closers = ["}", "}}", "}]}", "}]}\"}"];
    for (let trim = 0; trim < Math.min(200, cleaned.length - start); trim++) {
      const candidate = cleaned.slice(start, cleaned.length - trim);
      for (const closer of closers) {
        try { return JSON.parse(candidate + closer); } catch {}
      }
    }
  }

  throw new Error(`Could not parse JSON from LLM response: ${cleaned.slice(0, 200)}`);
}
