#!/usr/bin/env python3
"""Unsloth stage-specific LoRA/QLoRA trainer for Kodex TTRPG OCR specialist models.

Consumes the ChatML/Unsloth JSONL emitted by the corpus exporters
(server/pipeline/runner.ts :: exportStageDatasetAsJsonl and
server/pipeline/corpusAdapter.ts :: exportCorpusStageJsonl), whose records look like::

    {"messages": [{"role":"system","content":...},
                  {"role":"user","content":[image parts]|"text"|[{...parts}]},
                  {"role":"assistant","content":"<target JSON>"}],
     "metadata": {"documentId":..,"pageId":..,"pageNumber":..,
                  "stage":"..","split":"train|val|test",...}}

Each pipeline stage gets its own architecture & LoRA layer targeting (see
STAGE_CONFIGS below): vision stages train via Unsloth FastVisionModel with
per-stage finetune_vision_layers / finetune_language_layers flags; the text-only
content_break_detect stage trains via FastLanguageModel QLoRA. Response-only loss
masking (train_on_responses_only) keeps gradients on the assistant JSON only.

Outputs:
  <output-dir>/adapter/          HuggingFace PEFT LoRA adapter
                                 (vLLM --enable-lora --lora-modules multi-LoRA
                                  serving on Asus / Susa)
  <output-dir>/gguf/             merged quantised GGUF (--export-gguf,
                                 q4_k_m / q8_0 for LM Studio on Pipboy / Framework)
  <output-dir>/training_manifest.json   reproducibility record (dataset hashes,
                                 hyperparameters, split counts)

Examples:
  # Structural validation only — no GPU / no unsloth install required:
  python scripts/tuning/train_stage_lora.py --stage bbox_detection \
      --train-jsonl data/corpus/bbox.train.jsonl \
      --base-model unsloth/Qwen3.5-4B --dry-run

  # Retraining requirement: use unsloth/Qwen3.5-4B, not Qwen2.5-VL-7B-Instruct.
  # This is an explicit run choice; the generic stage defaults remain unchanged.
  # Real QLoRA run:
  python scripts/tuning/train_stage_lora.py --stage bbox_detection \
      --train-jsonl data/corpus/bbox.train.jsonl \
      --val-jsonl   data/corpus/bbox.val.jsonl \
      --base-model  unsloth/Qwen3.5-4B \
      --output-dir  runs/kodex-bbox-lora-v1 --epochs 3 --lr 2e-4 \
      --export-gguf q4_k_m

  # Then score the promoted adapter on the locked golden split:
  python scripts/tuning/evaluate_stage.py --stage bbox_detection \
      --gt-jsonl data/corpus/bbox.test.jsonl --pred-jsonl runs/bbox.test.pred.jsonl \
      --split test

Requires (for real training only): unsloth, UnslothColab-compatible torch stack,
datasets, trl, peft. Dry-run and --help work with the plain Python stdlib.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import json
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

# Path-safe import of the sibling scorer (works via `python scripts/tuning/...`,
# `python -m unittest ...` from repo root, or as an installed script).
sys.path.insert(0, str(Path(__file__).resolve().parent))
import evaluate_stage as ev  # noqa: E402

# ──────────────────────────────────────────────────────────────────────────────
# Stage architecture configs (r/alpha & layer targeting per E6 spec)
# ──────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class StageConfig:
    stage: str
    architecture: str                     # "FastVisionModel" | "FastLanguageModel"
    default_base_model: str
    suggested_base_models: Tuple[str, ...]
    finetune_vision_layers: bool
    finetune_language_layers: bool
    lora_r: int
    lora_alpha: int
    adapter_name: str                     # canonical name shared with stageProfiles E5
    requires_images: bool = True
    max_seq_length: int = 2048
    notes: str = ""
    expected_base_family: Optional[str] = None


STAGE_CONFIGS: Dict[str, StageConfig] = {
    "layout_analysis": StageConfig(
        stage="layout_analysis",
        architecture="FastVisionModel",
        default_base_model="unsloth/Qwen3.5-4B",
        expected_base_family="qwen3.5-4b",
        suggested_base_models=("google/gemma-4-e4b", "Qwen/Qwen2.5-VL-3B-Instruct"),
        finetune_vision_layers=True,
        finetune_language_layers=True,
        lora_r=16, lora_alpha=32,
        adapter_name="kodex-layout-lora",
        notes="Macro layout classification — vision + language adaptation.",
    ),
    "bbox_detection": StageConfig(
        stage="bbox_detection",
        architecture="FastVisionModel",
        default_base_model="unsloth/Qwen3.5-4B",
        expected_base_family="qwen3.5-4b",
        suggested_base_models=("google/gemma-4-12b-it", "Qwen/Qwen2.5-VL-7B-Instruct"),
        finetune_vision_layers=True,
        finetune_language_layers=True,
        lora_r=32, lora_alpha=64,
        adapter_name="kodex-bbox-lora",
        notes="2D grounding is vision-critical: wider rank, vision layers ON.",
    ),
    "ocr_extraction": StageConfig(
        stage="ocr_extraction",
        architecture="FastVisionModel",
        default_base_model="unsloth/Qwen3.5-4B",
        expected_base_family="qwen3.5-4b",
        suggested_base_models=("Qwen/Qwen2.5-VL-7B-Instruct", "google/gemma-4-12b-it"),
        finetune_vision_layers=False,   # preserve pretrained glyph recognition
        finetune_language_layers=True,  # adapt JSON block structure + abbreviations
        lora_r=16, lora_alpha=32,
        adapter_name="kodex-ocr-lora",
        notes="Vision layers frozen: adapts content_blocks JSON structure and "
              "canonical TTRPG abbreviations without degrading glyph features.",
    ),
    "tabular_extraction": StageConfig(
        stage="tabular_extraction",
        architecture="FastVisionModel",
        default_base_model="unsloth/Qwen3.5-4B",
        expected_base_family="qwen3.5-4b",
        suggested_base_models=("Qwen/Qwen2.5-VL-7B-Instruct", "google/gemma-4-12b-it"),
        finetune_vision_layers=True,
        finetune_language_layers=True,
        lora_r=32, lora_alpha=64,
        adapter_name="kodex-tabular-lora",
        notes="Cropped table/stat_block region images → merged-cell structure "
              "needs vision-layer adaptation.",
    ),
    "content_break_detect": StageConfig(
        stage="content_break_detect",
        architecture="FastLanguageModel",
        default_base_model="Qwen/Qwen3-4B",
        expected_base_family="qwen3",
        suggested_base_models=("qwen3.8-flash-next", "Qwen/Qwen3-4B"),
        finetune_vision_layers=False,
        finetune_language_layers=True,
        lora_r=16, lora_alpha=32,
        adapter_name="kodex-breaks-lora",
        requires_images=False,
        max_seq_length=8192,
        notes="Text-only QLoRA over block skeletons + prev-page tail buffers.",
    ),
}

# ChatML turn markers used for train_on_responses_only masking, keyed by
# base-model family. Override with --instruction-part / --response-part.
RESPONSE_MASK_MARKERS: Tuple[Tuple[Tuple[str, str], Tuple[str, ...]], ...] = (
    (("<|im_start|>user\n", "<|im_start|>assistant\n"), ("qwen", "qwopus")),
    (("<start_of_turn>user\n", "<start_of_turn>model\n"), ("gemma",)),
    (("<|im_start|>user\n", "<|im_start|>assistant\n"), ("",)),  # fallback
)


def assert_base_family(cfg, base_model: str) -> None:
    """Hard guard: the resolved base must match cfg.expected_base_family.
    Raises AssertionError (not a bare assert) so -O cannot strip it."""
    fam = getattr(cfg, "expected_base_family", None)
    if not fam:
        return
    if fam.casefold() not in str(base_model).casefold():
        raise AssertionError(
            "resolved base_model " + repr(base_model)
            + " is not in the expected family " + repr(fam)
            + " for stage " + repr(getattr(cfg, "stage", "?"))
            + " (default=" + repr(getattr(cfg, "default_base_model", "?")) + ")."
            + " Pass a matching --base-model or fix the stage default.")

def response_mask_parts(base_model: str,
                        override_instruction: Optional[str],
                        override_response: Optional[str]) -> Tuple[str, str]:
    if override_instruction and override_response:
        return override_instruction, override_response
    name = base_model.casefold()
    for (instr, resp), families in RESPONSE_MASK_MARKERS:
        if any(fam and fam in name for fam in families):
            return instr, resp
    return RESPONSE_MASK_MARKERS[-1][0]


# ──────────────────────────────────────────────────────────────────────────────
# Dataset validation (used by --dry-run and pre-train gating)
# ──────────────────────────────────────────────────────────────────────────────

IMAGE_DATA_URL_RE = re.compile(
    r"^data:image/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=\s]+)$",
    re.IGNORECASE)
_IMAGE_MAGICS = {b"\x89PNG\r\n\x1a\n": "png", b"\xff\xd8\xff": "jpeg",
                 b"GIF8": "gif", b"RIFF": "webp/bmp-ish", b"BM": "bmp"}


def validate_image_data_url(url: str) -> Optional[str]:
    """Return None if the data URL is a decodable image, else an error string."""
    m = IMAGE_DATA_URL_RE.match(url.strip())
    if not m:
        return "not a data:image/(png|jpeg|webp|gif|bmp);base64 URL"
    try:
        raw = base64.b64decode(m.group(2), validate=True)
    except (binascii.Error, ValueError) as e:
        return f"base64 decode failed: {e}"
    if len(raw) < 16:
        return f"decoded payload too small ({len(raw)} bytes)"
    if not any(raw.startswith(magic) for magic in _IMAGE_MAGICS):
        return "decoded bytes are not a recognised image header"
    return None


def _user_parts(record: Dict[str, Any]) -> Tuple[List[Any], List[str]]:
    """(content_parts, image_urls) for the last user message."""
    parts: List[Any] = []
    images: List[str] = []
    for msg in record.get("messages", []):
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content")
        if isinstance(content, str):
            parts.append({"type": "text", "text": content})
            continue
        if isinstance(content, list):
            parts.extend(content)
    for p in parts:
        if not isinstance(p, dict):
            continue
        url = None
        if p.get("type") == "image" and isinstance(p.get("image"), str):
            url = p["image"]
        elif p.get("type") == "image_url" and isinstance(p.get("image_url"), dict):
            url = p["image_url"].get("url")
        if isinstance(url, str) and url.startswith("data:"):
            images.append(url)
    return parts, images


def validate_record_json(stage: str, obj: Dict[str, Any], where: str) -> List[str]:
    """Schema checks for one assistant JSON payload. Returns error strings."""
    errs: List[str] = []
    if stage == "layout_analysis":
        lt = obj.get("layout_type")
        if not isinstance(lt, str) or lt.casefold() not in ev.LAYOUT_TYPES:
            errs.append(f"{where}: layout_type {lt!r} not in 13-class enum")
        cols = ev.as_int(obj.get("columns"))
        if cols is None or not 1 <= cols <= 4:
            errs.append(f"{where}: columns {obj.get('columns')!r} not int 1-4")
        for flag in ev.LAYOUT_FLAGS:
            if flag not in obj:
                errs.append(f"{where}: missing {flag}")
    elif stage == "bbox_detection":
        regions = obj.get("regions")
        if not isinstance(regions, list) or not regions:
            errs.append(f"{where}: 'regions' must be a non-empty list")
        else:
            for i, r in enumerate(regions):
                if not isinstance(r, dict):
                    errs.append(f"{where}: regions[{i}] not an object"); continue
                if str(r.get("type", "")).casefold() not in ev.REGION_TYPES:
                    errs.append(f"{where}: regions[{i}].type {r.get('type')!r} "
                                f"outside 17-class vocabulary")
                if ev.bbox_of(r) is None:
                    errs.append(f"{where}: regions[{i}].bbox invalid")
    elif stage == "ocr_extraction":
        blocks = obj.get("content_blocks")
        if not isinstance(blocks, list):
            errs.append(f"{where}: missing 'content_blocks' array")
        else:
            for i, b in enumerate(blocks):
                if isinstance(b, dict):
                    bt = str(b.get("block_type", b.get("type", ""))).casefold()
                    if bt not in ev.OCR_BLOCK_TYPES:
                        errs.append(f"{where}: content_blocks[{i}].block_type "
                                    f"{b.get('block_type')!r} invalid")
                elif not isinstance(b, str):
                    errs.append(f"{where}: content_blocks[{i}] not an object/string")
    elif stage == "tabular_extraction":
        for key in ("column_headers", "rows"):
            if not isinstance(obj.get(key), list):
                errs.append(f"{where}: '{key}' must be a list")
        tt = str(obj.get("table_type", "")).casefold()
        if tt not in ev.TABLE_TYPES:
            errs.append(f"{where}: table_type {obj.get('table_type')!r} invalid")
    elif stage == "content_break_detect":
        breaks = obj.get("structural_breaks")
        if not isinstance(breaks, list):
            errs.append(f"{where}: 'structural_breaks' must be a list")
        else:
            for i, b in enumerate(breaks):
                bt = str((b or {}).get("break_type", "")).casefold() if isinstance(b, dict) else ""
                if bt not in ev.BREAK_TYPES:
                    errs.append(f"{where}: structural_breaks[{i}].break_type "
                                f"invalid ({bt or b!r})")
        cont = obj.get("continuity")
        if not isinstance(cont, dict):
            errs.append(f"{where}: 'continuity' must be an object")
        else:
            for key in ("continues_from_previous_page", "continues_to_next_page",
                        "continues_to_printed_page", "continued_from_printed_page",
                        "continuation_marker_text", "mid_sentence_break_at_end",
                        "section_continues_from_previous_page"):
                if key not in cont:
                    errs.append(f"{where}: continuity missing '{key}'")
    return errs


@dataclass
class DatasetReport:
    path: str
    stage: str
    total_lines: int = 0
    valid_records: int = 0
    errors: List[str] = field(default_factory=list)
    split_counts: Counter = field(default_factory=Counter)
    stage_mismatches: int = 0
    images_checked: int = 0
    assistant_json_ok: int = 0
    assistant_json_bad: int = 0


def validate_jsonl(path: str, stage: str, check_images: bool = True) -> DatasetReport:
    """Structural validation of a stage JSONL: ChatML shape, image data URLs,
    assistant JSON schema conformance, metadata.stage / metadata.split tags."""
    rep = DatasetReport(path=path, stage=stage)
    cfg = STAGE_CONFIGS[stage]
    p = Path(path)
    if not p.is_file():
        rep.errors.append(f"{path}: file not found")
        return rep
    with open(p, "r", encoding="utf-8") as fh:
        for line_no, line in enumerate(fh, 1):
            if not line.strip():
                continue
            rep.total_lines += 1
            where = f"line {line_no}"
            try:
                rec = json.loads(line)
            except json.JSONDecodeError as e:
                rep.errors.append(f"{where}: bad JSON ({e})")
                continue
            if not isinstance(rec, dict) or not isinstance(rec.get("messages"), list):
                rep.errors.append(f"{where}: missing 'messages' array")
                continue
            roles = [m.get("role") for m in rec["messages"] if isinstance(m, dict)]
            if "system" not in roles or "user" not in roles or "assistant" not in roles:
                rep.errors.append(f"{where}: messages need system+user+assistant "
                                  f"(got {roles})")
                continue
            md = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
            if md.get("stage") and md.get("stage") != stage:
                rep.stage_mismatches += 1
                rep.errors.append(f"{where}: metadata.stage "
                                  f"{md.get('stage')!r} != --stage {stage!r}")
                continue
            if not md.get("split"):
                rep.split_counts["<untagged→train>"] += 1
            else:
                rep.split_counts[str(md["split"])] += 1
            # Validate exactly the image representation consumed by the collator.
            if cfg.requires_images:
                try:
                    prepared = _prepare_unsloth_vision(rec)
                except ValueError as e:
                    if str(e) == "vision record has no images":
                        rep.errors.append(f"{where}: vision-stage record has no image part")
                    else:
                        rep.errors.append(f"{where}: invalid vision record: {e}")
                    continue
                user_has_image = any(
                    msg.get("role") == "user" and any(
                        part.get("type") == "image" for part in msg["content"])
                    for msg in prepared["messages"])
                if not user_has_image:
                    rep.errors.append(f"{where}: vision-stage record has no image part in user message")
                    continue
                images = prepared["images"]
            else:
                _parts, images = _user_parts(rec)
            if check_images:
                bad_img = False
                for url in images:
                    rep.images_checked += 1
                    err = validate_image_data_url(url)
                    if err:
                        rep.errors.append(f"{where}: image data URL invalid — {err}")
                        bad_img = True
                if bad_img:
                    continue
            # Assistant target must be parseable stage JSON.
            assistant = ev.assistant_content(rec)
            obj = ev.extract_json_object(assistant)
            if obj is None:
                rep.assistant_json_bad += 1
                rep.errors.append(f"{where}: assistant content is not a JSON object")
                continue
            rep.assistant_json_ok += 1
            errs = validate_record_json(stage, obj, where)
            if errs:
                rep.errors.extend(errs)
                continue
            rep.valid_records += 1
    return rep


# ──────────────────────────────────────────────────────────────────────────────
# Dataset loading for training (kept unsloth-free; returns raw message lists)
# ──────────────────────────────────────────────────────────────────────────────

def _prepare_unsloth_vision(record: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize chat parts and align image markers with the collator's images column.

    Exporters emit inline image data as either image or image_url parts. Move
    image payloads out of heterogeneous message structs before Arrow conversion,
    and use the collator's images-column path to decode them.
    Existing bare markers consume existing column entries in encounter order.
    """
    messages = record.get("messages")
    if not isinstance(messages, list):
        raise ValueError("vision record must contain a messages list")
    column = record.get("images", [])
    if not isinstance(column, list):
        raise ValueError("vision record images must be a list")
    column_index = 0
    images: List[str] = []
    normalized = []
    for msg in messages:
        if not isinstance(msg, dict):
            raise ValueError("vision messages must be objects")
        content = msg.get("content")
        if isinstance(content, str):
            content = [{"type": "text", "text": content}]
        if not isinstance(content, list):
            raise ValueError("vision message content must be a string or list")
        parts = []
        for part in content:
            if not isinstance(part, dict):
                raise ValueError("vision content parts must be objects")
            kind = part.get("type")
            if kind == "text":
                parts.append(dict(part))
                continue
            if kind == "image":
                payload = part.get("image")
                if payload is None:
                    if column_index >= len(column):
                        raise ValueError("image marker has no corresponding image")
                    payload = column[column_index]
                    column_index += 1
            elif kind == "image_url":
                value = part.get("image_url")
                payload = value.get("url") if isinstance(value, dict) else value
            else:
                raise ValueError(f"unsupported vision content part: {kind!r}")
            if not isinstance(payload, str) or not payload.strip():
                raise ValueError("vision image must be a non-empty URL, data URL, or path")
            images.append(payload)
            parts.append({"type": "image"})
        normalized.append({**msg, "content": parts})
    if column_index != len(column):
        raise ValueError("vision images column has unmatched entries")
    if not images:
        raise ValueError("vision record has no images")
    return {**record, "messages": normalized, "images": images}


