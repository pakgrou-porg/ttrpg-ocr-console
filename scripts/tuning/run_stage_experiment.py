#!/usr/bin/env python3
"""Karpathy-style Baseline -> Train -> Evaluate -> Auto-Improve Experiment Runner
for Evos' Infinite Kodex TTRPG OCR Specialist Models.

Preserves every baseline, fine-tuning run, prediction file, error analysis, and
metric delta in an immutable experiment ledger (`runs/experiments_ledger.jsonl`)
and human-readable leaderboard (`runs/LEADERBOARD.md`).

Supports:
  1. `--mode baseline` — Run zero-shot baseline inference + composite scoring on
     held-out `val` and/or `test` JSONL splits using either:
       a) Local Unsloth model (`--base-model unsloth/gemma-4-E4B-it`) on MSI RTX 5080
       b) OpenAI-compatible endpoint (`--endpoint-url http://10.116.2.56:11434/v1`)
  2. `--mode tune-and-eval` — Train a stage QLoRA adapter on `--train-jsonl`, then
     immediately run inference on `--val-jsonl` and `--test-jsonl` in the same GPU
     process, score against ground truth, mine failure buckets, and promote the
     adapter to `runs/promoted/<adapter_name>` iff `val` composite beats the prior
     best score.
  3. `--mode full` — Run `--mode baseline` on the untuned base model first, then
     `--mode tune-and-eval`, and emit a side-by-side before/after comparison report.
  4. `--auto-improve-rounds N` — Karpathy-style iterative loop: after each round,
     mines the top failure classes/layouts on `val`, builds a hard-example
     oversampled training set + tuned hyperparameter schedule for the next round,
     and keeps only rounds that improve the held-out `val` composite score.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import io
import json
import os
import shutil
import sys
import time
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evaluate_stage as ev  # noqa: E402
import train_stage_lora as tsl  # noqa: E402
import cv_bbox_proposals as cvp  # noqa: E402


# ──────────────────────────────────────────────────────────────────────────────
# Helpers: Image decoding, BBox [x1,y1,x2,y2] <-> {x,y,w,h} conversion & loading
# ──────────────────────────────────────────────────────────────────────────────

STAGE_TARGET_IMAGE_SIZES: Dict[str, Tuple[int, int]] = {
    "layout_analysis": (392, 504),
    "bbox_detection": (504, 672),
    "ocr_extraction": (504, 392),
    "tabular_extraction": (504, 504),
}


def decode_data_url_to_pil(url: str, target_size: Tuple[int, int] = (392, 504)):
    """Decode a data:image/...;base64,... URL or file path into a PIL.Image (RGB)
    normalized to a canonical 28px-aligned tensor shape `target_size` so Unsloth's
    TorchInductor block compiler compiles once with zero dynamic-shape churn.
    Uses aspect-preserving letterbox padding when cropping wide regions."""
    from PIL import Image, ImageOps
    if url.startswith("data:image/"):
        _, b64 = url.split(",", 1)
        raw = base64.b64decode(b64)
        img = Image.open(io.BytesIO(raw)).convert("RGB")
    else:
        img = Image.open(url).convert("RGB")
    if target_size and img.size != target_size:
        iw, ih = img.size
        tw, th = target_size
        if (iw / max(1, ih)) / (tw / max(1, th)) >= 1.30 or (tw / max(1, th)) / (iw / max(1, ih)) >= 1.30:
            img = ImageOps.pad(img, target_size, method=Image.Resampling.LANCZOS, color=(248, 245, 238))
        else:
            img = img.resize(target_size, Image.Resampling.LANCZOS)
    return img


def convert_target_xywh_to_xyxy(assistant_json_str: str) -> str:
    """Convert canonical `{x, y, w, h}` bboxes in a ground-truth assistant JSON string
    into `[x1, y1, x2, y2]` corner arrays for VLM training."""
    try:
        obj = json.loads(assistant_json_str)
        if not isinstance(obj, dict) or not isinstance(obj.get("regions"), list):
            return assistant_json_str
        out_regs = []
        for r in obj["regions"]:
            b = r.get("bbox") or {}
            if isinstance(b, dict):
                x1 = round(float(b.get("x", 0.0)), 1)
                y1 = round(float(b.get("y", 0.0)), 1)
                x2 = round(min(100.0, x1 + float(b.get("w", 0.0))), 1)
                y2 = round(min(100.0, y1 + float(b.get("h", 0.0))), 1)
                out_regs.append({**r, "bbox": [x1, y1, x2, y2]})
            else:
                out_regs.append(r)
        return json.dumps({"regions": out_regs}, separators=(",", ":"))
    except Exception:
        return assistant_json_str


def convert_pred_to_canonical_xywh(
    decoded_str: str,
    pil_img: Optional[Any] = None,
    snap_to_ink: bool = True,
) -> str:
    """Convert a model's predicted bbox JSON (whether `[x1, y1, x2, y2]`, `{x1, y1, x2, y2}`,
    or `{x, y, w, h}`, and whether in `0..100` or `0..1000` scale) back into canonical
    `{x, y, w, h}` 0..100 percentage coordinates, optionally snapping edges to foreground ink."""
    obj = ev.extract_json_object(decoded_str)
    if not isinstance(obj, dict) or not isinstance(obj.get("regions"), list):
        return decoded_str

    raw_regs = obj["regions"]
    # Detect if coordinates are in 0..1000 scale instead of 0..100
    max_val = 0.0
    for r in raw_regs:
        if not isinstance(r, dict):
            continue
        b = r.get("bbox")
        if isinstance(b, (list, tuple)):
            for v in b:
                if isinstance(v, (int, float)):
                    max_val = max(max_val, float(v))
        elif isinstance(b, dict):
            for v in b.values():
                if isinstance(v, (int, float)):
                    max_val = max(max_val, float(v))
    scale = 0.1 if max_val > 108.0 else 1.0

    norm_regs: List[Dict[str, Any]] = []
    for idx, r in enumerate(raw_regs, 1):
        if not isinstance(r, dict):
            continue
        b = r.get("bbox")
        x, y, w, h = 0.0, 0.0, 0.0, 0.0
        if isinstance(b, (list, tuple)) and len(b) == 4:
            try:
                v0, v1, v2, v3 = [float(v) * scale for v in b]
                # [x1, y1, x2, y2] if v2 > v0 and v3 > v1
                if v2 > v0 and v3 > v1:
                    x, y, w, h = v0, v1, v2 - v0, v3 - v1
                else:
                    x, y, w, h = v0, v1, v2, v3
            except Exception:
                continue
        elif isinstance(b, dict):
            try:
                if "x1" in b and "x2" in b:
                    x1 = float(b.get("x1", 0.0)) * scale
                    y1 = float(b.get("y1", 0.0)) * scale
                    x2 = float(b.get("x2", 0.0)) * scale
                    y2 = float(b.get("y2", 0.0)) * scale
                    x, y, w, h = x1, y1, max(0.5, x2 - x1), max(0.5, y2 - y1)
                else:
                    x = float(b.get("x", 0.0)) * scale
                    y = float(b.get("y", 0.0)) * scale
                    w = float(b.get("w", 0.0)) * scale
                    h = float(b.get("h", 0.0)) * scale
            except Exception:
                continue
        else:
            continue

        x = round(max(0.0, min(99.0, x)), 1)
        y = round(max(0.0, min(99.0, y)), 1)
        w = round(max(0.5, min(100.0 - x, w)), 1)
        h = round(max(0.5, min(100.0 - y, h)), 1)
        rtype = str(r.get("type") or r.get("region_type") or "paragraph").lower().strip()
        norm_regs.append({
            "sequence": int(r.get("sequence") or idx),
            "type": rtype,
            "label": str(r.get("label") or rtype)[:60],
            "bbox": {"x": x, "y": y, "w": w, "h": h},
            "confidence": int(r.get("confidence") or 95),
        })

    if snap_to_ink and pil_img is not None and norm_regs:
        norm_regs = cvp.snap_regions_to_ink(pil_img, norm_regs, max_snap_pct=2.0)

    return json.dumps({"regions": norm_regs}, separators=(",", ":"))


def load_eval_records(jsonl_path: str, max_samples: Optional[int] = None) -> List[Dict[str, Any]]:
    """Load evaluation records. When max_samples is set, stride-samples evenly
    across the entire JSONL so all 10 documents (books, monster manuals, and
    Dungeon magazines) are proportionally represented."""
    all_records: List[Dict[str, Any]] = []
    with open(jsonl_path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            all_records.append(json.loads(line))
    if not max_samples or max_samples >= len(all_records):
        return all_records
    step = len(all_records) / float(max_samples)
    return [all_records[int(i * step)] for i in range(max_samples)]


def extract_prompt_and_images(rec: Dict[str, Any]) -> Tuple[str, str, List[str]]:
    """Return (system_text, user_text, image_data_urls) from a ChatML record."""
    sys_text = ""
    user_text_parts: List[str] = []
    images: List[str] = []
    for m in rec.get("messages", []):
        role = m.get("role")
        content = m.get("content")
        if role == "system":
            if isinstance(content, str):
                sys_text = content
            elif isinstance(content, list):
                sys_text = "\n".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
        elif role == "user":
            if isinstance(content, str):
                user_text_parts.append(content)
            elif isinstance(content, list):
                for p in content:
                    if not isinstance(p, dict):
                        continue
                    if p.get("type") == "text" and p.get("text"):
                        user_text_parts.append(str(p["text"]))
                    elif p.get("type") == "image" and p.get("image"):
                        images.append(str(p["image"]))
                    elif p.get("type") == "image_url":
                        u = p.get("image_url")
                        if isinstance(u, dict) and u.get("url"):
                            images.append(str(u["url"]))
                        elif isinstance(u, str):
                            images.append(u)
    return sys_text, "\n\n".join(user_text_parts), images


# ──────────────────────────────────────────────────────────────────────────────
# Inference Engines: (A) Local Unsloth Model/Adapter, (B) OpenAI Endpoint
# ──────────────────────────────────────────────────────────────────────────────

def run_unsloth_inference_on_records(
    model: Any,
    processor_or_tokenizer: Any,
    is_vision: bool,
    records: List[Dict[str, Any]],
    max_new_tokens: int = 512,
    stream_cache_path: Optional[Path] = None,
    stage: str = "layout_analysis",
    bbox_format: str = "xyxy",
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Run deterministic greedy/low-temp generation on `records` using a loaded Unsloth model.
    Supports incremental checkpointing via `stream_cache_path` so interrupted runs resume cleanly."""
    import torch
    from unsloth import FastLanguageModel, FastVisionModel

    if is_vision:
        FastVisionModel.for_inference(model)
    else:
        FastLanguageModel.for_inference(model)

    target_size = STAGE_TARGET_IMAGE_SIZES.get(stage, (392, 504))
    preds: List[Dict[str, Any]] = []
    latencies_ms: List[float] = []
    if stream_cache_path and stream_cache_path.is_file():
        with open(stream_cache_path, "r", encoding="utf-8") as fh:
            for line in fh:
                if line.strip():
                    cached = json.loads(line)
                    preds.append(cached)
                    latencies_ms.append(float(cached.get("metadata", {}).get("latency_ms", 5000.0)))
        if preds:
            print(f"  [infer] Resuming from {len(preds)}/{len(records)} cached predictions in {stream_cache_path}", flush=True)

    device = next(model.parameters()).device

    for idx in range(len(preds) + 1, len(records) + 1):
        rec = records[idx - 1]
        t0 = time.perf_counter()
        sys_text, user_text, image_urls = extract_prompt_and_images(rec)
        if stage == "bbox_detection" and bbox_format == "xyxy":
            user_text = user_text + "\nUse [x1, y1, x2, y2] (0-100%) for each region bbox."
        pil_images: List[Any] = []
        try:
            if is_vision:
                pil_images = [decode_data_url_to_pil(u, target_size=target_size) for u in image_urls]
                user_content: List[Dict[str, Any]] = [{"type": "image"} for _ in pil_images]
                user_content.append({"type": "text", "text": user_text})
                messages = []
                if sys_text:
                    messages.append({"role": "system", "content": [{"type": "text", "text": sys_text}]})
                messages.append({"role": "user", "content": user_content})

                try:
                    prompt_text = processor_or_tokenizer.apply_chat_template(
                        messages,
                        tokenize=False,
                        add_generation_prompt=True,
                        enable_thinking=False,
                    )
                except TypeError:
                    prompt_text = processor_or_tokenizer.apply_chat_template(
                        messages,
                        tokenize=False,
                        add_generation_prompt=True,
                    )
                inputs = processor_or_tokenizer(
                    images=pil_images if len(pil_images) > 1 else (pil_images[0] if pil_images else None),
                    text=prompt_text,
                    add_special_tokens=False,
                    return_tensors="pt",
                ).to(device)
            else:
                messages = []
                if sys_text:
                    messages.append({"role": "system", "content": sys_text})
                messages.append({"role": "user", "content": user_text})
                try:
                    prompt_text = processor_or_tokenizer.apply_chat_template(
                        messages,
                        tokenize=False,
                        add_generation_prompt=True,
                        enable_thinking=False,
                    )
                except TypeError:
                    prompt_text = processor_or_tokenizer.apply_chat_template(
                        messages,
                        tokenize=False,
                        add_generation_prompt=True,
                    )
                tok = getattr(processor_or_tokenizer, "tokenizer", processor_or_tokenizer)
                inputs = tok(
                    prompt_text,
                    add_special_tokens=False,
                    return_tensors="pt",
                ).to(device)

            with torch.inference_mode():
                gen_kwargs: Dict[str, Any] = dict(
                    max_new_tokens=max_new_tokens,
                    do_sample=False,
                    use_cache=True,
                )
                if max_new_tokens >= 400:
                    gen_kwargs["repetition_penalty"] = 1.05
                gen_out = model.generate(**inputs, **gen_kwargs)
            in_len = inputs["input_ids"].shape[1]
            new_tokens = gen_out[0][in_len:]
            decoded = processor_or_tokenizer.decode(new_tokens, skip_special_tokens=True).strip()
            if stage == "bbox_detection":
                decoded = convert_pred_to_canonical_xywh(
                    decoded,
                    pil_img=pil_images[0] if pil_images else None,
                    snap_to_ink=True,
                )
        except Exception as exc:
            decoded = json.dumps({"error": str(exc)})

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        latencies_ms.append(elapsed_ms)
        md = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
        pred_entry = {
            "messages": [
                {"role": "assistant", "content": decoded},
            ],
            "metadata": {**md, "latency_ms": round(elapsed_ms, 1)},
        }
        preds.append(pred_entry)
        if stream_cache_path:
            stream_cache_path.parent.mkdir(parents=True, exist_ok=True)
            with open(stream_cache_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(pred_entry) + "\n")
        if idx % 5 == 0 or idx == len(records):
            avg_ms = sum(latencies_ms) / len(latencies_ms)
            print(f"  [infer] {idx}/{len(records)} complete (avg {avg_ms:.0f} ms/sample)", flush=True)

    vram_peak_mb = round(torch.cuda.max_memory_allocated() / (1024 * 1024), 1) if torch.cuda.is_available() else 0.0
    stats = {
        "samples": len(records),
        "avg_latency_ms": round(sum(latencies_ms) / max(1, len(latencies_ms)), 1),
        "total_wall_s": round(sum(latencies_ms) / 1000.0, 2),
        "vram_peak_mb": vram_peak_mb,
    }
    return preds, stats


