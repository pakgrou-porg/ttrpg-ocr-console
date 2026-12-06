/**
 * Evos' Infinite Kodex — On-Demand Stage Model Lifecycle Runner
 * =============================================================
 * Coordinates on-demand model activation, inference execution, LoRA adapter
 * hot-swapping across shared base models, and deterministic deactivation /
 * VRAM release across the 5 core pipeline stages:
 *
 *   1. `layout_analysis`      -> `kodex-layout-lora` (`unsloth/gemma-4-E4B-it` QLoRA)
 *   2. `bbox_detection`       -> `kodex-vision-bbox-detector` (`PekingU/rtdetr_v2_r50vd` 2D Detector)
 *   3. `tabular_extraction`   -> `kodex-tabular-lora` (`unsloth/Qwen3.5-4B` QLoRA, bbox-cropped)
 *   4. `ocr_extraction`       -> `kodex-ocr-lora` (`unsloth/Qwen3.5-4B` QLoRA, bbox-cropped)
 *   5. `content_break_detect` -> `kodex-breaks-lora` (`unsloth/Qwen3.5-4B` QLoRA, 15-page TOC grounded)
 *
 * Supports two workload patterns:
 *   - `batch_ingestion`:
 *       Stage-phased execution for document ingestion (`activate stage model ->
 *       process all pages in block for that stage -> hot-swap adapter if the
 *       next stage shares the same base model family, or immediately deactivate
 *       and release VRAM before activating the next stage`).
 *   - `hitl_interactive`:
 *       Keep-warm session lease for interactive HITL review ("Save + OCR" in
 *       Trials of Truth). Keeps the active stage model warm for `keepWarmTtlMs`
 *       (10 min for the 171 MB RT-DETR-v2 detector, 5 min for 4B VLM LoRAs) so
 *       back-to-back single-page reviews do not pay cold-load latency, then
 *       automatically deactivates when the reviewer session goes idle.
 */

import { existsSync } from "fs";
import { join } from "path";

export type LifecycleStageName =
  | "layout_analysis"
  | "bbox_detection"
  | "tabular_extraction"
  | "ocr_extraction"
  | "content_break_detect";

export type BaseModelFamily =
  | "gemma4_e4b_vlm"
  | "rtdetrv2_detector"
  | "qwen35_4b_vlm";

export type LifecycleExecutionMode = "batch_ingestion" | "hitl_interactive";

export type LifecycleTransitionAction =
  | "activate"
  | "reuse_active"
  | "hot_swap_adapter"
  | "deactivate"
  | "stage_switch_unload"
  | "hitl_lease_expired";

export interface StageLifecycleModelDescriptor {
  stage: LifecycleStageName;
  adapterId: string;
  displayName: string;
  baseModelId: string;
  baseModelFamily: BaseModelFamily;
  executionKind: "vlm_lora" | "vision_detector_2d";
  cropRegions: boolean;
  defaultMaxNewTokens: number;
  estimatedVramMb: number;
  batchUnloadOnStageComplete: boolean;
  hitlKeepWarmTtlMs: number;
  valCompositeScore: number;
  testCompositeScore: number;
}