def load_train_records(path: str, stage: str, split_filter: Optional[str] = None
                       ) -> List[Dict[str, Any]]:
    """Load validated ChatML records for --train-jsonl/--val-jsonl."""
    out: List[Dict[str, Any]] = []
    for line_no, rec, _raw in ev.iter_jsonl(path):
        if rec is None or not isinstance(rec.get("messages"), list):
            continue
        md = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
        if md.get("stage") and md.get("stage") != stage:
            continue
        if split_filter and ev.record_split(rec) != split_filter:
            continue
        row = {"messages": rec["messages"]}
        if "images" in rec:
            row["images"] = rec["images"]
        out.append(row)
    return out


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ──────────────────────────────────────────────────────────────────────────────
# CLI
# ──────────────────────────────────────────────────────────────────────────────

def build_arg_parser() -> argparse.ArgumentParser:
    stages = list(STAGE_CONFIGS)
    ap = argparse.ArgumentParser(
        prog="train_stage_lora.py",
        description="Train a stage-specific Unsloth LoRA/QLoRA adapter for the "
                    "Kodex TTRPG OCR pipeline. Each --stage selects the "
                    "architecture (FastVisionModel/FastLanguageModel), vision/"
                    "language layer targeting, and LoRA rank/alpha:",
        epilog="Dry-run validates JSONL structure, image data URLs, assistant "
               "JSON schema and stage config with no GPU or unsloth install:\n"
               "  python scripts/tuning/train_stage_lora.py --stage layout_analysis "
               "--train-jsonl ds.jsonl --dry-run\n\n"
               "Adapter output dirs follow the canonical stageProfiles names "
               "(kodex-layout-lora, kodex-bbox-lora, kodex-ocr-lora, "
               "kodex-tabular-lora, kodex-breaks-lora).",
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--stage", required=True, choices=stages,
                    help="Pipeline stage whose specialist model is being tuned")
    ap.add_argument("--train-jsonl", required=True,
                    help="ChatML JSONL from exportCorpusStageJsonl (split=train)")
    ap.add_argument("--val-jsonl", default=None,
                    help="Optional held-out JSONL (split=val). If omitted, 10%% of "
                         "train records are split off deterministically.")
    ap.add_argument("--base-model", default=None,
                    help="Base model id/repo. Defaults to the stage config's "
                         f"suggestion. Per-stage defaults: "
                         + "; ".join(f"{s}={STAGE_CONFIGS[s].default_base_model}"
                                     for s in stages))
    ap.add_argument("--output-dir", default=None,
                    help="Run directory (adapter/, gguf/, training_manifest.json). "
                         "Required unless --dry-run.")
    ap.add_argument("--epochs", type=float, default=3.0)
    ap.add_argument("--lr", type=float, default=2e-4,
                    help="Learning rate (default 2e-4, typical QLoRA range 1e-5–2e-4)")
    ap.add_argument("--lora-rank", type=int, default=None,
                    help="LoRA r. Default per stage: "
                    + ", ".join(f"{s}={c.lora_r}" for s, c in STAGE_CONFIGS.items()))
    ap.add_argument("--lora-alpha", type=int, default=None,
                    help="LoRA alpha (default: stage config, generally 2×rank)")
    ap.add_argument("--export-gguf", choices=("q4_k_m", "q8_0"), default=None,
                    help="Additionally merge+export a quantised GGUF for LM Studio "
                         "(Pipboy/Framework). Omit for PEFT adapter only (vLLM "
                         "multi-LoRA on Asus/Susa).")
    ap.add_argument("--dry-run", action="store_true",
                    help="Validate datasets + stage config and exit; no GPU needed")
    ap.add_argument("--adapter-name", default=None,
                    help="Override the canonical kodex-*-lora adapter name")
    ap.add_argument("--max-seq-length", type=int, default=None,
                    help="Default: stage config (2048 vision / 8192 breaks)")
    ap.add_argument("--batch-size", type=int, default=4)
    ap.add_argument("--grad-accum", type=int, default=4)
    ap.add_argument("--warmup-steps", type=int, default=20)
    ap.add_argument("--weight-decay", type=float, default=0.01)
    ap.add_argument("--seed", type=int, default=3407)
    ap.add_argument("--load-in-4bit", action=argparse.BooleanOptionalAction,
                    default=True, help="QLoRA 4-bit base quantisation (default on)")
    ap.add_argument("--instruction-part", default=None,
                    help="ChatML instruction marker for response-only loss masking")
    ap.add_argument("--response-part", default=None,
                    help="ChatML response marker for response-only loss masking")
    ap.add_argument("--skip-validation", action="store_true",
                    help="Do not run the pre-train structural validation gate")
    return ap


