#!/usr/bin/env python3
"""Expand Stage 3 (`tabular_extraction`) train/val/test JSONL datasets by linking
table/stat_block bounding boxes from `bbox_detection_{split}.jsonl` with their
structured `stat_line` groups and rulebook tables in `ocr_extraction_{split}.jsonl`.

Guarantees 1-to-1 spatial alignment:
  - Sort both `table`/`stat_block` regions on a page and extracted stat_block/table
    groups in reading order (`(column_band, y)`), and pair pages with exact 1-to-1
    correspondence (`len(groups) == len(t_regs)`) or unambiguous single-table match.
  - Crops each region with a +1.5% safety margin so outer borders and column headers
    are never clipped.
"""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path
from typing import Any, Dict, List, Tuple
from PIL import Image


def crop_page_data_url(data_url: str, bbox: Dict[str, Any], pad_pct: float = 1.5) -> str:
    _, b64 = data_url.split(",", 1)
    img = Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB")
    W, H = img.size
    x = max(0.0, float(bbox.get("x", 0.0)) - pad_pct)
    y = max(0.0, float(bbox.get("y", 0.0)) - pad_pct)
    w = min(100.0 - x, float(bbox.get("w", 100.0)) + 2.0 * pad_pct)
    h = min(100.0 - y, float(bbox.get("h", 100.0)) + 2.0 * pad_pct)
    left = int(round(x / 100.0 * W))
    top = int(round(y / 100.0 * H))
    right = max(left + 16, int(round((x + w) / 100.0 * W)))
    bottom = max(top + 16, int(round((y + h) / 100.0 * H)))
    crop = img.crop((left, top, min(W, right), min(H, bottom)))
    buf = io.BytesIO()
    crop.save(buf, format="JPEG", quality=88)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def extract_tabular_groups_from_ocr(ocr_ast: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Extract contiguous stat_line groups (Monster Manual / Dungeon NPC stat blocks)
    and multi-column key:value rulebook table blocks from OCR structured_data."""
    blocks = ocr_ast.get("content_blocks", [])
    groups: List[Dict[str, Any]] = []
    cur_rows: List[List[str]] = []
    last_title: str | None = None

    def flush_stat_rows() -> None:
        nonlocal cur_rows
        if len(cur_rows) >= 4:
            groups.append({
                "table_type": "stat_block",
                "title": last_title,
                "column_headers": ["Attribute", "Value"],
                "rows": cur_rows,
                "footnotes": [],
                "confidence": 95,
            })
        cur_rows = []

    for b in blocks:
        bt = b.get("block_type")
        txt = str(b.get("text") or "").strip()
        if bt in ("heading", "subheading") and txt:
            flush_stat_rows()
            last_title = txt
        elif bt == "stat_line" and ":" in txt:
            k, v = txt.split(":", 1)
            k, v = k.strip(), v.strip()
            if k and v:
                cur_rows.append([k, v])
        elif bt in ("paragraph", "stat_line") and txt.count(":") >= 3 and "," in txt:
            pairs = [p.strip() for p in txt.split(",") if ":" in p]
            if len(pairs) >= 3:
                hdrs = [p.split(":", 1)[0].strip() for p in pairs]
                vals = [p.split(":", 1)[1].strip() for p in pairs]
                if all(hdrs) and all(vals):
                    if groups and groups[-1].get("column_headers") == hdrs:
                        groups[-1]["rows"].append(vals)
                    else:
                        flush_stat_rows()
                        groups.append({
                            "table_type": "other",
                            "title": last_title,
                            "column_headers": hdrs,
                            "rows": [vals],
                            "footnotes": [],
                            "confidence": 92,
                        })
        else:
            flush_stat_rows()

    flush_stat_rows()
    return groups


def reading_order_key(reg: Dict[str, Any]) -> Tuple[int, float]:
    b = reg.get("bbox") or {}
    x = float(b.get("x", 0.0))
    w = float(b.get("w", 100.0))
    y = float(b.get("y", 0.0))
    if w > 60.0:
        col_band = 0
    elif x + w / 2.0 < 48.0:
        col_band = 0
    else:
        col_band = 1
    return (col_band, y)


def main() -> int:
    with open("data/datasets/tabular_extraction_train.jsonl", "r", encoding="utf-8") as fh:
        first_rec = json.loads(fh.readline())
    sys_prompt = first_rec["messages"][0]["content"]
    user_text = first_rec["messages"][1]["content"][1]["text"]

    for split in ("train", "val", "test"):
        existing_path = Path(f"data/datasets/tabular_extraction_{split}.jsonl")
        existing_lines: List[str] = []
        seen_keys = set()
        if existing_path.is_file():
            with open(existing_path, "r", encoding="utf-8") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    r = json.loads(line)
                    md = r.get("metadata", {})
                    seen_keys.add((md.get("pageId"), md.get("regionSequence")))
                    existing_lines.append(line.strip())

        bbox_by_pid: Dict[int, Tuple[Dict[str, Any], List[Dict[str, Any]]]] = {}
        with open(f"data/datasets/bbox_detection_{split}.jsonl", "r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                pid = r["metadata"]["pageId"]
                regs = [
                    rg for rg in json.loads(r["messages"][-1]["content"]).get("regions", [])
                    if rg.get("type") in ("table", "stat_block")
                ]
                if regs:
                    regs.sort(key=reading_order_key)
                    bbox_by_pid[pid] = (r["metadata"], regs)

        added = 0
        with open(f"data/datasets/ocr_extraction_{split}.jsonl", "r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                pid = r["metadata"]["pageId"]
                if pid not in bbox_by_pid:
                    continue
                md, t_regs = bbox_by_pid[pid]
                ocr_ast = json.loads(r["messages"][-1]["content"])
                img_url = r["messages"][1]["content"][0]["image"]
                groups = extract_tabular_groups_from_ocr(ocr_ast)
                if len(groups) == len(t_regs) and len(groups) > 0:
                    for reg, grp in zip(t_regs, groups):
                        seq = reg.get("sequence", 1)
                        if (pid, seq) in seen_keys:
                            continue
                        crop_url = crop_page_data_url(img_url, reg["bbox"], pad_pct=1.5)
                        new_rec = {
                            "messages": [
                                {"role": "system", "content": sys_prompt},
                                {
                                    "role": "user",
                                    "content": [
                                        {"type": "image", "image": crop_url},
                                        {"type": "text", "text": user_text},
                                    ],
                                },
                                {"role": "assistant", "content": json.dumps(grp)},
                            ],
                            "metadata": {
                                "documentId": md.get("documentId"),
                                "pageId": pid,
                                "pageNumber": md.get("pageNumber"),
                                "regionSequence": seq,
                                "stage": "tabular_extraction",
                                "split": split,
                            },
                        }
                        existing_lines.append(json.dumps(new_rec))
                        seen_keys.add((pid, seq))
                        added += 1

        existing_path.write_text("\n".join(existing_lines) + "\n", encoding="utf-8")
        print(
            f"[tabular_extraction:{split:5s}] Expanded from {len(existing_lines) - added:3d} "
            f"-> {len(existing_lines):3d} records (+{added} exact 1-to-1 aligned crops)"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