export const STAGE_LIFECYCLE_MODELS: Record<LifecycleStageName, StageLifecycleModelDescriptor> = {
  layout_analysis: {
    stage: "layout_analysis",
    adapterId: "kodex-layout-lora",
    displayName: "Kodex Layout LoRA (Gemma-4 E4B QLoRA)",
    baseModelId: "unsloth/gemma-4-E4B-it",
    baseModelFamily: "gemma4_e4b_vlm",
    executionKind: "vlm_lora",
    cropRegions: false,
    defaultMaxNewTokens: 512,
    estimatedVramMb: 3200,
    batchUnloadOnStageComplete: true,
    hitlKeepWarmTtlMs: 5 * 60 * 1000, // 5 minutes
    valCompositeScore: 0.7389,
    testCompositeScore: 0.7908,
  },
  bbox_detection: {
    stage: "bbox_detection",
    adapterId: "kodex-vision-bbox-detector",
    displayName: "Kodex Vision BBox Detector (RT-DETR-v2-R50vd 640x640)",
    baseModelId: "PekingU/rtdetr_v2_r50vd",
    baseModelFamily: "rtdetrv2_detector",
    executionKind: "vision_detector_2d",
    cropRegions: false,
    defaultMaxNewTokens: 2048,
    estimatedVramMb: 180,
    batchUnloadOnStageComplete: true,
    hitlKeepWarmTtlMs: 10 * 60 * 1000, // 10 minutes (only ~180 MB VRAM)
    valCompositeScore: 0.8287,
    testCompositeScore: 0.8082,
  },
  tabular_extraction: {
    stage: "tabular_extraction",
    adapterId: "kodex-tabular-lora",
    displayName: "Kodex Tabular LoRA (Qwen3.5-4B BBox-Cropped QLoRA)",
    baseModelId: "unsloth/Qwen3.5-4B",
    baseModelFamily: "qwen35_4b_vlm",
    executionKind: "vlm_lora",
    cropRegions: true,
    defaultMaxNewTokens: 1536,
    estimatedVramMb: 3100,
    batchUnloadOnStageComplete: false, // Can hot-swap to ocr_extraction / content_break_detect
    hitlKeepWarmTtlMs: 5 * 60 * 1000,
    valCompositeScore: 0.7684,
    testCompositeScore: 0.8047,
  },
  ocr_extraction: {
    stage: "ocr_extraction",
    adapterId: "kodex-ocr-lora",
    displayName: "Kodex OCR LoRA (Qwen3.5-4B BBox-Cropped Prose QLoRA)",
    baseModelId: "unsloth/Qwen3.5-4B",
    baseModelFamily: "qwen35_4b_vlm",
    executionKind: "vlm_lora",
    cropRegions: true,
    defaultMaxNewTokens: 1536,
    estimatedVramMb: 3100,
    batchUnloadOnStageComplete: false, // Shares Qwen3.5-4B base with tabular_extraction & content_break_detect
    hitlKeepWarmTtlMs: 5 * 60 * 1000,
    valCompositeScore: 0.7224,
    testCompositeScore: 0.7235,
  },
  content_break_detect: {
    stage: "content_break_detect",
    adapterId: "kodex-breaks-lora",
    displayName: "Kodex Breaks LoRA (Qwen3.5-4B 15-Page TOC Skeleton QLoRA)",
    baseModelId: "unsloth/Qwen3.5-4B",
    baseModelFamily: "qwen35_4b_vlm",
    executionKind: "vlm_lora",
    cropRegions: false,
    defaultMaxNewTokens: 768,
    estimatedVramMb: 3100,
    batchUnloadOnStageComplete: true, // Last stage in pipeline -> always unload on completion
    hitlKeepWarmTtlMs: 5 * 60 * 1000,
    valCompositeScore: 0.5988,
    testCompositeScore: 0.6256,
  },
};

export const CANONICAL_LIFECYCLE_STAGE_ORDER: LifecycleStageName[] = [
  "layout_analysis",
  "bbox_detection",
  "tabular_extraction",
  "ocr_extraction",
  "content_break_detect",
];

export function isLifecycleManagedStage(stage: string): stage is LifecycleStageName {
  return stage in STAGE_LIFECYCLE_MODELS;
}

/**
 * Returns true when transitioning from `fromStage` to `toStage` can hot-swap
 * the PEFT LoRA adapter in memory without unloading the underlying base model.
 */
export function canHotSwapBetweenStages(
  fromStage: LifecycleStageName | null,
  toStage: LifecycleStageName | null,
): boolean {
  if (!fromStage || !toStage) return false;
  if (fromStage === toStage) return true;
  const a = STAGE_LIFECYCLE_MODELS[fromStage];
  const b = STAGE_LIFECYCLE_MODELS[toStage];
  return (
    a.executionKind === "vlm_lora" &&
    b.executionKind === "vlm_lora" &&
    a.baseModelFamily === b.baseModelFamily
  );
}

/**
 * Resolves the on-disk directory containing the promoted model/adapter weights.
 */
export function resolvePromotedModelDir(adapterId: string): string {
  const candidates = [
    process.env.KODEX_PROMOTED_MODELS_DIR
      ? join(process.env.KODEX_PROMOTED_MODELS_DIR, adapterId)
      : null,
    join("/app/workspace/models/loras", adapterId),
    join("/home/karlm/kodex/models/loras", adapterId),
    join(process.cwd(), "runs", "promoted", adapterId),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1]!;
}