def print_stage_config(cfg: StageConfig, args: argparse.Namespace) -> Dict[str, Any]:
    lora_r = args.lora_rank if args.lora_rank is not None else cfg.lora_r
    lora_alpha = (args.lora_alpha if args.lora_alpha is not None
                  else (lora_r * 2 if args.lora_rank is not None else cfg.lora_alpha))
    resolved = {
        "stage": cfg.stage,
        "architecture": cfg.architecture,
        "base_model": args.base_model or cfg.default_base_model,
        "suggested_base_models": list(cfg.suggested_base_models),
        "finetune_vision_layers": cfg.finetune_vision_layers,
        "finetune_language_layers": cfg.finetune_language_layers,
        "lora_r": lora_r,
        "lora_alpha": lora_alpha,
        "adapter_name": args.adapter_name or cfg.adapter_name,
        "max_seq_length": args.max_seq_length or cfg.max_seq_length,
        "requires_images": cfg.requires_images,
        "response_mask_parts": response_mask_parts(
            args.base_model or cfg.default_base_model,
            args.instruction_part, args.response_part),
        "notes": cfg.notes,
    }
    print("[stage-config] " + json.dumps(resolved, indent=2))
    return resolved


# ──────────────────────────────────────────────────────────────────────────────
# Real training path (imports unsloth lazily)
# ──────────────────────────────────────────────────────────────────────────────

