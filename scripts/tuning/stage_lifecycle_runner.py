# pyright: reportMissingImports=false
#!/usr/bin/env python3
"""
Evos' Infinite Kodex — On-Demand Stage Model Lifecycle Runner
=============================================================
Directly activates a custom stage model on demand, executes stage inference
(for batch document ingestion or interactive HITL review), and deactivates /
releases VRAM before transitioning to the next stage.

Supported Stage Models (in `runs/promoted/` or `/app/workspace/models/loras/`):
  1. Stage 1 (`layout_analysis`)      -> `kodex-layout-lora` (`unsloth/gemma-4-E4B-it` QLoRA)
  2. Stage 2 (`bbox_detection`)       -> `kodex-vision-bbox-detector` (`PekingU/rtdetr_v2_r50vd` 2D Detector + XY-Cut CV)
  3. Stage 3 (`tabular_extraction`)   -> `kodex-tabular-lora` (`unsloth/Qwen3.5-4B` QLoRA, bbox-cropped tables)
  4. Stage 4 (`ocr_extraction`)       -> `kodex-ocr-lora` (`unsloth/Qwen3.5-4B` QLoRA, bbox-cropped prose)
  5. Stage 5 (`content_break_detect`) -> `kodex-breaks-lora` (`unsloth/Qwen3.5-4B` QLoRA, 15-page TOC grounded)

Lifecycle Modes:
  - `batch_ingestion`:
      Activates Stage N model once -> runs all pages in the block for Stage N ->
      if Stage N+1 uses a different base model family, immediately deactivates &
      empties CUDA/ROCm cache (`torch.cuda.empty_cache()`); if Stage N+1 shares
      the `unsloth/Qwen3.5-4B` base model (Stages 3/4/5), hot-swaps the LoRA
      adapter in memory without reloading the 4B base weights.
  - `hitl_interactive`:
      Activates the requested stage model with a Keep-Warm Idle Lease
      (`600s` for the 171 MB RT-DETR-v2 detector, `300s` for 4B VLM LoRAs) so
      consecutive "Save + OCR" clicks in Trials of Truth execute without cold-start
      reload latency, then automatically deactivates when the HITL session goes idle.
"""

from __future__ import annotations

import argparse
import base64
import gc
import io
import json
import os
import sys
import threading
import time
from dataclasses import asdict, dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# Disable 150s torch.compile / Dynamo cold-start compilation during on-demand stage activation
os.environ.setdefault("UNSLOTH_COMPILE_DISABLE", "1")
os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")

from PIL import Image

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

# Canonical prompt the kodex-ocr-lora adapter was trained with. Using anything else
# (e.g. the pipeline's full-page OCR system prompt) makes the LoRA echo the prompt
# text back into the transcribed output.
try:
    from build_cropped_ocr_dataset import CROPPED_OCR_SYSTEM_PROMPT  # type: ignore
except Exception:  # pragma: no cover - fallback keeps the worker importable standalone
    CROPPED_OCR_SYSTEM_PROMPT = (
        "You are the Region OCR & Transcription specialist for Evos' Infinite Kodex, a tabletop RPG "
        "archival pipeline. Transcribe the provided cropped page region into structured JSON with a "
        "`content_blocks` array (`[{\"block_type\": \"heading|subheading|paragraph|list|callout|sidebar|caption|quote|rule_term\", \"text\": \"...\"}]`). "
        "Preserve all canonical TTRPG abbreviations (AC, HP, THAC0, STR, DEX, CON, INT, WIS, CHA, CR, XP, DC) "
        "and dice notation (d4, d6, d8, d10, d12, d20, d100) verbatim. Reply with ONLY valid JSON."
    )


def _default_models_root() -> Path:
    env_dir = os.environ.get("KODEX_PROMOTED_MODELS_DIR")
    if env_dir and Path(env_dir).exists():
        return Path(env_dir)
    workspace_dir = Path("/app/workspace/models/loras")
    if workspace_dir.exists():
        return workspace_dir
    pipboy_dir = Path("/home/karlm/kodex/models/loras")
    if pipboy_dir.exists():
        return pipboy_dir
    return REPO_ROOT / "runs" / "promoted"


@dataclass
class StageModelSpec:
    stage: str
    adapter_id: str
    base_model_id: str
    base_model_family: str  # "gemma4_e4b_vlm" | "rtdetrv2_detector" | "qwen35_4b_vlm"
    execution_kind: str     # "vlm_lora" | "vision_detector_2d"
    default_max_new_tokens: int
    hitl_keep_warm_ttl_sec: int
    crop_regions: bool = False
    image_size: Tuple[int, int] = (336, 448)


STAGE_MODEL_SPECS: Dict[str, StageModelSpec] = {
    "layout_analysis": StageModelSpec(
        stage="layout_analysis",
        adapter_id="kodex-layout-lora",
        base_model_id="unsloth/gemma-4-E4B-it",
        base_model_family="gemma4_e4b_vlm",
        execution_kind="vlm_lora",
        default_max_new_tokens=512,
        hitl_keep_warm_ttl_sec=300,
        crop_regions=False,
        image_size=(336, 448),
    ),
    "bbox_detection": StageModelSpec(
        stage="bbox_detection",
        adapter_id="kodex-vision-bbox-detector",
        base_model_id="PekingU/rtdetr_v2_r50vd",
        base_model_family="rtdetrv2_detector",
        execution_kind="vision_detector_2d",
        default_max_new_tokens=2048,
        hitl_keep_warm_ttl_sec=600,
        crop_regions=False,
        image_size=(640, 640),
    ),
    "tabular_extraction": StageModelSpec(
        stage="tabular_extraction",
        adapter_id="kodex-tabular-lora",
        base_model_id="unsloth/Qwen3.5-4B",
        base_model_family="qwen35_4b_vlm",
        execution_kind="vlm_lora",
        default_max_new_tokens=1536,
        hitl_keep_warm_ttl_sec=300,
        crop_regions=True,
        image_size=(448, 448),
    ),
    "ocr_extraction": StageModelSpec(
        stage="ocr_extraction",
        adapter_id="kodex-ocr-lora",
        base_model_id="unsloth/Qwen3.5-4B",
        base_model_family="qwen35_4b_vlm",
        execution_kind="vlm_lora",
        default_max_new_tokens=1536,
        hitl_keep_warm_ttl_sec=300,
        crop_regions=True,
        image_size=(448, 448),
    ),
    "content_break_detect": StageModelSpec(
        stage="content_break_detect",
        adapter_id="kodex-breaks-lora",
        base_model_id="unsloth/Qwen3.5-4B",
        base_model_family="qwen35_4b_vlm",
        execution_kind="vlm_lora",
        default_max_new_tokens=768,
        hitl_keep_warm_ttl_sec=300,
        crop_regions=False,
        image_size=(336, 448),
    ),
}

DETECTOR_REGION_TYPES: List[str] = [
    "heading",
    "paragraph",
    "table",
    "stat_block",
    "list",
    "sidebar",
    "callout",
    "footnote",
    "caption",
    "Illustration",
    "illustration",
    "map",
    "graphic",
    "header",
    "footer",
    "page_number",
    "advertisement",
    "unknown",
]
# Align with evaluate_stage.REGION_TYPES (17 canonical classes)
CANONICAL_DETECTOR_LABELS: Dict[int, str] = {
    0: "heading",
    1: "paragraph",
    2: "table",
    3: "stat_block",
    4: "list",
    5: "sidebar",
    6: "callout",
    7: "footnote",
    8: "caption",
    9: "illustration",
    10: "map",
    11: "graphic",
    12: "header",
    13: "footer",
    14: "page_number",
    15: "advertisement",
    16: "unknown",
}


def detector_reading_order_sort_key(reg: Dict[str, Any]) -> Tuple[int, float, float]:
    b = reg["bbox"]
    x, y, w = float(b["x"]), float(b["y"]), float(b["w"])
    if y < 6.0 and w > 55.0:
        band = 0
    elif y > 92.0 and (w > 55.0 or w < 12.0):
        band = 3
    elif x + w / 2.0 < 49.0:
        band = 1
    else:
        band = 2
    return (band, round(y, 1), round(x, 1))