export interface LifecycleTransitionRecord {
  timestamp: string;
  action: LifecycleTransitionAction;
  fromStage: LifecycleStageName | null;
  toStage: LifecycleStageName | null;
  adapterId: string | null;
  baseModelFamily: BaseModelFamily | null;
  mode: LifecycleExecutionMode;
  durationMs: number;
  reason?: string;
}

export interface LifecycleRunnerStatus {
  state: "inactive" | "active";
  activeStage: LifecycleStageName | null;
  activeAdapterId: string | null;
  activeBaseModelId: string | null;
  activeBaseModelFamily: BaseModelFamily | null;
  loadedAdapters: string[];
  mode: LifecycleExecutionMode | null;
  activatedAt: string | null;
  lastUsedAt: string | null;
  leaseExpiresAt: string | null;
  estimatedVramMb: number;
  daemonEndpointUrl: string | null;
  transitions: LifecycleTransitionRecord[];
}

export interface StagePhasePlanItem {
  stage: LifecycleStageName;
  adapterId: string;
  baseModelFamily: BaseModelFamily;
  activationStrategy: "cold_load" | "reuse_active" | "hot_swap_adapter";
  deactivationAfterStage: "unload_vram" | "keep_base_for_hot_swap";
  estimatedVramMb: number;
}

/**
 * Builds the deterministic activation/hot-swap/deactivation execution plan for
 * a sequence of stages during document ingestion or multi-stage HITL retry.
 */
export function buildStageLifecyclePlan(
  requestedStages: readonly string[],
  currentlyActiveStage: LifecycleStageName | null = null,
): StagePhasePlanItem[] {
  const managed = requestedStages.filter(isLifecycleManagedStage);
  const plan: StagePhasePlanItem[] = [];
  let simulatedActive: LifecycleStageName | null = currentlyActiveStage;

  for (let i = 0; i < managed.length; i++) {
    const stage = managed[i]!;
    const nextStage = i + 1 < managed.length ? managed[i + 1]! : null;
    const desc = STAGE_LIFECYCLE_MODELS[stage];

    let activationStrategy: StagePhasePlanItem["activationStrategy"] = "cold_load";
    if (simulatedActive === stage) {
      activationStrategy = "reuse_active";
    } else if (canHotSwapBetweenStages(simulatedActive, stage)) {
      activationStrategy = "hot_swap_adapter";
    }

    const deactivationAfterStage: StagePhasePlanItem["deactivationAfterStage"] =
      nextStage && canHotSwapBetweenStages(stage, nextStage)
        ? "keep_base_for_hot_swap"
        : "unload_vram";

    plan.push({
      stage,
      adapterId: desc.adapterId,
      baseModelFamily: desc.baseModelFamily,
      activationStrategy,
      deactivationAfterStage,
      estimatedVramMb: desc.estimatedVramMb,
    });

    simulatedActive = deactivationAfterStage === "keep_base_for_hot_swap" ? stage : null;
  }

  return plan;
}

export interface StageLifecycleBackendHook {
  onActivate?: (
    descriptor: StageLifecycleModelDescriptor,
    mode: LifecycleExecutionMode,
    action: "activate" | "hot_swap_adapter" | "reuse_active",
  ) => Promise<void>;
  onDeactivate?: (
    descriptor: StageLifecycleModelDescriptor,
    reason: string,
  ) => Promise<void>;
  onRunStage?: (
    descriptor: StageLifecycleModelDescriptor,
    payload: Record<string, unknown>,
    mode: LifecycleExecutionMode,
  ) => Promise<Record<string, unknown> | null>;
}

/**
 * Coordinates on-demand model activation, keep-warm leases for HITL, and
 * stage-scoped deactivation for document ingestion.
 */
export class StageModelLifecycleCoordinator {
  private activeStage: LifecycleStageName | null = null;
  private activeMode: LifecycleExecutionMode | null = null;
  private loadedBaseFamily: BaseModelFamily | null = null;
  private loadedAdapters = new Set<string>();
  private activatedAtMs: number | null = null;
  private lastUsedAtMs: number | null = null;
  private leaseExpiresAtMs: number | null = null;
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  private transitions: LifecycleTransitionRecord[] = [];
  private readonly maxTransitions = 100;
  private readonly daemonEndpointUrl: string | null;
  private readonly backendHook?: StageLifecycleBackendHook;