def _require_training_stack() -> None:
    missing = []
    try:
        import unsloth  # noqa: F401
    except Exception:
        missing.append("unsloth (pip install 'unsloth[vlm]' — GPU + CUDA required)")
    try:
        import torch  # noqa: F401
    except Exception:
        missing.append("torch")
    try:
        import trl  # noqa: F401
    except Exception:
        missing.append("trl")
    if missing:
        print("Training requires the GPU stack; not importable here:\n  - "
              + "\n  - ".join(missing)
              + "\nUse --dry-run to validate datasets/config without it.",
              file=sys.stderr)
        raise SystemExit(3)


def train(args: argparse.Namespace) -> int:
    _require_training_stack()
    from unsloth import FastLanguageModel, FastVisionModel
    from trl import SFTConfig, SFTTrainer
    from datasets import Dataset

    cfg = STAGE_CONFIGS[args.stage]
    resolved = print_stage_config(cfg, args)
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    is_vision = cfg.architecture == "FastVisionModel"
    max_seq_len = resolved["max_seq_length"]
    base_model = resolved["base_model"]

    loader = FastVisionModel if is_vision else FastLanguageModel
    print(f"[load] {base_model} ({'4-bit QLoRA' if args.load_in_4bit else 'fp16'}) …")
    model, tokenizer = loader.from_pretrained(
        base_model,
        load_in_4bit=args.load_in_4bit,
        max_seq_length=max_seq_len,
        full_finetuning=False,
    )
    processor = None
    if is_vision:
        processor = tokenizer  # FastVisionModel returns (model, processor)

    peft_kwargs = dict(
        r=resolved["lora_r"],
        lora_alpha=resolved["lora_alpha"],
        lora_dropout=0.0,
        bias="none",
        use_gradient_checkpointing="unsloth",
        random_state=args.seed,
        target_modules="all-linear",
    )
    if is_vision:
        FastVisionModel.for_training(model)
        model = FastVisionModel.get_peft_model(
            model,
            finetune_vision_layers=cfg.finetune_vision_layers,
            finetune_language_layers=cfg.finetune_language_layers,
            finetune_attention_modules=True,
            finetune_mlp_modules=True,
            **peft_kwargs)
    else:
        FastLanguageModel.for_training(model)
        model = FastLanguageModel.get_peft_model(model, **peft_kwargs)

    train_records = load_train_records(args.train_jsonl, args.stage)
    if args.val_jsonl:
        val_records = load_train_records(args.val_jsonl, args.stage)
    else:
        # Deterministic 90/10 holdout from train when no explicit val file.
        idx = sorted(range(len(train_records)),
                     key=lambda i: hashlib.sha256(str((args.seed, i)).encode()).hexdigest())
        cut = max(1, int(len(idx) * 0.9)) if idx else 0
        keep = sorted(idx[:cut])
        hold = sorted(idx[cut:])
        val_records = [train_records[i] for i in hold]
        train_records = [train_records[i] for i in keep]
    if not train_records:
        print("error: no usable training records", file=sys.stderr)
        return 4

    config_kwargs: Dict[str, Any] = dict(
        per_device_train_batch_size=args.batch_size,
        gradient_accumulation_steps=args.grad_accum,
        num_train_epochs=args.epochs,
        learning_rate=args.lr,
        warmup_steps=args.warmup_steps,
        weight_decay=args.weight_decay,
        optim="adamw_8bit" if args.load_in_4bit else "adamw_torch",
        logging_steps=5,
        save_strategy="epoch",
        seed=args.seed,
        max_length=max_seq_len,
        output_dir=str(out_dir / "checkpoint"),
        report_to="none",
    )
    if is_vision:
        # Normalize before Arrow conversion, then retain both columns for the
        # vision collator; installed TRL requires a datasets.Dataset, not a list.
        config_kwargs.update(remove_unused_columns=False, dataset_text_field="",
                             dataset_kwargs={"skip_prepare_dataset": True})
        train_ds = Dataset.from_list([_prepare_unsloth_vision(r) for r in train_records])
        val_ds = Dataset.from_list([_prepare_unsloth_vision(r) for r in val_records]) if val_records else None
        from unsloth.trainer import UnslothVisionDataCollator
        instr, resp = resolved["response_mask_parts"]
        collator = UnslothVisionDataCollator(
            model, processor, resize="min", max_seq_length=max_seq_len,
            train_on_responses_only=True, instruction_part=instr, response_part=resp)
        sft_kwargs = dict(model=model, processing_class=processor,
                          train_dataset=train_ds, eval_dataset=val_ds,
                          data_collator=collator, args=SFTConfig(**config_kwargs))
    else:
        # Standard ChatML formatting for the text-only breaks stage.
        formatted = [{"text": tokenizer.apply_chat_template(
            r["messages"], tokenize=False, add_generation_prompt=False)}
            for r in train_records]
        train_ds = Dataset.from_list(formatted)
        val_ds = Dataset.from_list([{"text": tokenizer.apply_chat_template(
            r["messages"], tokenize=False, add_generation_prompt=False)}
            for r in val_records]) if val_records else None
        sft_kwargs = dict(model=model, processing_class=tokenizer,
                          train_dataset=train_ds, eval_dataset=val_ds,
                          args=SFTConfig(**config_kwargs))

    print("[train] starting SFTTrainer …")
    trainer = SFTTrainer(**sft_kwargs)
    if not is_vision:
        from unsloth.chat_templates import train_on_responses_only
        instr, resp = resolved["response_mask_parts"]
        trainer = train_on_responses_only(
            trainer, instruction_part=instr, response_part=resp)

    stats = trainer.train()
    print(f"[train] done: {stats}")

    adapter_dir = out_dir / "adapter"
    if is_vision:
        model.save_pretrained(str(adapter_dir), safe_serialization=True)
        processor.save_pretrained(str(adapter_dir))
    else:
        model.save_pretrained(str(adapter_dir), safe_serialization=True)
        tokenizer.save_pretrained(str(adapter_dir))
    print(f"[save] PEFT adapter → {adapter_dir}  "
          f"(vLLM: --enable-lora --lora-modules {resolved['adapter_name']}={adapter_dir})")

    if args.export_gguf:
        _export_gguf(model, tokenizer, processor, is_vision, args, out_dir, resolved)

    manifest = {
        "stage": cfg.stage,
        "adapter_name": resolved["adapter_name"],
        "config": resolved,
        "hyperparameters": {"epochs": args.epochs, "lr": args.lr,
                            "batch_size": args.batch_size,
                            "grad_accum": args.grad_accum,
                            "seed": args.seed,
                            "load_in_4bit": args.load_in_4bit},
        "datasets": {"train": {"path": str(args.train_jsonl),
                               "sha256": sha256_file(args.train_jsonl),
                               "records": len(train_records)},
                     "val": {"path": str(args.val_jsonl) if args.val_jsonl else None,
                             "sha256": sha256_file(args.val_jsonl) if args.val_jsonl
                             else None,
                             "records": len(val_records)}},
        "gguf_quant": args.export_gguf,
        "train_loss": getattr(stats, "training_loss", None),
    }
    (out_dir / "training_manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"[save] manifest → {out_dir / 'training_manifest.json'}")
    print("\nNext: generate predictions on the locked golden split and gate promotion:\n"
          f"  python scripts/tuning/evaluate_stage.py --stage {cfg.stage} \\\n"
          f"      --gt-jsonl data/corpus/{cfg.stage}.test.jsonl \\\n"
          f"      --pred-jsonl runs/<preds>.jsonl --split test")
    return 0


def _export_gguf(model, tokenizer, processor, is_vision: bool,
                 args: argparse.Namespace, out_dir: Path, resolved: Dict[str, Any]) -> None:
    """Merged + quantised GGUF for LM Studio (best-effort: HF→GGUF conversion
    requires llama.cpp helpers; we try Unsloth's save_pretrained_merged first and
    print manual instructions if the conversion stack is absent)."""
    gguf_dir = out_dir / "gguf"
    gguf_dir.mkdir(parents=True, exist_ok=True)
    quant = args.export_gguf  # "q4_k_m" | "q8_0"
    try:
        methods = ["gguf"]
        merged_kwargs: Dict[str, Any] = {}
        try:
            from gguf.quantize.common import Q4_K_M, Q8_0  # type: ignore
            merged_kwargs["quant_method"] = Q4_K_M if quant == "q4_k_m" else Q8_0
        except Exception:
            pass
        if is_vision:
            model.save_pretrained_merged(str(gguf_dir), processor,
                                         methods=methods, **merged_kwargs)
        else:
            model.save_pretrained_merged(str(gguf_dir), tokenizer,
                                         methods=methods, **merged_kwargs)
        produced = sorted(gguf_dir.glob("*.gguf"))
        if produced:
            print(f"[save] GGUF → {produced[0]}")
            return
        raise RuntimeError("no .gguf file produced")
    except Exception as e:
        print(f"[warn] in-process GGUF export unavailable ({e}).\n"
              f"       Fallback: merged fp16 safetensors saved to {gguf_dir}/merged-fp16/\n"
              "       Convert on a llama.cpp host:\n"
              "         python convert_hf_to_gguf.py <merged-fp16> --outfile model.gguf\n"
              f"         llama-quantize model.gguf model.{quant}.gguf {quant.upper()}",
              file=sys.stderr)
        try:
            fp16_dir = gguf_dir / "merged-fp16"
            if is_vision:
                model.save_pretrained_merged(str(fp16_dir), processor,
                                             methods=["merged_16bit"])
            else:
                model.save_pretrained_merged(str(fp16_dir), tokenizer,
                                             methods=["merged_16bit"])
            print(f"[save] merged fp16 → {fp16_dir}")
        except Exception as e2:
            print(f"[error] merged-16bit fallback also failed: {e2}", file=sys.stderr)


# ──────────────────────────────────────────────────────────────────────────────
# Dry-run
# ──────────────────────────────────────────────────────────────────────────────

def dry_run(args: argparse.Namespace) -> int:
    cfg = STAGE_CONFIGS[args.stage]
    print_stage_config(cfg, args)
    ok = True
    train_rep = validate_jsonl(args.train_jsonl, args.stage)
    _print_dataset_report(train_rep, "train")
    ok = ok and not train_rep.errors
    if args.val_jsonl:
        val_rep = validate_jsonl(args.val_jsonl, args.stage)
        _print_dataset_report(val_rep, "val")
        ok = ok and not val_rep.errors
    if args.output_dir:
        print(f"[dry-run] output dir would be: {Path(args.output_dir)}")
    print(f"[dry-run] verdict: {'PASS — dataset structure, image data URLs and '
          'stage config all valid' if ok else 'FAIL — see errors above'}")
    return 0 if ok else 1


def _print_dataset_report(rep: DatasetReport, role: str) -> None:
    print(f"[dry-run:{role}] {rep.path}")
    print(f"  lines={rep.total_lines} valid={rep.valid_records} "
          f"assistant_json_ok={rep.assistant_json_ok} "
          f"assistant_json_bad={rep.assistant_json_bad} "
          f"images_checked={rep.images_checked} "
          f"stage_mismatches={rep.stage_mismatches} "
          f"splits={dict(rep.split_counts)}")
    for err in rep.errors[:40]:
        print(f"  ERROR {err}")
    if len(rep.errors) > 40:
        print(f"  … {len(rep.errors) - 40} more errors")


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = build_arg_parser()
    args = ap.parse_args(argv)
    _cfg = STAGE_CONFIGS[args.stage]
    assert_base_family(_cfg, args.base_model or _cfg.default_base_model)
    if not args.dry_run and not args.output_dir:
        ap.error("--output-dir is required unless --dry-run")
    if args.dry_run:
        return dry_run(args)
    if not args.skip_validation:
        datasets = [("train", args.train_jsonl)]
        if args.val_jsonl:
            datasets.append(("val", args.val_jsonl))
        invalid = False
        for role, path in datasets:
            rep = validate_jsonl(path, args.stage)
            _print_dataset_report(rep, role)
            invalid = invalid or bool(rep.errors)
        if invalid:
            print("Pre-train validation gate failed; fix the dataset or pass "
                  "--skip-validation.", file=sys.stderr)
            return 1
    return train(args)


if __name__ == "__main__":
    raise SystemExit(main())