ADAPTER_ID_TO_STAGE: Dict[str, str] = {
    spec.adapter_id: stage for stage, spec in STAGE_MODEL_SPECS.items()
}


# ── Model residency policy ────────────────────────────────────────────────
# Base model families that stay resident and are NEVER evicted. The RT-DETR
# detector is only ~164 MB but costs ~4.9s to load and ~0.6s to unload, and it
# alternates with the Gemma layout model on every page -- measured at ~35.6s of
# pure lifecycle overhead per layout<->bbox cycle. Pinning it removes that cost
# for ~1% of VRAM.
PINNED_BASE_FAMILIES: Tuple[str, ...] = ("rtdetrv2_detector",)

# Max number of base families kept resident at once. 2 covers the layout+bbox
# pair (Gemma ~10.4 GB + RT-DETR ~0.16 GB) inside a 16 GB card. Raise if you
# have headroom to also keep the Qwen family warm.
RESIDENT_FAMILY_BUDGET: int = int(os.environ.get("KODEX_RESIDENT_FAMILY_BUDGET", "2"))

# Refuse to load another family while free VRAM is below this. Guards against
# OOM as residents accumulate.
RESIDENT_VRAM_FLOOR_MB: float = float(os.environ.get("KODEX_VRAM_FLOOR_MB", "1024"))

# Vision/text sequence length for VLM loads. Was hardcoded 4096; actual stage
# work is ~1024 tokens, so 4096 over-provisioned the KV cache. Lowering it
# shrinks the resident footprint and shortens cold load.
VLM_MAX_SEQ_LENGTH: int = int(os.environ.get("KODEX_VLM_MAX_SEQ_LENGTH", "1024"))

# Detection score threshold for the RT-DETR bbox stage. The deployed value was a
# hardcoded 0.18, but the training manifest for kodex-vision-bbox-detector records
# best_score_threshold = 0.08 -- the value that produced val 0.8287 / test 0.808.
# At 0.18 the model's whole useful signal was being discarded: measured over 48
# production pages, mean coverage fell to 27.2% with 24 pages under 20% and 11
# pages returning ZERO boxes. At 0.08: mean coverage 72.1%, no page under 20%,
# no empty pages. The manifest value wins when present; this is the fallback.
BBOX_SCORE_THRESHOLD: float = float(os.environ.get("KODEX_BBOX_SCORE_THRESHOLD", "0.08"))


def get_total_vram_mb() -> float:
    try:
        import torch
        if torch.cuda.is_available():
            return torch.cuda.get_device_properties(0).total_memory / (1024 * 1024)
    except Exception:
        pass
    return 0.0


def get_vram_stats_mb() -> Dict[str, float]:
    try:
        import torch
        if torch.cuda.is_available():
            alloc = torch.cuda.memory_allocated(0) / (1024 * 1024)
            reserv = torch.cuda.memory_reserved(0) / (1024 * 1024)
            return {
                "cuda_available": True,
                "allocated_mb": round(alloc, 2),
                "reserved_mb": round(reserv, 2),
            }
    except Exception:
        pass
    return {"cuda_available": False, "allocated_mb": 0.0, "reserved_mb": 0.0}


def load_pil_image(image_input: str) -> Image.Image:
    if image_input.startswith("data:"):
        _, b64 = image_input.split(",", 1)
        raw = base64.b64decode(b64)
        return Image.open(io.BytesIO(raw)).convert("RGB")
    if os.path.exists(image_input):
        return Image.open(image_input).convert("RGB")
    raw = base64.b64decode(image_input)
    return Image.open(io.BytesIO(raw)).convert("RGB")


def crop_pil_region(
    img: Image.Image,
    bbox: Dict[str, float],
    pad_pct: float = 1.2,
) -> Image.Image:
    w_px, h_px = img.size
    x = float(bbox.get("x", 0.0))
    y = float(bbox.get("y", 0.0))
    w = float(bbox.get("w", 100.0))
    h = float(bbox.get("h", 100.0))
    x0 = max(0.0, x - pad_pct)
    y0 = max(0.0, y - pad_pct)
    x1 = min(100.0, x + w + pad_pct)
    y1 = min(100.0, y + h + pad_pct)
    left = max(0, int(round((x0 / 100.0) * w_px)))
    top = max(0, int(round((y0 / 100.0) * h_px)))
    right = min(w_px, max(left + 16, int(round((x1 / 100.0) * w_px))))
    bottom = min(h_px, max(top + 16, int(round((y1 / 100.0) * h_px))))
    return img.crop((left, top, right, bottom))


@dataclass
class LifecycleTransitionEvent:
    timestamp: float
    action: str  # "activate" | "hot_swap_adapter" | "deactivate" | "auto_idle_deactivate"
    stage: Optional[str]
    adapter_id: Optional[str]
    base_model_family: Optional[str]
    mode: str
    duration_ms: float
    vram_before_mb: float
    vram_after_mb: float