  constructor(options?: {
    daemonEndpointUrl?: string | null;
    backendHook?: StageLifecycleBackendHook;
  }) {
    this.daemonEndpointUrl =
      options?.daemonEndpointUrl !== undefined
        ? options.daemonEndpointUrl
        : (process.env.KODEX_STAGE_LIFECYCLE_URL ?? null);
    this.backendHook = options?.backendHook;
  }

  private clearLeaseTimer(): void {
    if (this.leaseTimer) {
      clearTimeout(this.leaseTimer);
      this.leaseTimer = null;
    }
    this.leaseExpiresAtMs = null;
  }

  private scheduleLeaseTimer(ttlMs: number): void {
    this.clearLeaseTimer();
    if (ttlMs <= 0) return;
    this.leaseExpiresAtMs = Date.now() + ttlMs;
    this.leaseTimer = setTimeout(() => {
      void this.deactivateStage("hitl_lease_expired").catch(() => {});
    }, ttlMs);
    if (typeof (this.leaseTimer as any)?.unref === "function") {
      (this.leaseTimer as any).unref();
    }
  }

  private recordTransition(entry: LifecycleTransitionRecord): void {
    this.transitions.push(entry);
    if (this.transitions.length > this.maxTransitions) {
      this.transitions.splice(0, this.transitions.length - this.maxTransitions);
    }
  }