def run_endpoint_inference_on_records(
    endpoint_url: str,
    model_id: str,
    records: List[Dict[str, Any]],
    max_new_tokens: int = 512,
    api_key: Optional[str] = None,
    stream_cache_path: Optional[Path] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Run baseline inference against an OpenAI-compatible HTTP endpoint (e.g. Asus .56 or Susa .103)."""
    url = endpoint_url.rstrip("/") + "/chat/completions"
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    preds: List[Dict[str, Any]] = []
    latencies_ms: List[float] = []
    if stream_cache_path and stream_cache_path.is_file():
        with open(stream_cache_path, "r", encoding="utf-8") as fh:
            for line in fh:
                if line.strip():
                    cached = json.loads(line)
                    preds.append(cached)
                    latencies_ms.append(float(cached.get("metadata", {}).get("latency_ms", 5000.0)))
        if preds:
            print(f"  [endpoint-infer] Resuming from {len(preds)}/{len(records)} cached predictions in {stream_cache_path}", flush=True)

    for idx in range(len(preds) + 1, len(records) + 1):
        rec = records[idx - 1]
        t0 = time.perf_counter()
        sys_text, user_text, image_urls = extract_prompt_and_images(rec)
        messages: List[Dict[str, Any]] = []
        if sys_text:
            messages.append({"role": "system", "content": sys_text})
        if image_urls:
            u_parts: List[Dict[str, Any]] = [
                {"type": "image_url", "image_url": {"url": u}} for u in image_urls
            ]
            u_parts.append({"type": "text", "text": user_text})
            messages.append({"role": "user", "content": u_parts})
        else:
            messages.append({"role": "user", "content": user_text})

        payload = json.dumps({
            "model": model_id,
            "messages": messages,
            "temperature": 0.0,
            "max_tokens": max_new_tokens,
        }).encode("utf-8")

        try:
            req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=120) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                decoded = body["choices"][0]["message"]["content"] or ""
        except Exception as exc:
            decoded = json.dumps({"error": str(exc)})

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        latencies_ms.append(elapsed_ms)
        md = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
        pred_entry = {
            "messages": [
                {"role": "assistant", "content": decoded},
            ],
            "metadata": {**md, "latency_ms": round(elapsed_ms, 1)},
        }
        preds.append(pred_entry)
        if stream_cache_path:
            stream_cache_path.parent.mkdir(parents=True, exist_ok=True)
            with open(stream_cache_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(pred_entry) + "\n")
        if idx % 2 == 0 or idx == len(records):
            avg_ms = sum(latencies_ms) / len(latencies_ms)
            print(f"  [endpoint-infer] {idx}/{len(records)} complete (avg {avg_ms:.0f} ms/sample)", flush=True)

    stats = {
        "samples": len(records),
        "avg_latency_ms": round(sum(latencies_ms) / max(1, len(latencies_ms)), 1),
        "total_wall_s": round(sum(latencies_ms) / 1000.0, 2),
        "vram_peak_mb": 0.0,
    }
    return preds, stats


# ──────────────────────────────────────────────────────────────────────────────
# Scoring, Error Mining & Karpathy-Style Hard-Example Oversampling
# ──────────────────────────────────────────────────────────────────────────────

def write_preds_Without_images(preds: List[Dict[str, Any]], out_path: Path) -> None:
    """Write prediction records to disk, stripping base64 image payloads from user
    messages so prediction artifacts stay compact (~100 KB instead of ~45 MB) while
    preserving full system/user text, assistant prediction, and metadata."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        for p in preds:
            compact_msgs = []
            for m in p.get("messages", []):
                c = m.get("content")
                if isinstance(c, list):
                    compact_parts = []
                    for part in c:
                        if isinstance(part, dict) and part.get("type") in ("image", "image_url"):
                            compact_parts.append({"type": "image_ref", "omitted_base64": True})
                        else:
                            compact_parts.append(part)
                    compact_msgs.append({"role": m.get("role"), "content": compact_parts})
                else:
                    compact_msgs.append(m)
            fh.write(json.dumps({"messages": compact_msgs, "metadata": p.get("metadata", {})}) + "\n")


def score_and_mine_failures(
    stage: str,
    gt_records: List[Dict[str, Any]],
    pred_records: List[Dict[str, Any]],
    split_name: str,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Run evaluate_stage.STAGE_SCORERS + aggregate_stage and mine structured failure buckets
    for the Karpathy-style self-improvement loop."""
    scorer = ev.STAGE_SCORERS[stage]
    per_record_components: List[Dict[str, Any]] = []
    pairs = []
    for idx, (gt, pr) in enumerate(zip(gt_records, pred_records)):
        md = gt.get("metadata") if isinstance(gt.get("metadata"), dict) else {}
        key = (md.get("documentId"), md.get("pageId"), md.get("pageNumber"), md.get("regionSequence"), idx)
        pairs.append((key, gt, pr))
        gt_obj = ev.extract_json_object(ev.assistant_content(gt)) or {}
        pr_obj = ev.extract_json_object(ev.assistant_content(pr)) or {}
        if stage == "bbox_detection":
            per_record_components.append(scorer(pr_obj, gt_obj, match="hungarian"))
        else:
            per_record_components.append(scorer(pr_obj, gt_obj))

    report = ev.aggregate_stage(stage, per_record_components)

    # Mine specific error patterns
    confusion: Counter = Counter()
    flag_fn: Counter = Counter()
    flag_fp: Counter = Counter()
    failed_pages: List[Dict[str, Any]] = []

    for key, gt_rec, pr_rec in pairs:
        gt_obj = ev.extract_json_object(ev.assistant_content(gt_rec)) or {}
        pr_obj = ev.extract_json_object(ev.assistant_content(pr_rec))
        md = gt_rec.get("metadata") if isinstance(gt_rec.get("metadata"), dict) else {}
        if pr_obj is None:
            failed_pages.append({
                "pageId": md.get("pageId"),
                "documentId": md.get("documentId"),
                "pageNumber": md.get("pageNumber"),
                "reason": "unparseable_json",
                "raw_excerpt": str(ev.assistant_content(pr_rec))[:200],
            })
            continue

        if stage == "layout_analysis":
            gt_lt = str(gt_obj.get("layout_type", "")).lower().strip()
            pr_lt = str(pr_obj.get("layout_type", "")).lower().strip()
            if gt_lt != pr_lt:
                confusion[f"{gt_lt} -> {pr_lt}"] += 1
            gt_col = gt_obj.get("columns")
            pr_col = pr_obj.get("columns")
            for fl in ev.LAYOUT_FLAGS:
                g_b = bool(gt_obj.get(fl))
                p_b = bool(pr_obj.get(fl))
                if g_b and not p_b:
                    flag_fn[fl] += 1
                elif not g_b and p_b:
                    flag_fp[fl] += 1
            if gt_lt != pr_lt or gt_col != pr_col:
                failed_pages.append({
                    "documentId": md.get("documentId"),
                    "pageId": md.get("pageId"),
                    "pageNumber": md.get("pageNumber"),
                    "gt_layout": gt_lt,
                    "pred_layout": pr_lt,
                    "gt_columns": gt_col,
                    "pred_columns": pr_col,
                })
        elif stage == "bbox_detection":
            gt_regs = gt_obj.get("regions") if isinstance(gt_obj.get("regions"), list) else []
            pr_regs = pr_obj.get("regions") if isinstance(pr_obj.get("regions"), list) else []
            gt_counts = Counter(str(r.get("type", "")).lower().strip() for r in gt_regs if isinstance(r, dict))
            pr_counts = Counter(str(r.get("type", "")).lower().strip() for r in pr_regs if isinstance(r, dict))
            for rt, cnt in gt_counts.items():
                diff = cnt - pr_counts.get(rt, 0)
                if diff > 0:
                    flag_fn[rt] += diff
            for rt, cnt in pr_counts.items():
                diff = cnt - gt_counts.get(rt, 0)
                if diff > 0:
                    flag_fp[rt] += diff
            rec_comp = per_record_components[len(failed_pages)] if len(failed_pages) < len(per_record_components) else {}
            if abs(len(gt_regs) - len(pr_regs)) >= 2:
                failed_pages.append({
                    "documentId": md.get("documentId"),
                    "pageId": md.get("pageId"),
                    "pageNumber": md.get("pageNumber"),
                    "gt_region_count": len(gt_regs),
                    "pred_region_count": len(pr_regs),
                    "gt_types": dict(gt_counts),
                    "pred_types": dict(pr_counts),
                })
        elif stage == "tabular_extraction":
            gt_tt = str(gt_obj.get("table_type", "")).lower().strip()
            pr_tt = str(pr_obj.get("table_type", "")).lower().strip()
            if gt_tt != pr_tt:
                confusion[f"{gt_tt} -> {pr_tt}"] += 1
            gt_rows = gt_obj.get("rows") if isinstance(gt_obj.get("rows"), list) else []
            pr_rows = pr_obj.get("rows") if isinstance(pr_obj.get("rows"), list) else []
            if len(gt_rows) != len(pr_rows):
                flag_fn[f"row_mismatch_{gt_tt}"] += 1
                failed_pages.append({
                    "documentId": md.get("documentId"),
                    "pageId": md.get("pageId"),
                    "pageNumber": md.get("pageNumber"),
                    "regionSequence": md.get("regionSequence"),
                    "gt_table_type": gt_tt,
                    "pred_table_type": pr_tt,
                    "gt_rows": len(gt_rows),
                    "pred_rows": len(pr_rows),
                })

    error_analysis = {
        "stage": stage,
        "split": split_name,
        "top_confusions": confusion.most_common(15),
        "flag_false_negatives": dict(flag_fn),
        "flag_false_positives": dict(flag_fp),
        "sample_failures": failed_pages[:25],
        "recommended_adjustments": _propose_karpathy_adjustments(stage, report, confusion, flag_fn, flag_fp),
    }
    return report, error_analysis


def _propose_karpathy_adjustments(
    stage: str,
    report: Dict[str, Any],
    confusion: Counter,
    flag_fn: Counter,
    flag_fp: Counter,
) -> Dict[str, Any]:
    """Generate concrete next-iteration hypotheses and oversampling rules from validation errors."""
    oversample_layout_types: List[str] = []
    oversample_flags: List[str] = []

    for pair, _cnt in confusion.most_common(5):
        gt_lt = pair.split(" -> ")[0].strip()
        if gt_lt and gt_lt not in oversample_layout_types:
            oversample_layout_types.append(gt_lt)

    for fl, cnt in flag_fn.most_common(3):
        if cnt > 0:
            oversample_flags.append(fl)

    return {
        "oversample_layout_types": oversample_layout_types,
        "oversample_missing_flags": oversample_flags,
        "oversample_factor": 2,
        "notes": (
            f"Oversample training pages with layout_type in {oversample_layout_types} "
            f"or positive flags in {oversample_flags} by 2x in the next QLoRA round."
        ),
    }


def build_oversampled_train_jsonl(
    base_train_jsonl: str,
    adjustments: Dict[str, Any],
    out_jsonl_path: Path,
) -> int:
    """Create an augmented training JSONL that oversamples underperforming classes/flags
    identified by the previous validation error analysis."""
    target_layouts = set(adjustments.get("oversample_layout_types") or [])
    target_flags = set(adjustments.get("oversample_missing_flags") or [])
    out_lines: List[str] = []
    duplicated = 0

    with open(base_train_jsonl, "r", encoding="utf-8") as fh:
        for line in fh:
            s = line.strip()
            if not s:
                continue
            out_lines.append(s)
            try:
                rec = json.loads(s)
                obj = ev.extract_json_object(ev.assistant_content(rec)) or {}
                lt = str(obj.get("layout_type", "")).lower().strip()
                has_target_flag = any(bool(obj.get(fl)) for fl in target_flags)
                if lt in target_layouts or has_target_flag:
                    out_lines.append(s)
                    duplicated += 1
            except Exception:
                pass

    out_jsonl_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_jsonl_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(out_lines) + "\n")
    print(f"[auto-improve] Created oversampled train JSONL ({len(out_lines)} records, +{duplicated} hard-example duplicates) -> {out_jsonl_path}")
    return len(out_lines)


# ──────────────────────────────────────────────────────────────────────────────
# Ledger & Leaderboard Persistence
# ──────────────────────────────────────────────────────────────────────────────

def append_to_ledger_and_leaderboard(runs_root: Path, entry: Dict[str, Any]) -> None:
    runs_root.mkdir(parents=True, exist_ok=True)
    ledger_path = runs_root / "experiments_ledger.jsonl"
    with open(ledger_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\n")

    # Rebuild LEADERBOARD.md from all ledger entries
    entries: List[Dict[str, Any]] = []
    with open(ledger_path, "r", encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                try:
                    entries.append(json.loads(line))
                except Exception:
                    pass

    md_lines = [
        "# Evos' Infinite Kodex — Stage Model Tuning & Evaluation Leaderboard",
        "",
        f"*Last updated: {dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')}*",
        "",
        "| Timestamp (UTC) | Experiment ID | Stage | Role / Phase | Base Model / Endpoint | Split | Samples | Composite Score | Key Sub-Metrics | Avg Latency | Peak VRAM | Promoted |",
        "|---|---|---|---|---|---|---:|---:|---|---:|---:|---|",
    ]
    for e in entries:
        sub = e.get("sub_metrics", {})
        sub_str = ", ".join(f"`{k}={v:.3f}`" if isinstance(v, float) else f"`{k}={v}`" for k, v in list(sub.items())[:4])
        comp = e.get("composite_score", 0.0)
        md_lines.append(
            f"| {e.get('timestamp_utc', '')} | `{e.get('experiment_id', '')}` | `{e.get('stage', '')}` | "
            f"**{e.get('phase', '')}** | `{e.get('model_label', '')}` | `{e.get('split', '')}` | "
            f"{e.get('samples', 0)} | **{comp:.4f}** | {sub_str} | "
            f"{e.get('avg_latency_ms', 0):.0f} ms | {e.get('vram_peak_mb', 0):.0f} MB | "
            f"{'✅ YES' if e.get('promoted') else '—'} |"
        )

    (runs_root / "LEADERBOARD.md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")


def best_prior_val_score(runs_root: Path, stage: str) -> float:
    ledger_path = runs_root / "experiments_ledger.jsonl"
    if not ledger_path.is_file():
        return -1.0
    best = -1.0
    with open(ledger_path, "r", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            try:
                e = json.loads(line)
                if e.get("stage") == stage and e.get("split") == "val":
                    best = max(best, float(e.get("composite_score", -1.0)))
            except Exception:
                pass
    return best


# ──────────────────────────────────────────────────────────────────────────────
# Main Experiment Orchestration
# ──────────────────────────────────────────────────────────────────────────────

def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Run baseline, QLoRA tuning, and Karpathy-style self-improving loops.")
    ap.add_argument("--stage", required=True, choices=list(tsl.STAGE_CONFIGS.keys()))
    ap.add_argument("--mode", default="full", choices=("baseline", "tune-and-eval", "full"))
    ap.add_argument("--base-model", default=None)
    ap.add_argument("--endpoint-url", default=None, help="If set for --mode baseline, evaluate an HTTP endpoint instead of local GPU")
    ap.add_argument("--train-jsonl", required=True)
    ap.add_argument("--val-jsonl", required=True)
    ap.add_argument("--test-jsonl", default=None)
    ap.add_argument("--runs-root", default="runs")
    ap.add_argument("--experiment-id", default=None)
    ap.add_argument("--epochs", type=float, default=1.0)
    ap.add_argument("--max-steps", type=int, default=-1, help="Optional cap on training steps (-1 = use --epochs)")
    ap.add_argument("--lr", type=float, default=2e-4)
    ap.add_argument("--lora-rank", type=int, default=16)
    ap.add_argument("--lora-alpha", type=int, default=32)
    ap.add_argument("--batch-size", type=int, default=2)
    ap.add_argument("--grad-accum", type=int, default=4)
    ap.add_argument("--max-eval-samples", type=int, default=None, help="Cap val/test samples for fast iteration")
    ap.add_argument("--max-new-tokens", type=int, default=384)
    ap.add_argument("--bbox-format", default="xyxy", choices=("xyxy", "xywh"), help="Coordinate representation during bbox_detection training/inference")
    ap.add_argument("--auto-improve-rounds", type=int, default=1, help="Number of Karpathy-style tune->eval->error-mine rounds")
    ap.add_argument("--seed", type=int, default=3407)
    args = ap.parse_args(argv)

    if args.base_model is None:
        args.base_model = tsl.STAGE_CONFIGS[args.stage].default_base_model
    tsl.assert_base_family(tsl.STAGE_CONFIGS[args.stage], args.base_model)

    runs_root = Path(args.runs_root)
    ts_slug = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    exp_id = args.experiment_id or f"{args.stage}_{Path(args.base_model).name}_{ts_slug}"
    exp_dir = runs_root / args.stage / exp_id
    exp_dir.mkdir(parents=True, exist_ok=True)

    cfg = tsl.STAGE_CONFIGS[args.stage]
    is_vision = cfg.architecture == "FastVisionModel"

    val_records = load_eval_records(args.val_jsonl, args.max_eval_samples)
    test_records = load_eval_records(args.test_jsonl, args.max_eval_samples) if args.test_jsonl else []

    # ── Endpoint-only Baseline Path ──────────────────────────────────────────
    if args.mode == "baseline" and args.endpoint_url:
        print(f"[baseline:endpoint] Evaluating {args.base_model} @ {args.endpoint_url} on val ({len(val_records)} samples) …")
        val_preds, val_stats = run_endpoint_inference_on_records(
            args.endpoint_url, args.base_model, val_records, max_new_tokens=args.max_new_tokens,
            stream_cache_path=exp_dir / "baseline_preds_val.jsonl",
        )
        val_report, val_errors = score_and_mine_failures(args.stage, val_records, val_preds, "val")
        (exp_dir / "baseline_report_val.json").write_text(json.dumps(val_report, indent=2), encoding="utf-8")
        (exp_dir / "baseline_error_analysis_val.json").write_text(json.dumps(val_errors, indent=2), encoding="utf-8")

        append_to_ledger_and_leaderboard(runs_root, {
            "timestamp_utc": ts_slug,
            "experiment_id": exp_id,
            "stage": args.stage,
            "phase": "baseline_endpoint",
            "model_label": f"{args.base_model} @ {args.endpoint_url}",
            "split": "val",
            "samples": len(val_records),
            "composite_score": val_report["composite"],
            "sub_metrics": val_report.get("components", {}),
            "avg_latency_ms": val_stats["avg_latency_ms"],
            "vram_peak_mb": 0.0,
            "promoted": False,
        })
        print(f"[baseline:endpoint] VAL Composite = {val_report['composite']:.4f} | Components = {val_report.get('components')}")
        return 0

    # ── Local GPU (Unsloth) Path ─────────────────────────────────────────────
    import torch
    from unsloth import FastLanguageModel, FastVisionModel
    from trl import SFTConfig, SFTTrainer
    from datasets import Dataset

    loader = FastVisionModel if is_vision else FastLanguageModel
    print(f"[load] Loading {args.base_model} in 4-bit on {torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU'} …")
    model, processor = loader.from_pretrained(
        args.base_model,
        load_in_4bit=True,
        max_seq_length=cfg.max_seq_length,
        full_finetuning=False,
    )

    baseline_val_score: Optional[float] = None

    # ── Phase 1: Untuned Zero-Shot Baseline on Local GPU ─────────────────────
    if args.mode in ("baseline", "full"):
        print(f"\n=== PHASE 1: ZERO-SHOT BASELINE ({args.base_model}) on val ({len(val_records)} samples) ===")
        val_preds, val_stats = run_unsloth_inference_on_records(
            model, processor, is_vision, val_records, max_new_tokens=args.max_new_tokens,
            stream_cache_path=exp_dir / "baseline_preds_val.jsonl",
            stage=args.stage,
            bbox_format=args.bbox_format,
        )
        val_report, val_errors = score_and_mine_failures(args.stage, val_records, val_preds, "val")
        (exp_dir / "baseline_report_val.json").write_text(json.dumps(val_report, indent=2), encoding="utf-8")
        (exp_dir / "baseline_error_analysis_val.json").write_text(json.dumps(val_errors, indent=2), encoding="utf-8")
        baseline_val_score = float(val_report["composite"])

        append_to_ledger_and_leaderboard(runs_root, {
            "timestamp_utc": ts_slug,
            "experiment_id": exp_id,
            "stage": args.stage,
            "phase": "baseline_zero_shot",
            "model_label": args.base_model,
            "split": "val",
            "samples": len(val_records),
            "composite_score": baseline_val_score,
            "sub_metrics": val_report.get("components", {}),
            "avg_latency_ms": val_stats["avg_latency_ms"],
            "vram_peak_mb": val_stats["vram_peak_mb"],
            "promoted": False,
        })
        print(f"[baseline] VAL Composite = {baseline_val_score:.4f} | Components = {val_report.get('components')}")

        if test_records:
            print(f"[baseline] Evaluating untuned {args.base_model} on test ({len(test_records)} samples) …")
            test_preds, test_stats = run_unsloth_inference_on_records(
                model, processor, is_vision, test_records, max_new_tokens=args.max_new_tokens
            )
            write_preds_Without_images(test_preds, exp_dir / "baseline_preds_test.jsonl")
            test_report, test_errors = score_and_mine_failures(args.stage, test_records, test_preds, "test")
            (exp_dir / "baseline_report_test.json").write_text(json.dumps(test_report, indent=2), encoding="utf-8")
            (exp_dir / "baseline_error_analysis_test.json").write_text(json.dumps(test_errors, indent=2), encoding="utf-8")
            append_to_ledger_and_leaderboard(runs_root, {
                "timestamp_utc": ts_slug,
                "experiment_id": exp_id,
                "stage": args.stage,
                "phase": "baseline_zero_shot",
                "model_label": args.base_model,
                "split": "test",
                "samples": len(test_records),
                "composite_score": float(test_report["composite"]),
                "sub_metrics": test_report.get("components", {}),
                "avg_latency_ms": test_stats["avg_latency_ms"],
                "vram_peak_mb": test_stats["vram_peak_mb"],
                "promoted": False,
            })
            print(f"[baseline] TEST Composite = {test_report['composite']:.4f} | Components = {test_report.get('components')}")

        if args.mode == "baseline":
            return 0

    # ── Phase 2: QLoRA Tuning + Karpathy Auto-Improvement Loop ───────────────
    peft_kwargs = dict(
        r=args.lora_rank,
        lora_alpha=args.lora_alpha,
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
            **peft_kwargs,
        )
    else:
        FastLanguageModel.for_training(model)
        model = FastLanguageModel.get_peft_model(model, **peft_kwargs)

    active_train_jsonl = args.train_jsonl
    reigning_best_val = max(best_prior_val_score(runs_root, args.stage), baseline_val_score or -1.0)

    for round_idx in range(1, args.auto_improve_rounds + 1):
        round_tag = f"round_{round_idx}"
        round_dir = exp_dir / round_tag
        round_dir.mkdir(parents=True, exist_ok=True)
        round_lr = args.lr if round_idx == 1 else args.lr * (0.6 ** (round_idx - 1))

        print(f"\n=== PHASE 2 ({round_tag}/{args.auto_improve_rounds}): QLoRA TUNING ({args.base_model}, r={args.lora_rank}, lr={round_lr:g}) ===")
        if is_vision:
            FastVisionModel.for_training(model)
        else:
            FastLanguageModel.for_training(model)

        raw_train_records = tsl.load_train_records(active_train_jsonl, args.stage)
        if args.max_steps and args.max_steps > 0:
            import random
            rng = random.Random(args.seed + round_idx)
            needed = min(len(raw_train_records), args.max_steps * args.batch_size * args.grad_accum)
            raw_train_records = rng.sample(raw_train_records, needed)

        if is_vision:
            target_size = STAGE_TARGET_IMAGE_SIZES.get(args.stage, (392, 504))
            norm_train: List[Dict[str, Any]] = []
            for r in raw_train_records:
                new_msgs = []
                for m in r["messages"]:
                    role = m.get("role", "user")
                    c = m.get("content", "")
                    if isinstance(c, str):
                        if role == "assistant" and args.stage == "bbox_detection" and args.bbox_format == "xyxy":
                            c = convert_target_xywh_to_xyxy(c)
                        new_msgs.append({"role": role, "content": [{"type": "text", "text": c}]})
                    elif isinstance(c, list):
                        new_parts = []
                        for p in c:
                            if isinstance(p, dict) and p.get("type") == "image" and isinstance(p.get("image"), str):
                                new_parts.append({"type": "image", "image": decode_data_url_to_pil(p["image"], target_size=target_size)})
                            elif isinstance(p, dict) and p.get("type") == "image_url":
                                iu = p.get("image_url")
                                u_str = iu.get("url") if isinstance(iu, dict) else str(iu or "")
                                new_parts.append({"type": "image", "image": decode_data_url_to_pil(u_str, target_size=target_size)})
                            elif isinstance(p, dict) and p.get("type") == "text" and role == "user" and args.stage == "bbox_detection" and args.bbox_format == "xyxy":
                                new_parts.append({**p, "text": str(p.get("text", "")) + "\nUse [x1, y1, x2, y2] (0-100%) for each region bbox."})
                            else:
                                new_parts.append(p)
                        new_msgs.append({"role": role, "content": new_parts})
                norm_train.append({"messages": new_msgs})
            train_dataset_obj: Any = norm_train
        else:
            formatted = []
            for r in raw_train_records:
                try:
                    txt = processor.apply_chat_template(
                        r["messages"], tokenize=False, add_generation_prompt=False, enable_thinking=False
                    )
                except TypeError:
                    txt = processor.apply_chat_template(
                        r["messages"], tokenize=False, add_generation_prompt=False
                    )
                formatted.append({"text": txt})
            train_dataset_obj = Dataset.from_list(formatted)

        sft_cfg_kwargs: Dict[str, Any] = dict(
            per_device_train_batch_size=args.batch_size,
            gradient_accumulation_steps=args.grad_accum,
            learning_rate=round_lr,
            warmup_steps=10,
            weight_decay=0.01,
            optim="adamw_8bit",
            logging_steps=5,
            save_strategy="no",
            seed=args.seed + round_idx,
            max_length=cfg.max_seq_length,
            output_dir=str(round_dir / "checkpoints"),
            report_to="none",
        )
        if args.max_steps and args.max_steps > 0:
            sft_cfg_kwargs["max_steps"] = args.max_steps
        else:
            sft_cfg_kwargs["num_train_epochs"] = args.epochs

        if is_vision:
            from unsloth.trainer import UnslothVisionDataCollator
            sft_cfg_kwargs["remove_unused_columns"] = False
            sft_cfg_kwargs["dataset_text_field"] = ""
            sft_cfg_kwargs["dataset_kwargs"] = {"skip_prepare_dataset": True}
            trainer = SFTTrainer(
                model=model,
                processing_class=processor,
                data_collator=UnslothVisionDataCollator(model, processor, resize="max"),
                train_dataset=train_dataset_obj,
                args=SFTConfig(**sft_cfg_kwargs),
            )
        else:
            sft_cfg_kwargs["dataset_text_field"] = "text"
            tok = getattr(processor, "tokenizer", processor)
            trainer = SFTTrainer(
                model=model,
                processing_class=tok,
                train_dataset=train_dataset_obj,
                args=SFTConfig(**sft_cfg_kwargs),
            )

        t_train0 = time.perf_counter()
        train_stats = trainer.train()
        train_wall_s = round(time.perf_counter() - t_train0, 2)
        train_loss = getattr(train_stats, "training_loss", None)
        print(f"[{round_tag}] Training finished in {train_wall_s}s (loss={train_loss})")

        # Save round adapter + immutable training_manifest.json
        adapter_dir = round_dir / "adapter"
        model.save_pretrained(str(adapter_dir), safe_serialization=True)
        processor.save_pretrained(str(adapter_dir))
        sf_path = adapter_dir / "adapter_model.safetensors"
        sf_sha256 = hashlib.sha256(sf_path.read_bytes()).hexdigest() if sf_path.is_file() else None
        sf_bytes = sf_path.stat().st_size if sf_path.is_file() else 0
        acfg_path = adapter_dir / "adapter_config.json"
        acfg_obj = json.loads(acfg_path.read_text(encoding="utf-8")) if acfg_path.is_file() else {}
        manifest_obj = {
            "timestamp_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ"),
            "experiment_id": f"{exp_id}_{round_tag}",
            "stage": args.stage,
            "adapter_name": cfg.adapter_name,
            "base_model": args.base_model,
            "local_adapter_dir": str(adapter_dir),
            "pipboy_backup_dir": f"/home/karlm/kodex/models/loras/{cfg.adapter_name}",
            "safetensors_file": "adapter_model.safetensors",
            "safetensors_size_bytes": sf_bytes,
            "safetensors_sha256": sf_sha256,
            "hyperparameters": {
                "lora_rank": args.lora_rank,
                "lora_alpha": args.lora_alpha,
                "learning_rate": round_lr,
                "batch_size": args.batch_size,
                "grad_accum": args.grad_accum,
                "max_steps": args.max_steps,
                "epochs": args.epochs,
                "seed": args.seed + round_idx,
                "finetune_vision_layers": cfg.finetune_vision_layers,
                "finetune_language_layers": cfg.finetune_language_layers,
            },
            "train_wall_s": train_wall_s,
            "train_loss": round(float(train_loss), 4) if train_loss is not None else None,
            "adapter_config": acfg_obj,
        }
        (adapter_dir / "training_manifest.json").write_text(json.dumps(manifest_obj, indent=2), encoding="utf-8")
        print(f"[{round_tag}] Saved trained adapter + manifest (sha256={str(sf_sha256)[:16]}...) to {adapter_dir}", flush=True)

        if args.max_eval_samples == 0:
            print(f"[{round_tag}] --max-eval-samples=0 set; skipping in-process eval so adapter is preserved immediately.", flush=True)
            os._exit(0)

        # Evaluate tuned model on VAL
        print(f"[{round_tag}] Evaluating tuned adapter on val ({len(val_records)} samples) …")
        val_preds, val_infer_stats = run_unsloth_inference_on_records(
            model, processor, is_vision, val_records, max_new_tokens=args.max_new_tokens
        )
        write_preds_Without_images(val_preds, round_dir / "tuned_preds_val.jsonl")
        val_report, val_errors = score_and_mine_failures(args.stage, val_records, val_preds, "val")
        (round_dir / "tuned_report_val.json").write_text(json.dumps(val_report, indent=2), encoding="utf-8")
        (round_dir / "tuned_error_analysis_val.json").write_text(json.dumps(val_errors, indent=2), encoding="utf-8")

        tuned_val_score = float(val_report["composite"])
        promoted = tuned_val_score > reigning_best_val
        if promoted:
            reigning_best_val = tuned_val_score
            promoted_dir = runs_root / "promoted" / cfg.adapter_name
            if promoted_dir.exists():
                shutil.rmtree(promoted_dir)
            shutil.copytree(adapter_dir, promoted_dir)
            print(f"[{round_tag}] 🏆 NEW CHAMPION! VAL Composite = {tuned_val_score:.4f} -> Promoted to {promoted_dir}")
        else:
            print(f"[{round_tag}] VAL Composite = {tuned_val_score:.4f} (did not beat reigning best {reigning_best_val:.4f})")

        append_to_ledger_and_leaderboard(runs_root, {
            "timestamp_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ"),
            "experiment_id": f"{exp_id}_{round_tag}",
            "stage": args.stage,
            "phase": f"tuned_qlora_{round_tag}",
            "model_label": f"{args.base_model}+{cfg.adapter_name}(r={args.lora_rank})",
            "split": "val",
            "samples": len(val_records),
            "composite_score": tuned_val_score,
            "sub_metrics": {
                **val_report.get("components", {}),
                "train_loss": round(float(train_loss), 4) if train_loss is not None else None,
            },
            "avg_latency_ms": val_infer_stats["avg_latency_ms"],
            "vram_peak_mb": val_infer_stats["vram_peak_mb"],
            "promoted": promoted,
        })

        # Evaluate on TEST if promoted or on final round
        if test_records and (promoted or round_idx == args.auto_improve_rounds):
            print(f"[{round_tag}] Evaluating tuned adapter on test ({len(test_records)} samples) …")
            test_preds, test_infer_stats = run_unsloth_inference_on_records(
                model, processor, is_vision, test_records, max_new_tokens=args.max_new_tokens
            )
            write_preds_Without_images(test_preds, round_dir / "tuned_preds_test.jsonl")
            test_report, test_errors = score_and_mine_failures(args.stage, test_records, test_preds, "test")
            (round_dir / "tuned_report_test.json").write_text(json.dumps(test_report, indent=2), encoding="utf-8")
            (round_dir / "tuned_error_analysis_test.json").write_text(json.dumps(test_errors, indent=2), encoding="utf-8")
            append_to_ledger_and_leaderboard(runs_root, {
                "timestamp_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ"),
                "experiment_id": f"{exp_id}_{round_tag}",
                "stage": args.stage,
                "phase": f"tuned_qlora_{round_tag}",
                "model_label": f"{args.base_model}+{cfg.adapter_name}(r={args.lora_rank})",
                "split": "test",
                "samples": len(test_records),
                "composite_score": float(test_report["composite"]),
                "sub_metrics": test_report.get("components", {}),
                "avg_latency_ms": test_infer_stats["avg_latency_ms"],
                "vram_peak_mb": test_infer_stats["vram_peak_mb"],
                "promoted": promoted,
            })
            print(f"[{round_tag}] TEST Composite = {test_report['composite']:.4f} | Components = {test_report.get('components')}")

        # Prepare oversampled training set for the next auto-improve round if another round remains
        if round_idx < args.auto_improve_rounds:
            next_train_path = round_dir / "oversampled_train_next.jsonl"
            build_oversampled_train_jsonl(
                args.train_jsonl,
                val_errors.get("recommended_adjustments", {}),
                next_train_path,
            )
            active_train_jsonl = str(next_train_path)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