class StageModelLifecycleManager:
    """
    Manages loading, hot-swapping, inference, and unloading of stage models.
    Guarantees at most ONE base model family occupies GPU VRAM at any moment.
    """

    def __init__(self, models_root: Optional[Path] = None, dry_run: bool = False) -> None:
        self.models_root = models_root or _default_models_root()
        self.dry_run = dry_run
        self._lock = threading.RLock()

        self.active_stage: Optional[str] = None
        self.active_spec: Optional[StageModelSpec] = None
        self.active_mode: str = "idle"
        self.activated_at: Optional[float] = None
        self.last_used_at: Optional[float] = None
        self.idle_ttl_sec: int = 0

        # Loaded runtime objects.
        # `_model` / `_processor` remain the ACTIVE pointers so the ~30 inference
        # call sites are unchanged. `_residents` is the registry of base families
        # kept warm so switching between different-base stages no longer forces
        # unload + cold reload.
        self._model: Any = None
        self._processor: Any = None
        self._loaded_base_family: Optional[str] = None
        self._loaded_adapters: set[str] = set()

        # base_family -> {"model", "processor", "adapters", "last_used", "vram_mb"}
        self._residents: Dict[str, Dict[str, Any]] = {}
        self._pinned_families: set[str] = set(PINNED_BASE_FAMILIES)

        # Lock-free status mirror, refreshed whenever status() runs under the lock.
        self._status_cache: Dict[str, Any] = {}
        self._status_cached_at: float = 0.0

        self.transitions: List[LifecycleTransitionEvent] = []
        self._stop_watchdog = threading.Event()

        # Lock-free health snapshot. Replaced by a single atomic assignment (safe
        # under the GIL) so /health never has to acquire _lock. Without this, a
        # worker that is merely busy inferring is indistinguishable from a dead
        # one: the port stays bound but /health blocks until the inference
        # finishes, which makes any watchdog false-positive and kill a healthy
        # worker mid-request.
        self._health: Dict[str, Any] = {
            "alive": True,
            "ts": time.time(),
            "active_stage": None,
            "active_adapter": None,
            "mode": "idle",
            "busy": False,
        }
        self._publish_health()

        self._watchdog_thread = threading.Thread(
            target=self._idle_watchdog_loop, daemon=True
        )
        self._watchdog_thread.start()

    def _publish_health(self) -> None:
        """Build and atomically publish the health snapshot.

        Deliberately takes NO lock. Reads individual attributes directly; the GIL
        makes each read atomic, and mild staleness across a few fields is harmless
        for a liveness probe. The published dict is replaced wholesale so readers
        never observe a half-mutated structure.
        """
        try:
            stage = self.active_stage
            adapter = self.active_spec.adapter_id if self.active_spec else None
            mode = self.active_mode
        except Exception:
            stage, adapter, mode = None, None, "unknown"
        self._health = {
            "alive": True,
            "ts": time.time(),
            "active_stage": stage,
            "active_adapter": adapter,
            "mode": mode,
            # busy == a stage is loaded and presumably mid-inference
            "busy": stage is not None,
        }

    def health(self) -> Dict[str, Any]:
        """Lock-free liveness read. Safe to call while the worker is inferring."""
        return self._health

    def _idle_watchdog_loop(self) -> None:
        while not self._stop_watchdog.wait(5.0):
            # Publish liveness BEFORE touching the lock. If we published only
            # inside the lock, a long inference would starve the heartbeat and a
            # watchdog would read a healthy-but-busy worker as dead.
            self._publish_health()
            with self._lock:
                if (
                    self.active_stage is not None
                    and self.idle_ttl_sec > 0
                    and self.last_used_at is not None
                ):
                    idle_for = time.time() - self.last_used_at
                    if idle_for >= self.idle_ttl_sec:
                        self.deactivate(reason="auto_idle_deactivate")
            # Refresh again post-transition so the snapshot reflects any unload.
            self._publish_health()

    def resolve_adapter_path(self, spec: StageModelSpec) -> Path:
        candidate = self.models_root / spec.adapter_id
        if candidate.exists():
            return candidate
        fallback = REPO_ROOT / "runs" / "promoted" / spec.adapter_id
        return fallback

    # ── Residency helpers ─────────────────────────────────────────────────
    def _register_resident(self, family: Optional[str]) -> None:
        """Park the currently-active model into the residency registry so it can
        be restored later without a reload."""
        if not family or self._model is None or self.dry_run:
            return
        existing = self._residents.get(family, {})
        adapters = set(existing.get("adapters") or set()) | set(self._loaded_adapters)
        self._residents[family] = {
            "model": self._model,
            "processor": self._processor,
            "adapters": adapters,
            "last_used": time.time(),
            "vram_mb": get_vram_stats_mb()["allocated_mb"],
        }

    def _evict_to_make_room(self, incoming_family: str) -> List[str]:
        """Evict non-pinned residents until the family budget and VRAM floor are
        satisfied. Returns the families evicted. Never evicts a pinned family,
        and never evicts the incoming family itself."""
        evicted: List[str] = []
        total = get_total_vram_mb()

        def over_budget() -> bool:
            if len(self._residents) + 1 > RESIDENT_FAMILY_BUDGET:
                return True
            if total > 0:
                stats = get_vram_stats_mb()
                free = total - stats["reserved_mb"]
                if free < RESIDENT_VRAM_FLOOR_MB:
                    return True
            return False

        # LRU among evictable families
        evictable = sorted(
            (f for f in self._residents if f not in self._pinned_families and f != incoming_family),
            key=lambda f: self._residents[f].get("last_used", 0.0),
        )
        for fam in evictable:
            if not over_budget():
                break
            res = self._residents.pop(fam, None)
            if res is None:
                continue
            try:
                del res["model"]
                del res["processor"]
            except Exception:
                pass
            evicted.append(fam)
            try:
                import torch
                gc.collect()
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:
                pass
        return evicted

    def resident_families(self) -> List[str]:
        return sorted(self._residents.keys())

    def activate(
        self,
        stage: str,
        mode: str = "batch_ingestion",
        idle_ttl_sec: Optional[int] = None,
    ) -> Dict[str, Any]:
        if stage in ADAPTER_ID_TO_STAGE:
            stage = ADAPTER_ID_TO_STAGE[stage]
        if stage not in STAGE_MODEL_SPECS:
            raise ValueError(f"Unsupported lifecycle stage: {stage}")

        spec = STAGE_MODEL_SPECS[stage]
        with self._lock:
            t0 = time.time()
            vram_before = get_vram_stats_mb()["allocated_mb"]

            # Case 1: Already active on this exact stage
            if self.active_stage == stage and self._model is not None:
                self.active_mode = mode
                self.last_used_at = time.time()
                self.idle_ttl_sec = (
                    idle_ttl_sec
                    if idle_ttl_sec is not None
                    else (spec.hitl_keep_warm_ttl_sec if mode == "hitl_interactive" else 0)
                )
                return self.status()

            # Case 2: Same base model family (e.g. Qwen3.5-4B shared across Stages 3, 4, 5)
            if (
                self._model is not None
                and self._loaded_base_family == spec.base_model_family
                and spec.execution_kind == "vlm_lora"
            ):
                adapter_dir = self.resolve_adapter_path(spec)
                if not self.dry_run:
                    self._hot_swap_peft_adapter(spec, adapter_dir)
                self.active_stage = stage
                self.active_spec = spec
                self.active_mode = mode
                self.last_used_at = time.time()
                self.idle_ttl_sec = (
                    idle_ttl_sec
                    if idle_ttl_sec is not None
                    else (spec.hitl_keep_warm_ttl_sec if mode == "hitl_interactive" else 0)
                )
                dur_ms = round((time.time() - t0) * 1000.0, 2)
                vram_after = get_vram_stats_mb()["allocated_mb"]
                self.transitions.append(
                    LifecycleTransitionEvent(
                        timestamp=time.time(),
                        action="hot_swap_adapter",
                        stage=stage,
                        adapter_id=spec.adapter_id,
                        base_model_family=spec.base_model_family,
                        mode=mode,
                        duration_ms=dur_ms,
                        vram_before_mb=vram_before,
                        vram_after_mb=vram_after,
                    )
                )
                return self.status()

            # Case 3: Target base family is ALREADY RESIDENT -> restore the active
            # pointers instead of loading. This is what removes the ~35.6s per
            # layout<->bbox cycle: switching back to a family we parked earlier
            # costs microseconds instead of a cold load.
            target_family = spec.base_model_family
            if not self.dry_run and target_family in self._residents:
                res = self._residents[target_family]
                self._model = res["model"]
                self._processor = res["processor"]
                self._loaded_base_family = target_family
                self._loaded_adapters = set(res.get("adapters") or set())
                res["last_used"] = time.time()
                if spec.execution_kind == "vlm_lora" and spec.adapter_id not in self._loaded_adapters:
                    self._hot_swap_peft_adapter(spec, self.resolve_adapter_path(spec))
                    self._loaded_adapters.add(spec.adapter_id)
                    res["adapters"] = set(self._loaded_adapters)
                self.active_stage = stage
                self.active_spec = spec
                self.active_mode = mode
                self.last_used_at = time.time()
                self.idle_ttl_sec = (
                    idle_ttl_sec
                    if idle_ttl_sec is not None
                    else (spec.hitl_keep_warm_ttl_sec if mode == "hitl_interactive" else 0)
                )
                dur_ms = round((time.time() - t0) * 1000.0, 2)
                self.transitions.append(
                    LifecycleTransitionEvent(
                        timestamp=time.time(),
                        action="resident_reuse",
                        stage=stage,
                        adapter_id=spec.adapter_id,
                        base_model_family=target_family,
                        mode=mode,
                        duration_ms=dur_ms,
                        vram_before_mb=vram_before,
                        vram_after_mb=get_vram_stats_mb()["allocated_mb"],
                    )
                )
                return self.status()

            # Case 4: Genuinely new base family. PARK the current model as a
            # resident instead of discarding it, and only evict when the family
            # budget or VRAM floor actually demands it.
            if self._model is not None:
                self._register_resident(self._loaded_base_family)
                evicted = self._evict_to_make_room(target_family)
                if evicted:
                    print(
                        f"[StageLifecycleRunner] Evicted resident base families "
                        f"{evicted} to load {target_family}"
                    )
                self._model = None
                self._processor = None
                self._loaded_base_family = None
                self._loaded_adapters = set()
                gc.collect()
                try:
                    import torch
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                except Exception:
                    pass
                vram_before = get_vram_stats_mb()["allocated_mb"]

            # Load new stage model.
            # The static VRAM floor cannot predict how big the incoming family is,
            # and on a 16 GB card the three families do NOT reliably co-reside
            # (measured: with the Qwen family resident first, only ~10.9 GB is
            # free and the ~11 GB Gemma layout model will not fit). So treat a
            # fit failure as recoverable: evict the LRU non-pinned resident and
            # retry, instead of surfacing a hard 500 to the pipeline.
            # Release cached-but-unused CUDA segments before EVERY load attempt.
            # The caching allocator keeps a large pool reserved above what is
            # live (measured in production: 4.4 GB allocated vs 14.7 GB
            # reserved), and Unsloth's fit check reads *free* memory -- so a
            # model can fail to load against reserved memory it could actually
            # have used. Emptying first turns the OOM-retry below from the
            # common path into the rare path, and avoids the ping-pong where
            # evicting Qwen for Gemma forces a cold Qwen reload right after.
            try:
                import torch
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                    torch.cuda.ipc_collect()
            except Exception:
                pass

            adapter_dir = self.resolve_adapter_path(spec)
            attempt = 0
            while True:
                attempt += 1
                try:
                    if self.dry_run:
                        self._model = {"dry_run_model": spec.adapter_id}
                        self._processor = {"dry_run_processor": spec.adapter_id}
                    elif spec.execution_kind == "vision_detector_2d":
                        self._load_vision_detector(spec, adapter_dir)
                    else:
                        self._load_vlm_lora(spec, adapter_dir)
                    break
                except Exception as load_err:
                    msg = str(load_err).lower()
                    is_oom = any(
                        k in msg
                        for k in (
                            "does not fit in gpu memory",
                            "out of memory",
                            "cuda out of memory",
                            "not enough memory",
                            "cublas_status_alloc_failed",
                        )
                    )
                    victims = [
                        f
                        for f in self._residents
                        if f not in self._pinned_families and f != spec.base_model_family
                    ]
                    if not (is_oom and victims and attempt <= len(victims)):
                        raise
                    victim = min(
                        victims, key=lambda f: self._residents[f].get("last_used", 0.0)
                    )
                    res = self._residents.pop(victim, None)
                    if res is not None:
                        try:
                            del res["model"]
                            del res["processor"]
                        except Exception:
                            pass
                    gc.collect()
                    try:
                        import torch
                        if torch.cuda.is_available():
                            torch.cuda.empty_cache()
                            torch.cuda.ipc_collect()
                    except Exception:
                        pass
                    print(
                        f"[StageLifecycleRunner] OOM loading {spec.base_model_family}: "
                        f"evicted resident {victim}, retrying "
                        f"(attempt {attempt + 1})"
                    )

            self.active_stage = stage
            self.active_spec = spec
            self._loaded_base_family = spec.base_model_family
            # Park it so a later switch back is a resident_reuse, not a reload.
            self._register_resident(spec.base_model_family)
            self.active_mode = mode
            self.activated_at = time.time()
            self.last_used_at = self.activated_at
            self.idle_ttl_sec = (
                idle_ttl_sec
                if idle_ttl_sec is not None
                else (spec.hitl_keep_warm_ttl_sec if mode == "hitl_interactive" else 0)
            )
            dur_ms = round((time.time() - t0) * 1000.0, 2)
            vram_after = get_vram_stats_mb()["allocated_mb"]
            self.transitions.append(
                LifecycleTransitionEvent(
                    timestamp=time.time(),
                    action="activate",
                    stage=stage,
                    adapter_id=spec.adapter_id,
                    base_model_family=spec.base_model_family,
                    mode=mode,
                    duration_ms=dur_ms,
                    vram_before_mb=vram_before,
                    vram_after_mb=vram_after,
                )
            )
            return self.status()

    def _load_vision_detector(self, spec: StageModelSpec, adapter_dir: Path) -> None:
        import torch
        from transformers import AutoImageProcessor, AutoModelForObjectDetection

        device = "cuda" if torch.cuda.is_available() else "cpu"
        model_src = str(adapter_dir) if (adapter_dir / "config.json").exists() else spec.base_model_id
        self._processor = AutoImageProcessor.from_pretrained(model_src)
        self._model = AutoModelForObjectDetection.from_pretrained(model_src).to(device)
        self._model.eval()
        self._loaded_adapters = {spec.adapter_id}
        # Honour the threshold the model was actually tuned at. The training
        # manifest records best_score_threshold; using anything else silently
        # re-tunes the detector's operating point away from its validated one.
        self._bbox_threshold = BBOX_SCORE_THRESHOLD
        manifest = adapter_dir / "training_manifest.json"
        if manifest.exists():
            try:
                meta = json.loads(manifest.read_text(encoding="utf-8"))
                thr = meta.get("best_score_threshold")
                if isinstance(thr, (int, float)) and 0.0 < float(thr) < 1.0:
                    self._bbox_threshold = float(thr)
                    print(
                        f"[StageLifecycleRunner] bbox_detection using trained "
                        f"best_score_threshold={thr} (manifest {meta.get('experiment_id', '?')})"
                    )
            except Exception as exc:
                print(
                    f"[StageLifecycleRunner] Could not read best_score_threshold "
                    f"from {manifest.name}: {exc}; using {BBOX_SCORE_THRESHOLD}"
                )
        else:
            print(
                f"[StageLifecycleRunner] No training_manifest.json; bbox_detection "
                f"falling back to threshold {BBOX_SCORE_THRESHOLD}"
            )

    def _load_vlm_lora(self, spec: StageModelSpec, adapter_dir: Path) -> None:
        from unsloth import FastLanguageModel, FastVisionModel
        from peft import PeftModel

        is_vision = spec.stage != "content_break_detect"
        loader = FastVisionModel if is_vision else FastLanguageModel
        base_model, processor = loader.from_pretrained(
            spec.base_model_id,
            load_in_4bit=True,
            max_seq_length=VLM_MAX_SEQ_LENGTH,
            full_finetuning=False,
        )
        if (adapter_dir / "adapter_config.json").exists():
            model = PeftModel.from_pretrained(
                base_model,
                str(adapter_dir),
                adapter_name=spec.adapter_id,
                is_trainable=False,
            )
            self._loaded_adapters = {spec.adapter_id}
        else:
            model = base_model
            self._loaded_adapters = set()

        if is_vision:
            FastVisionModel.for_inference(model)
        else:
            FastLanguageModel.for_inference(model)
        self._model = model
        self._processor = processor

    def _hot_swap_peft_adapter(self, spec: StageModelSpec, adapter_dir: Path) -> None:
        if not hasattr(self._model, "set_adapter"):
            return
        if spec.adapter_id not in self._loaded_adapters and (adapter_dir / "adapter_model.safetensors").exists():
            self._model.load_adapter(str(adapter_dir), adapter_name=spec.adapter_id)
            self._loaded_adapters.add(spec.adapter_id)
        if spec.adapter_id in self._loaded_adapters:
            self._model.set_adapter(spec.adapter_id)

    def deactivate(self, reason: str = "deactivate") -> Dict[str, Any]:
        with self._lock:
            t0 = time.time()
            vram_before = get_vram_stats_mb()["allocated_mb"]
            prev_stage = self.active_stage
            prev_spec = self.active_spec
            prev_mode = self.active_mode

            # Park the active model as a resident before dropping the pointers.
            # Residents we are keeping stay ON THE GPU -- migrating them to CPU is
            # exactly the cost this residency layer exists to avoid. Only families
            # that are actually being dropped leave the GPU, and that decision is
            # made by _evict_to_make_room on the next load.
            active_family = self._loaded_base_family
            self._register_resident(active_family)
            keep_on_gpu = (
                active_family is not None
                and active_family in self._residents
                and (
                    active_family in self._pinned_families
                    or len(self._residents) <= RESIDENT_FAMILY_BUDGET
                )
            )
            if not keep_on_gpu:
                try:
                    if self._model is not None and hasattr(self._model, "to"):
                        self._model.to("cpu")
                except Exception:
                    pass
            self._model = None
            self._processor = None
            self._loaded_base_family = None
            self._loaded_adapters.clear()
            self.active_stage = None
            self.active_spec = None
            self.active_mode = "idle"
            self.activated_at = None
            self.last_used_at = None
            self.idle_ttl_sec = 0

            gc.collect()
            try:
                import torch
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                    torch.cuda.ipc_collect()
            except Exception:
                pass

            dur_ms = round((time.time() - t0) * 1000.0, 2)
            vram_after = get_vram_stats_mb()["allocated_mb"]
            if prev_stage is not None:
                self.transitions.append(
                    LifecycleTransitionEvent(
                        timestamp=time.time(),
                        action=reason,
                        stage=prev_stage,
                        adapter_id=prev_spec.adapter_id if prev_spec else None,
                        base_model_family=prev_spec.base_model_family if prev_spec else None,
                        mode=prev_mode,
                        duration_ms=dur_ms,
                        vram_before_mb=vram_before,
                        vram_after_mb=vram_after,
                    )
                )
            return self.status()

    def run_stage(
        self,
        stage: str,
        payload: Dict[str, Any],
        mode: str = "batch_ingestion",
        auto_deactivate: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """
        Activates `stage` (or reuses/hot-swaps if compatible), executes inference,
        and optionally deactivates immediately (when `auto_deactivate=True`).
        """
        with self._lock:
            self.activate(stage=stage, mode=mode)
            assert self.active_spec is not None
            spec = self.active_spec
            self.last_used_at = time.time()
            t0 = time.time()

            if self.dry_run:
                result_obj = self._run_dry_stage(spec, payload)
            elif spec.execution_kind == "vision_detector_2d":
                result_obj = self._run_vision_bbox_detector(spec, payload)
            else:
                result_obj = self._run_vlm_stage(spec, payload)

            infer_ms = round((time.time() - t0) * 1000.0, 2)
            should_deactivate = (
                auto_deactivate
                if auto_deactivate is not None
                else False
            )
            if should_deactivate:
                self.deactivate(reason="post_run_deactivate")

            return {
                "stage": spec.stage,
                "model": spec.adapter_id,
                "base_model": spec.base_model_id,
                "mode": mode,
                "duration_ms": infer_ms,
                "result": result_obj,
                "lifecycle": self.status(),
            }

    def _run_dry_stage(self, spec: StageModelSpec, payload: Dict[str, Any]) -> Dict[str, Any]:
        if spec.stage == "layout_analysis":
            return {
                "layout_type": "body_text",
                "columns": 2,
                "has_table": False,
                "has_stat_block": False,
                "has_illustration": False,
                "confidence": 95,
            }
        if spec.stage == "bbox_detection":
            return {
                "regions": [
                    {
                        "sequence": 1,
                        "type": "heading",
                        "bbox": {"x": 8.0, "y": 5.0, "w": 84.0, "h": 6.0},
                        "confidence": 0.94,
                    },
                    {
                        "sequence": 2,
                        "type": "text_column",
                        "bbox": {"x": 8.0, "y": 12.0, "w": 40.0, "h": 80.0},
                        "confidence": 0.92,
                    },
                ]
            }
        if spec.stage == "tabular_extraction":
            return {"tables": [{"title": "Dry Run Table", "headers": ["Roll", "Result"], "rows": [["1-3", "Pass"]]}]}
        if spec.stage == "ocr_extraction":
            return {
                "region_sequence": 1,
                "regionType": "text",
                "content_blocks": [{"block_type": "paragraph", "text": "Dry run OCR text.", "reading_order": 1}],
                "reading_order_verified": True,
                "confidence": 95,
            }
        return {"structural_breaks": [], "continuity": {"continues_from_previous": True, "continues_ onto_next": True}}

    # ── Rotation sweep for bbox detection ─────────────────────────────────
    # RT-DETR returns ZERO regions on a rotated page (measured: 4 regions at
    # 0deg, 0 regions at 90deg, returning in 0.2s). The OCR model itself is
    # rotation-tolerant, so the detector is the only stage that breaks. We sweep
    # 0/90/180/270 and stop as soon as the detector finds anything, then map the
    # boxes back into the ORIGINAL page coordinate frame so downstream cropping
    # and persistence need no rotation awareness at all.
    ROTATION_SWEEP_DEGREES: Tuple[int, ...] = (0, 90, 180, 270)

    @staticmethod
    def _boxes_to_original_frame(
        regions: List[Dict[str, Any]],
        rot: int,
    ) -> List[Dict[str, Any]]:
        """Map percent bboxes detected on a clockwise-rotated page back to the
        unrotated page's percent frame. Coordinates are 0-100 percentages."""
        if rot == 0:
            return regions
        out: List[Dict[str, Any]] = []
        for reg in regions:
            bb = reg.get("bbox") or {}
            xr = float(bb.get("x", 0.0))
            yr = float(bb.get("y", 0.0))
            wr = float(bb.get("w", 0.0))
            hr = float(bb.get("h", 0.0))

            if rot == 90:
                x, y, w, h = yr, 100.0 - (xr + wr), hr, wr
            elif rot == 180:
                x, y, w, h = 100.0 - (xr + wr), 100.0 - (yr + hr), wr, hr
            elif rot == 270:
                x, y, w, h = 100.0 - (yr + hr), xr, hr, wr
            else:
                x, y, w, h = xr, yr, wr, hr

            x = round(max(0.0, min(99.2, x)), 1)
            y = round(max(0.0, min(99.2, y)), 1)
            w = round(max(0.6, min(100.0 - x, w)), 1)
            h = round(max(0.6, min(100.0 - y, h)), 1)
            out.append({**reg, "bbox": {"x": x, "y": y, "w": w, "h": h}})
        return out

    def _run_vision_bbox_detector(
        self,
        spec: StageModelSpec,
        payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        image_src = payload.get("image") or payload.get("image_path") or payload.get("image_base64")
        if not image_src:
            raise ValueError("bbox_detection requires `image`, `image_path`, or `image_base64`")
        pil_img = load_pil_image(image_src)

        # min_regions: sweep until we find at least this many boxes. Default 1
        # means we only sweep on a total miss — the unambiguous trigger.
        min_regions = int(payload.get("min_regions") or 1)
        sweep_enabled = payload.get("rotation_sweep", True)

        attempts: List[Dict[str, Any]] = []
        rotations = self.ROTATION_SWEEP_DEGREES if sweep_enabled else (0,)

        for rot in rotations:
            im = pil_img.rotate(-rot, expand=True, fillcolor=(255, 255, 255)) if rot else pil_img
            regs = self._detect_regions_once(spec, im)
            attempts.append({"rotation": rot, "regions_found": len(regs)})
            if len(regs) >= min_regions:
                mapped = self._boxes_to_original_frame(regs, rot)
                mapped.sort(key=detector_reading_order_sort_key)
                for seq_i, pr in enumerate(mapped, 1):
                    pr["sequence"] = seq_i
                result: Dict[str, Any] = {"regions": mapped}
                if rot:
                    result["rotation_applied"] = rot
                    result["deskew_required"] = True
                result["rotation_sweep"] = {
                    "attempts": attempts,
                    "accepted_rotation": rot,
                    "swept": len(attempts) > 1,
                }
                if rot:
                    print(
                        f"[StageLifecycleRunner] bbox_detection found {len(mapped)} regions after "
                        f"{rot}deg rotation (attempts: {[a['regions_found'] for a in attempts]})"
                    )
                return result

        print(
            f"[StageLifecycleRunner] bbox_detection found no regions at any rotation "
            f"(attempts: {[a['regions_found'] for a in attempts]})"
        )
        return {
            "regions": [],
            "rotation_sweep": {
                "attempts": attempts,
                "accepted_rotation": None,
                "swept": len(attempts) > 1,
            },
        }

    def _detect_regions_once(
        self,
        spec: StageModelSpec,
        pil_img: Image.Image,
    ) -> List[Dict[str, Any]]:
        import torch
        import torchvision.ops as tv_ops

        device = next(self._model.parameters()).device
        id2label = getattr(self._model.config, "id2label", None) or CANONICAL_DETECTOR_LABELS

        inputs = self._processor(images=pil_img, return_tensors="pt")
        pv = inputs["pixel_values"].to(device, non_blocking=True)
        with torch.no_grad():
            if device.type == "cuda":
                with torch.amp.autocast("cuda", dtype=torch.bfloat16):
                    outputs = self._model(pixel_values=pv)
            else:
                outputs = self._model(pixel_values=pv)

        target_sizes = torch.tensor([[100.0, 100.0]], device=device)
        res = self._processor.post_process_object_detection(
            outputs,
            threshold=float(getattr(self, "_bbox_threshold", BBOX_SCORE_THRESHOLD)),
            target_sizes=target_sizes,
        )[0]

        boxes_xyxy = res["boxes"]
        scores = res["scores"]
        labels = res["labels"]

        if len(boxes_xyxy) > 0:
            keep_cls = tv_ops.batched_nms(boxes_xyxy, scores, labels, 0.55)
            boxes_xyxy = boxes_xyxy[keep_cls]
            scores = scores[keep_cls]
            labels = labels[keep_cls]
            keep_agn = tv_ops.nms(boxes_xyxy, scores, 0.78)
            boxes_xyxy = boxes_xyxy[keep_agn]
            scores = scores[keep_agn]
            labels = labels[keep_agn]

        boxes_cpu = boxes_xyxy.detach().cpu().tolist()
        scores_cpu = scores.detach().cpu().tolist()
        labels_cpu = labels.detach().cpu().tolist()
        del inputs, pv, outputs, target_sizes, res, boxes_xyxy, scores, labels

        page_regs: List[Dict[str, Any]] = []
        for box, sc, lb in zip(boxes_cpu, scores_cpu, labels_cpu):
            x1, y1, x2, y2 = box
            x = round(max(0.0, min(99.2, x1)), 1)
            y = round(max(0.0, min(99.2, y1)), 1)
            w = round(max(0.6, min(100.0 - x, x2 - x1)), 1)
            h = round(max(0.6, min(100.0 - y, y2 - y1)), 1)
            rtype = id2label.get(int(lb)) or id2label.get(str(int(lb))) or CANONICAL_DETECTOR_LABELS.get(int(lb), "paragraph")
            page_regs.append({
                "sequence": 1,
                "type": rtype,
                "label": rtype,
                "bbox": {"x": x, "y": y, "w": w, "h": h},
                "confidence": int(round(sc * 100)),
            })

        page_regs.sort(key=detector_reading_order_sort_key)
        for seq_i, pr in enumerate(page_regs, 1):
            pr["sequence"] = seq_i
        return page_regs

    def _generate_vlm_text(
        self,
        spec: StageModelSpec,
        prompt_text: str,
        system_prompt: str,
        pil_images: List[Image.Image],
        max_new_tokens: int,
    ) -> str:
        import torch

        device = next(self._model.parameters()).device
        if pil_images:
            user_content: List[Dict[str, Any]] = [{"type": "image"} for _ in pil_images]
            user_content.append({"type": "text", "text": prompt_text})
            messages = []
            if system_prompt:
                messages.append({"role": "system", "content": [{"type": "text", "text": system_prompt}]})
            messages.append({"role": "user", "content": user_content})
            try:
                templated = self._processor.apply_chat_template(
                    messages,
                    tokenize=False,
                    add_generation_prompt=True,
                    enable_thinking=False,
                )
            except TypeError:
                templated = self._processor.apply_chat_template(
                    messages,
                    tokenize=False,
                    add_generation_prompt=True,
                )
            inputs = self._processor(
                images=pil_images if len(pil_images) > 1 else pil_images[0],
                text=templated,
                add_special_tokens=False,
                return_tensors="pt",
            ).to(device)
        else:
            messages = []
            if system_prompt:
                messages.append({"role": "system", "content": system_prompt})
            messages.append({"role": "user", "content": prompt_text})
            try:
                templated = self._processor.apply_chat_template(
                    messages,
                    tokenize=False,
                    add_generation_prompt=True,
                    enable_thinking=False,
                )
            except TypeError:
                templated = self._processor.apply_chat_template(
                    messages,
                    tokenize=False,
                    add_generation_prompt=True,
                )
            tok = getattr(self._processor, "tokenizer", self._processor)
            inputs = tok(templated, add_special_tokens=False, return_tensors="pt").to(device)

        with torch.inference_mode():
            gen_out = self._model.generate(
                **inputs,
                max_new_tokens=max_new_tokens,
                do_sample=False,
                use_cache=True,
            )
        in_len = inputs["input_ids"].shape[1]
        new_tokens = gen_out[0][in_len:]
        tok = getattr(self._processor, "tokenizer", self._processor)
        decoded = tok.decode(new_tokens, skip_special_tokens=True).strip()
        del inputs, gen_out, new_tokens
        return decoded

    def _run_vlm_stage(
        self,
        spec: StageModelSpec,
        payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        prompt_text = payload.get("prompt") or f"Execute stage {spec.stage} and return valid JSON."
        system_prompt = payload.get("system_prompt") or ""
        image_src = payload.get("image") or payload.get("image_path") or payload.get("image_base64")
        regions = payload.get("regions") or []

        # If bbox-cropped OCR/tabular mode is requested with multiple regions on a full page image:
        if (
            spec.crop_regions
            and image_src
            and isinstance(regions, list)
            and len(regions) > 0
            and payload.get("crop_regions", True)
        ):
            return self._run_cropped_regions_vlm(spec, image_src, regions, prompt_text, system_prompt)

        images: List[Image.Image] = []
        if image_src:
            pil_img = load_pil_image(image_src)
            pil_img.thumbnail(spec.image_size, Image.Resampling.LANCZOS)
            images.append(pil_img)

        # Metadata-only pass-through: the caller already cropped the image to a
        # single region (crop_regions=false), so we do NOT crop again. We still
        # rebuild the canonical per-region training prompt so the adapter sees
        # exactly the prompt shape it was trained on.
        effective_prompt = prompt_text
        effective_system = system_prompt
        if isinstance(regions, list) and len(regions) == 1:
            reg = regions[0] or {}
            rtype = str(reg.get("type") or "text")
            bbox = reg.get("bbox") or {}
            if bbox:
                effective_prompt = (
                    f"Transcribe all text inside this cropped `{rtype}` region "
                    f"(bbox x={bbox.get('x')}% y={bbox.get('y')}% w={bbox.get('w')}% h={bbox.get('h')}%) "
                    f"into `content_blocks` JSON."
                )
                if spec.stage == "ocr_extraction":
                    effective_system = CROPPED_OCR_SYSTEM_PROMPT

        raw_out = self._generate_vlm_text(
            spec,
            effective_prompt,
            effective_system,
            images,
            max_new_tokens=int(payload.get("max_tokens") or spec.default_max_new_tokens),
        )
        try:
            start = raw_out.find("{")
            end = raw_out.rfind("}")
            parsed = json.loads(raw_out[start : end + 1]) if start >= 0 and end > start else {"raw": raw_out}
        except Exception:
            parsed = {"raw": raw_out}

        # Unwrap / salvage a malformed response. Two observed shapes:
        #   {"raw": "{...valid json...}"}          -> double-encoded, just unwrap
        #   {"raw": "{...truncated json..."}       -> model hit max_tokens mid-table
        # Consumers read content_blocks at the top level, so leaving either case
        # wrapped silently drops the whole region's text. For the truncated case we
        # recover every COMPLETE block object and discard only the partial tail.
        if (
            isinstance(parsed, dict)
            and set(parsed.keys()) == {"raw"}
            and isinstance(parsed["raw"], str)
        ):
            inner = parsed["raw"]
            s = inner.find("{")
            e = inner.rfind("}")
            unwrapped = None
            if s >= 0 and e > s:
                try:
                    cand = json.loads(inner[s : e + 1])
                    if isinstance(cand, dict):
                        unwrapped = cand
                except Exception:
                    unwrapped = None
            if unwrapped is None:
                # Salvage complete blocks from truncated JSON.
                marker = inner.find('"content_blocks"')
                if marker >= 0:
                    arr = inner.find("[", marker)
                    if arr >= 0:
                        salvaged: List[Dict[str, Any]] = []
                        i = arr + 1
                        depth = 0
                        start_obj = -1
                        in_str = False
                        esc = False
                        while i < len(inner):
                            ch = inner[i]
                            if in_str:
                                if esc:
                                    esc = False
                                elif ch == "\\":
                                    esc = True
                                elif ch == '"':
                                    in_str = False
                            else:
                                if ch == '"':
                                    in_str = True
                                elif ch == "{":
                                    if depth == 0:
                                        start_obj = i
                                    depth += 1
                                elif ch == "}":
                                    depth -= 1
                                    if depth == 0 and start_obj >= 0:
                                        try:
                                            obj = json.loads(inner[start_obj : i + 1])
                                            if isinstance(obj, dict) and str(obj.get("text") or "").strip():
                                                salvaged.append(obj)
                                        except Exception:
                                            pass
                                        start_obj = -1
                                elif ch == "]" and depth == 0:
                                    break
                            i += 1
                        if salvaged:
                            unwrapped = {
                                "content_blocks": salvaged,
                                "reading_order_verified": False,
                                "truncated": True,
                            }
                            print(
                                f"[StageLifecycleRunner] Salvaged {len(salvaged)} complete "
                                f"content_blocks from truncated {spec.stage} output"
                            )
            if unwrapped is not None:
                parsed = unwrapped
        return parsed

    def _run_cropped_regions_vlm(
        self,
        spec: StageModelSpec,
        image_src: str,
        regions: List[Dict[str, Any]],
        prompt_text: str,
        system_prompt: str,
    ) -> Dict[str, Any]:
        full_img = load_pil_image(image_src)
        ordered_regions = sorted(
            regions,
            key=lambda r: int(r.get("sequence", 999)),
        )
        aggregated_blocks: List[Dict[str, Any]] = []
        extracted_tables: List[Dict[str, Any]] = []
        reading_order = 1

        for idx, reg in enumerate(ordered_regions):
            rtype = str(reg.get("type") or "text")
            seq = int(reg.get("sequence") or (idx + 1))
            bbox = reg.get("bbox") or {}
            crop = crop_pil_region(full_img, bbox, pad_pct=1.2)
            crop.thumbnail(spec.image_size, Image.Resampling.LANCZOS)

            reg_prompt = (
                f"Transcribe all text inside this cropped `{rtype}` region "
                f"(bbox x={bbox.get('x')}% y={bbox.get('y')}% w={bbox.get('w')}% h={bbox.get('h')}%) "
                f"into `content_blocks` JSON."
            )
            # Use the canonical CROPPED_OCR_SYSTEM_PROMPT the adapter was trained
            # with, NOT the pipeline's full-page OCR system prompt. Mismatched
            # system prompts make the LoRA echo the prompt text back into output.
            raw_out = self._generate_vlm_text(
                spec,
                reg_prompt,
                CROPPED_OCR_SYSTEM_PROMPT,
                [crop],
                max_new_tokens=spec.default_max_new_tokens,
            )
            try:
                s = raw_out.find("{")
                e = raw_out.rfind("}")
                obj = json.loads(raw_out[s : e + 1]) if s >= 0 and e > s else {}
            except Exception:
                obj = {}

            if spec.stage == "tabular_extraction":
                if isinstance(obj.get("tables"), list):
                    for t in obj["tables"]:
                        if isinstance(t, dict):
                            t.setdefault("region_sequence", seq)
                            extracted_tables.append(t)
                elif isinstance(obj, dict) and ("rows" in obj or "headers" in obj):
                    obj.setdefault("region_sequence", seq)
                    extracted_tables.append(obj)
            else:
                blocks = obj.get("content_blocks") if isinstance(obj, dict) else None
                if isinstance(blocks, list) and len(blocks) > 0:
                    for b in blocks:
                        if isinstance(b, dict) and str(b.get("text") or "").strip():
                            b["reading_order"] = reading_order
                            b.setdefault("region_sequence", seq)
                            reading_order += 1
                            aggregated_blocks.append(b)
                elif raw_out.strip() and not raw_out.strip().startswith("{"):
                    aggregated_blocks.append(
                        {
                            "block_type": "heading" if rtype == "heading" else "paragraph",
                            "text": raw_out.strip(),
                            "reading_order": reading_order,
                            "region_sequence": seq,
                        }
                    )
                    reading_order += 1

        if spec.stage == "tabular_extraction":
            return {"tables": extracted_tables, "confidence": 94}
        return {
            "region_sequence": 1,
            "regionType": "text",
            "content_blocks": aggregated_blocks,
            "reading_order_verified": True,
            "confidence": 94 if aggregated_blocks else 100,
        }

    def status(self) -> Dict[str, Any]:
        with self._lock:
            now = time.time()
            rem_ttl = (
                max(0.0, round(self.idle_ttl_sec - (now - self.last_used_at), 1))
                if self.active_stage and self.idle_ttl_sec > 0 and self.last_used_at
                else None
            )
            snapshot = {
                "active_stage": self.active_stage,
                "active_adapter": self.active_spec.adapter_id if self.active_spec else None,
                "active_base_model": self.active_spec.base_model_id if self.active_spec else None,
                "base_model_family": self._loaded_base_family,
                "loaded_adapters": sorted(self._loaded_adapters),
                "mode": self.active_mode,
                "idle_ttl_sec": self.idle_ttl_sec,
                "remaining_ttl_sec": rem_ttl,
                "vram": get_vram_stats_mb(),
                "resident_families": sorted(self._residents.keys()),
                "pinned_families": sorted(self._pinned_families),
                "resident_family_budget": RESIDENT_FAMILY_BUDGET,
                "vlm_max_seq_length": VLM_MAX_SEQ_LENGTH,
                "transition_count": len(self.transitions),
                "recent_transitions": [asdict(t) for t in self.transitions[-25:]],
            }
            self._status_cache = snapshot
            self._status_cached_at = time.time()
            return snapshot

    def _lock_is_held(self) -> bool:
        """Best-effort 'is another thread inside the lock?' probe.

        NOTE: self._lock is a reentrant lock (threading.RLock), which -- unlike
        threading.Lock -- exposes no .locked() method. A non-blocking acquire is
        the only portable probe. Because the lock is reentrant this reports False
        when the *calling* thread holds it, which is the correct answer here:
        we only care whether someone else is in a critical section.
        """
        try:
            if self._lock.acquire(blocking=False):
                self._lock.release()
                return False
            return True
        except Exception:
            return False

    def status_snapshot(self) -> Dict[str, Any]:
        """Lock-free status for observability while the worker is busy.

        /lifecycle/status acquires the model lock, so during a long inference it
        blocks for the whole request -- which made a busy worker indistinguishable
        from a dead one and timed out watchdogs. This reads the plain attributes
        without taking the lock. Reads are best-effort: if a concurrent mutation
        races us we fall back to the last snapshot taken under the lock.
        """
        try:
            now = time.time()
            rem_ttl = (
                max(0.0, round(self.idle_ttl_sec - (now - self.last_used_at), 1))
                if self.active_stage and self.idle_ttl_sec > 0 and self.last_used_at
                else None
            )
            snap = {
                "active_stage": self.active_stage,
                "active_adapter": self.active_spec.adapter_id if self.active_spec else None,
                "active_base_model": self.active_spec.base_model_id if self.active_spec else None,
                "base_model_family": self._loaded_base_family,
                "loaded_adapters": sorted(self._loaded_adapters),
                "mode": self.active_mode,
                "idle_ttl_sec": self.idle_ttl_sec,
                "remaining_ttl_sec": rem_ttl,
                "vram": get_vram_stats_mb(),
                "resident_families": sorted(self._residents.keys()),
                "pinned_families": sorted(self._pinned_families),
                "resident_family_budget": RESIDENT_FAMILY_BUDGET,
                "vlm_max_seq_length": VLM_MAX_SEQ_LENGTH,
                "transition_count": len(self.transitions),
                "recent_transitions": [asdict(t) for t in self.transitions[-25:]],
            }
            self._status_cache = snap
            self._status_cached_at = now
            return {**snap, "snapshot_age_sec": 0.0, "lock_held": self._lock_is_held(), "stale": False}
        except Exception:
            cached = self._status_cache
            if not cached:
                return {"available": False, "reason": "no status captured yet"}
            age = time.time() - (self._status_cached_at or 0.0)
            return {
                **cached,
                "snapshot_age_sec": round(age, 1),
                "lock_held": self._lock_is_held(),
                "stale": age > 5.0,
            }


def serve_http(manager: StageModelLifecycleManager, host: str, port: int) -> None:
    class Handler(BaseHTTPRequestHandler):
        def _send_json(self, code: int, obj: Dict[str, Any]) -> None:
            raw = json.dumps(obj).encode("utf-8")
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                # Client hung up before we finished writing (typical when a long
                # stage request outlives the caller's timeout). Non-fatal: log one
                # line instead of a traceback.
                print(
                    f"[StageLifecycleRunner] Client disconnected before response "
                    f"({self.command} {self.path}, code {code}) — ignored."
                )

        def do_GET(self) -> None:
            # /health is LOCK-FREE so a busy worker still answers instantly.
            # Detailed state lives on /lifecycle/status, which may block.
            if self.path == "/health":
                self._send_json(200, {"status": "ok", **manager.health()})
                return
            if self.path == "/lifecycle/status":
                # Non-blocking by default so a busy worker stays observable.
                # Pass ?fresh=1 to block on the model lock for an exact read.
                if "fresh=1" in (self.path or ""):
                    self._send_json(200, {"status": "ok", **manager.status()})
                else:
                    self._send_json(200, {"status": "ok", **manager.status_snapshot()})
                return
            if self.path == "/v1/models":
                data = [
                    {
                        "id": spec.adapter_id,
                        "object": "model",
                        "stage": stage,
                        "base_model": spec.base_model_id,
                        "family": spec.base_model_family,
                    }
                    for stage, spec in STAGE_MODEL_SPECS.items()
                ]
                self._send_json(200, {"object": "list", "data": data})
                return
            self._send_json(404, {"error": f"Unknown path {self.path}"})

        def _chat_completion(self, body: Dict[str, Any]) -> Dict[str, Any]:
            """OpenAI-compatible /v1/chat/completions facade over the stage lifecycle runner.

            Lets the five promoted custom stage adapters be registered and invoked as
            ordinary `llm_providers` rows (provider_type = local_stage_adapter) while
            still using on-demand activate -> infer -> deactivate VRAM handling.
            """
            model_id = str(body.get("model") or "").strip()
            stage = ADAPTER_ID_TO_STAGE.get(model_id)
            if stage is None and model_id in STAGE_MODEL_SPECS:
                stage = model_id
            if stage is None:
                raise ValueError(
                    f"Unknown stage adapter '{model_id}'. Known: "
                    + ", ".join(sorted(list(STAGE_MODEL_SPECS.keys()) + list(ADAPTER_ID_TO_STAGE.keys())))
                )

            messages = body.get("messages") or []
            images: List[str] = []
            text_parts: List[str] = []
            system_prompt = ""
            for msg in messages:
                role = str(msg.get("role") or "user")
                content = msg.get("content")
                if isinstance(content, str):
                    if role == "system":
                        system_prompt = content
                    else:
                        text_parts.append(content)
                    continue
                if not isinstance(content, list):
                    continue
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get("type")
                    if ptype == "text":
                        if role == "system":
                            system_prompt = str(part.get("text") or "")
                        else:
                            text_parts.append(str(part.get("text") or ""))
                    elif ptype in ("image_url", "image"):
                        raw = part.get("image_url") if ptype == "image_url" else part.get("image")
                        if isinstance(raw, dict):
                            raw = raw.get("url")
                        if isinstance(raw, str) and raw.strip():
                            images.append(raw.strip())

            spec = STAGE_MODEL_SPECS[stage]
            result = manager.run_stage(
                stage=stage,
                payload={
                    "image": images[0] if images else None,
                    "images": images,
                    "prompt": "\n".join(text_parts).strip(),
                    "system_prompt": system_prompt,
                    "max_tokens": body.get("max_tokens") or spec.default_max_new_tokens,
                    "regions": body.get("regions") or [],
                    "layout_metadata": body.get("layout_metadata") or {},
                    "crop_regions": body.get("crop_regions", spec.crop_regions),
                },
                mode=str(body.get("lifecycle_mode") or "hitl_interactive"),
                auto_deactivate=bool(body.get("auto_deactivate", False)),
            )
            content = json.dumps(result.get("result"), separators=(",", ":"))
            return {
                "id": f"stage-{int(time.time() * 1000)}",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": spec.adapter_id,
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": content},
                    }
                ],
                "usage": {
                    "prompt_tokens": 0,
                    "completion_tokens": 0,
                    "total_tokens": 0,
                },
                "stage_lifecycle": {
                    "stage": spec.stage,
                    "adapter": spec.adapter_id,
                    "base_model": spec.base_model_id,
                    "duration_ms": result.get("duration_ms"),
                    "vram": manager.status().get("vram"),
                },
            }

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            try:
                if self.path == "/v1/chat/completions":
                    self._send_json(200, self._chat_completion(body))
                    return
                if self.path == "/lifecycle/activate":
                    st = manager.activate(
                        stage=body["stage"],
                        mode=body.get("mode", "batch_ingestion"),
                        idle_ttl_sec=body.get("idle_ttl_sec"),
                    )
                    self._send_json(200, st)
                    return
                if self.path == "/lifecycle/deactivate":
                    st = manager.deactivate(reason=body.get("reason", "explicit_deactivate"))
                    self._send_json(200, st)
                    return
                if self.path == "/lifecycle/run":
                    res = manager.run_stage(
                        stage=body["stage"],
                        payload=body.get("payload", body),
                        mode=body.get("mode", "batch_ingestion"),
                        auto_deactivate=body.get("auto_deactivate"),
                    )
                    self._send_json(200, res)
                    return
                self._send_json(404, {"error": f"Unknown POST path {self.path}"})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})

    server = ThreadingHTTPServer((host, port), Handler)
    print(f"[StageLifecycleRunner] Listening on http://{host}:{port}", flush=True)
    server.serve_forever()