  private async notifyDaemon(path: string, body: Record<string, unknown>): Promise<any> {
    if (!this.daemonEndpointUrl) return null;
    const url = `${this.daemonEndpointUrl.replace(/\/$/, "")}${path}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Stage lifecycle daemon ${path} HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    return await res.json();
  }

  /**
   * Activates `stage` on demand:
   * - Reuses if already active on the same stage
   * - Hot-swaps the PEFT LoRA adapter if the same base model family (`qwen35_4b_vlm`) is loaded
   * - Unloads the previous base model family first if switching families
   */
  async activateStage(
    stage: LifecycleStageName,
    mode: LifecycleExecutionMode = "batch_ingestion",
    options?: { keepWarmTtlMs?: number },
  ): Promise<LifecycleRunnerStatus> {
    const t0 = Date.now();
    const targetDesc = STAGE_LIFECYCLE_MODELS[stage];
    const prevStage = this.activeStage;

    // 1. Already active on this exact stage
    if (this.activeStage === stage && this.loadedBaseFamily === targetDesc.baseModelFamily) {
      this.activeMode = mode;
      this.lastUsedAtMs = Date.now();
      if (mode === "hitl_interactive") {
        this.scheduleLeaseTimer(options?.keepWarmTtlMs ?? targetDesc.hitlKeepWarmTtlMs);
      } else {
        this.clearLeaseTimer();
      }
      if (this.backendHook?.onActivate) {
        await this.backendHook.onActivate(targetDesc, mode, "reuse_active");
      }
      this.recordTransition({
        timestamp: new Date().toISOString(),
        action: "reuse_active",
        fromStage: prevStage,
        toStage: stage,
        adapterId: targetDesc.adapterId,
        baseModelFamily: targetDesc.baseModelFamily,
        mode,
        durationMs: Date.now() - t0,
      });
      return this.getStatus();
    }

    // 2. Can hot-swap adapter on the already-loaded base model (Stages 3 <-> 4 <-> 5)
    if (canHotSwapBetweenStages(this.activeStage, stage)) {
      this.activeStage = stage;
      this.activeMode = mode;
      this.loadedAdapters.add(targetDesc.adapterId);
      this.lastUsedAtMs = Date.now();
      if (mode === "hitl_interactive") {
        this.scheduleLeaseTimer(options?.keepWarmTtlMs ?? targetDesc.hitlKeepWarmTtlMs);
      } else {
        this.clearLeaseTimer();
      }
      if (this.backendHook?.onActivate) {
        await this.backendHook.onActivate(targetDesc, mode, "hot_swap_adapter");
      }
      if (this.daemonEndpointUrl) {
        await this.notifyDaemon("/lifecycle/activate", {
          stage,
          mode,
          idle_ttl_sec: mode === "hitl_interactive"
            ? Math.round((options?.keepWarmTtlMs ?? targetDesc.hitlKeepWarmTtlMs) / 1000)
            : 0,
        }).catch(err => {
          console.warn(`[StageLifecycle] Daemon hot-swap notice failed (non-fatal): ${err.message}`);
        });
      }
      this.recordTransition({
        timestamp: new Date().toISOString(),
        action: "hot_swap_adapter",
        fromStage: prevStage,
        toStage: stage,
        adapterId: targetDesc.adapterId,
        baseModelFamily: targetDesc.baseModelFamily,
        mode,
        durationMs: Date.now() - t0,
      });
      return this.getStatus();
    }

    // 3. Different base model family is loaded -> deactivate and free VRAM first
    if (this.activeStage !== null) {
      await this.deactivateStage("stage_switch_unload");
    }

    // 4. Cold-load the target stage's base model + adapter
    if (this.backendHook?.onActivate) {
      await this.backendHook.onActivate(targetDesc, mode, "activate");
    }
    if (this.daemonEndpointUrl) {
      await this.notifyDaemon("/lifecycle/activate", {
        stage,
        mode,
        idle_ttl_sec: mode === "hitl_interactive"
          ? Math.round((options?.keepWarmTtlMs ?? targetDesc.hitlKeepWarmTtlMs) / 1000)
          : 0,
      }).catch(err => {
        console.warn(`[StageLifecycle] Daemon activate notice failed (non-fatal): ${err.message}`);
      });
    }

    const now = Date.now();
    this.activeStage = stage;
    this.activeMode = mode;
    this.loadedBaseFamily = targetDesc.baseModelFamily;
    this.loadedAdapters = new Set([targetDesc.adapterId]);
    this.activatedAtMs = now;
    this.lastUsedAtMs = now;

    if (mode === "hitl_interactive") {
      this.scheduleLeaseTimer(options?.keepWarmTtlMs ?? targetDesc.hitlKeepWarmTtlMs);
    } else {
      this.clearLeaseTimer();
    }

    this.recordTransition({
      timestamp: new Date().toISOString(),
      action: "activate",
      fromStage: prevStage,
      toStage: stage,
      adapterId: targetDesc.adapterId,
      baseModelFamily: targetDesc.baseModelFamily,
      mode,
      durationMs: Date.now() - t0,
    });

    return this.getStatus();
  }

  /**
   * Deactivates the currently loaded stage model and releases GPU VRAM.
   */
  async deactivateStage(
    reason: "deactivate" | "stage_switch_unload" | "hitl_lease_expired" = "deactivate",
  ): Promise<LifecycleRunnerStatus> {
    this.clearLeaseTimer();
    if (this.activeStage === null) {
      return this.getStatus();
    }

    const t0 = Date.now();
    const prevStage = this.activeStage;
    const prevMode = this.activeMode ?? "batch_ingestion";
    const desc = STAGE_LIFECYCLE_MODELS[prevStage];

    if (this.backendHook?.onDeactivate) {
      await this.backendHook.onDeactivate(desc, reason);
    }
    if (this.daemonEndpointUrl) {
      await this.notifyDaemon("/lifecycle/deactivate", {
        stage: prevStage,
        reason,
      }).catch(err => {
        console.warn(`[StageLifecycle] Daemon deactivate notice failed (non-fatal): ${err.message}`);
      });
    }

    this.activeStage = null;
    this.activeMode = null;
    this.loadedBaseFamily = null;
    this.loadedAdapters.clear();
    this.activatedAtMs = null;
    this.lastUsedAtMs = null;

    this.recordTransition({
      timestamp: new Date().toISOString(),
      action: reason,
      fromStage: prevStage,
      toStage: null,
      adapterId: desc.adapterId,
      baseModelFamily: desc.baseModelFamily,
      mode: prevMode,
      durationMs: Date.now() - t0,
      reason,
    });

    return this.getStatus();
  }

  /**
   * Executes a batch ingestion stage across all pages in the current block:
   *   1. Activates `stage` (or hot-swaps if `qwen35_4b_vlm` is already resident)
   *   2. Runs `executor()` across all items in the stage
   *   3. Automatically deactivates to free VRAM unless `nextStage` shares the
   *      same base model family (`tabular_extraction -> ocr_extraction -> content_break_detect`).
   */
  async withBatchStageLifecycle<T>(
    stage: LifecycleStageName,
    nextStage: LifecycleStageName | null,
    executor: (descriptor: StageLifecycleModelDescriptor) => Promise<T>,
  ): Promise<T> {
    await this.activateStage(stage, "batch_ingestion");
    const desc = STAGE_LIFECYCLE_MODELS[stage];
    try {
      this.lastUsedAtMs = Date.now();
      return await executor(desc);
    } finally {
      const keepLoadedForHotSwap = canHotSwapBetweenStages(stage, nextStage);
      if (!keepLoadedForHotSwap) {
        await this.deactivateStage("deactivate");
      }
    }
  }

  /**
   * Executes an interactive HITL stage ("Save + OCR" or stage retry) with a
   * keep-warm lease (`hitlKeepWarmTtlMs`). The model stays activated across
   * consecutive reviewer clicks and auto-deactivates after the idle TTL.
   */
  async withHitlStageLease<T>(
    stage: LifecycleStageName,
    executor: (descriptor: StageLifecycleModelDescriptor) => Promise<T>,
    options?: { keepWarmTtlMs?: number; unloadImmediately?: boolean },
  ): Promise<T> {
    await this.activateStage(stage, "hitl_interactive", {
      keepWarmTtlMs: options?.keepWarmTtlMs,
    });
    const desc = STAGE_LIFECYCLE_MODELS[stage];
    try {
      this.lastUsedAtMs = Date.now();
      return await executor(desc);
    } finally {
      if (options?.unloadImmediately) {
        await this.deactivateStage("deactivate");
      } else {
        // Refresh the idle lease timer after the HITL call finishes
        this.scheduleLeaseTimer(options?.keepWarmTtlMs ?? desc.hitlKeepWarmTtlMs);
      }
    }
  }

  /**
   * Orchestrates an ordered multi-stage sequence over a batch of items
   * (`Stage 1 across all pages -> deactivate -> Stage 2 across all pages -> ...`).
   */
  async runStagePhasedIngestion<TPage>(
    stages: readonly string[],
    pages: readonly TPage[],
    runStageOnPage: (
      stage: LifecycleStageName,
      page: TPage,
      pageIndex: number,
      descriptor: StageLifecycleModelDescriptor,
    ) => Promise<void>,
  ): Promise<StagePhasePlanItem[]> {
    const managedStages = stages.filter(isLifecycleManagedStage);
    const plan = buildStageLifecyclePlan(managedStages, this.activeStage);

    for (let sIdx = 0; sIdx < managedStages.length; sIdx++) {
      const stage = managedStages[sIdx]!;
      const nextStage = sIdx + 1 < managedStages.length ? managedStages[sIdx + 1]! : null;
      await this.withBatchStageLifecycle(stage, nextStage, async descriptor => {
        for (let pIdx = 0; pIdx < pages.length; pIdx++) {
          await runStageOnPage(stage, pages[pIdx]!, pIdx, descriptor);
        }
      });
    }

    return plan;
  }

  getStatus(): LifecycleRunnerStatus {
    const activeDesc = this.activeStage ? STAGE_LIFECYCLE_MODELS[this.activeStage] : null;
    return {
      state: this.activeStage ? "active" : "inactive",
      activeStage: this.activeStage,
      activeAdapterId: activeDesc?.adapterId ?? null,
      activeBaseModelId: activeDesc?.baseModelId ?? null,
      activeBaseModelFamily: this.loadedBaseFamily,
      loadedAdapters: Array.from(this.loadedAdapters),
      mode: this.activeMode,
      activatedAt: this.activatedAtMs ? new Date(this.activatedAtMs).toISOString() : null,
      lastUsedAt: this.lastUsedAtMs ? new Date(this.lastUsedAtMs).toISOString() : null,
      leaseExpiresAt: this.leaseExpiresAtMs ? new Date(this.leaseExpiresAtMs).toISOString() : null,
      estimatedVramMb: activeDesc?.estimatedVramMb ?? 0,
      daemonEndpointUrl: this.daemonEndpointUrl,
      transitions: [...this.transitions],
    };
  }
}

export const defaultStageLifecycleCoordinator = new StageModelLifecycleCoordinator();