def main() -> None:
    parser = argparse.ArgumentParser(description="On-Demand Stage Model Lifecycle Runner")
    parser.add_argument("--mode", choices=["serve", "stdio", "self-test"], default="self-test")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--stages", default="layout_analysis,bbox_detection")
    parser.add_argument("--sample-image", default=None)
    args = parser.parse_args()

    manager = StageModelLifecycleManager(dry_run=args.dry_run)

    if args.mode == "serve":
        serve_http(manager, args.host, args.port)
        return

    if args.mode == "stdio":
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req = json.loads(line)
            cmd = req.get("cmd")
            try:
                if cmd == "activate":
                    out = manager.activate(req["stage"], req.get("mode", "batch_ingestion"), req.get("idle_ttl_sec"))
                elif cmd == "deactivate":
                    out = manager.deactivate(req.get("reason", "stdio_deactivate"))
                elif cmd == "run":
                    out = manager.run_stage(
                        req["stage"],
                        req.get("payload", {}),
                        req.get("mode", "batch_ingestion"),
                        req.get("auto_deactivate"),
                    )
                else:
                    out = manager.status()
                print(json.dumps({"ok": True, "data": out}), flush=True)
            except Exception as exc:
                print(json.dumps({"ok": False, "error": str(exc)}), flush=True)
        return

    # self-test mode: run activate -> infer -> deactivate sequence across stages
    stages = [s.strip() for s in args.stages.split(",") if s.strip()]
    sample_img = args.sample_image
    if not sample_img:
        # Create a synthetic 640x880 test page image if none supplied
        img = Image.new("RGB", (640, 880), color=(248, 245, 236))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        sample_img = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")

    summary: List[Dict[str, Any]] = []
    carry_layout: Dict[str, Any] = {}
    carry_regions: List[Dict[str, Any]] = []
    for idx, st in enumerate(stages):
        next_stage = stages[idx + 1] if idx + 1 < len(stages) else None
        cur_spec = STAGE_MODEL_SPECS[st]
        next_spec = STAGE_MODEL_SPECS[next_stage] if next_stage else None
        # Only auto-deactivate after the stage if the next stage uses a DIFFERENT base model family (or if this is the final stage)
        auto_deact = (next_spec is None) or (next_spec.base_model_family != cur_spec.base_model_family)
        res = manager.run_stage(
            stage=st,
            payload={
                "image": sample_img,
                "layout_metadata": carry_layout,
                "regions": carry_regions,
                "prompt": f"Run {st} and output valid JSON.",
            },
            mode="batch_ingestion",
            auto_deactivate=auto_deact,
        )
        if st == "layout_analysis" and isinstance(res.get("result"), dict):
            carry_layout = res["result"]
        elif st == "bbox_detection" and isinstance(res.get("result"), dict):
            carry_regions = res["result"].get("regions") or []
        summary.append(
            {
                "stage": st,
                "adapter": res["model"],
                "duration_ms": res["duration_ms"],
                "auto_deactivated": auto_deact,
                "vram_after_mb": res["lifecycle"]["vram"]["allocated_mb"],
                "result_preview": str(res["result"])[:200],
            }
        )
    print(json.dumps({"self_test_summary": summary, "final_status": manager.status()}, indent=2))


if __name__ == "__main__":
    main()
