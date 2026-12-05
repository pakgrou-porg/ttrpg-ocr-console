#!/usr/bin/env python3
"""Build BBox-Cropped Region OCR Datasets (`ocr_cropped_{train,val,test}.jsonl`)
by aligning Stage 2 (`bbox_detection`) prose regions with Stage 4 (`ocr_extraction`)
`content_blocks` on the same page and cropping each region (+1.2% safety margin)
from the high-resolution page image.
"""

from __future__ import annotations

import base64
import io
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Tuple

from PIL import Image

SKIP_VISUAL = {
    "illustration",
    "map",
    "graphic",
    "advertisement",
    "table",
    "stat_block",
    "page_number",
    "header",
    "footer",
}

CROPPED_OCR_SYSTEM_PROMPT = (
    "You are the Region OCR & Transcription specialist for Evos' Infinite Kodex, a tabletop RPG "
    "archival pipeline. Transcribe the provided cropped page region into structured JSON with a "
    "`content_blocks` array (`[{\"block_type\": \"heading|subheading|paragraph|list|callout|sidebar|caption|quote|rule_term\", \"text\": \"...\"}]`). "
    "Preserve all canonical TTRPG abbreviations (AC, HP, THAC0, STR, DEX, CON, INT, WIS, CHA, CR, XP, DC) "
    "and dice notation (d4, d6, d8, d10, d12, d20, d100) verbatim. Reply with ONLY valid JSON."
)


def decode_data_url(data_url: str) -> Image.Image:
    _, b64 = data_url.split(",", 1)
    return Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB")


def crop_bbox_to_data_url(pil_img: Image.Image, bbox: Dict[str, Any], pad_pct: float = 1.2) -> str:
    W, H = pil_img.size
    x = float(bbox.get("x", 0.0))
    y = float(bbox.get("y", 0.0))
    w = float(bbox.get("w", 100.0))
    h = float(bbox.get("h", 100.0))

    x1 = max(0.0, x - pad_pct)
    y1 = max(0.0, y - pad_pct)
    x2 = min(100.0, x + w + pad_pct)
    y2 = min(100.0, y + h + pad_pct)

    px1 = max(0, int(round((x1 / 100.0) * W)))
    py1 = max(0, int(round((y1 / 100.0) * H)))
    px2 = min(W, max(px1 + 16, int(round((x2 / 100.0) * W))))
    py2 = min(H, max(py1 + 16, int(round((y2 / 100.0) * H))))

    crop = pil_img.crop((px1, py1, px2, py2))
    buf = io.BytesIO()
    crop.save(buf, format="JPEG", quality=90)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_stage_experiment as rse  # noqa: E402


def extract_page_image_url(rec: Dict[str, Any]) -> str:
    _, _, imgs = rse.extract_prompt_and_images(rec)
    return imgs[0] if imgs else ""


def make_crop_record(
    pil_img: Image.Image,
    reg: Dict[str, Any],
    blocks: List[Dict[str, Any]],
    page_md: Dict[str, Any],
    seq_idx: int,
) -> Dict[str, Any]:
    rtype = str(reg.get("type") or "paragraph").lower().strip()
    bbox = reg.get("bbox", {"x": 0, "y": 0, "w": 100, "h": 100})
    crop_url = crop_bbox_to_data_url(pil_img, bbox, pad_pct=1.2)
    clean_blocks = []
    for b in blocks:
        bt = str(b.get("block_type") or rtype).lower().strip()
        txt = str(b.get("text") or b.get("content") or "").strip()
        if not txt:
            continue
        item: Dict[str, Any] = {"block_type": bt, "text": txt}
        if b.get("level") is not None:
            item["level"] = int(b["level"])
        clean_blocks.append(item)

    user_prompt = (
        f"Transcribe all text inside this cropped `{rtype}` region "
        f"(bbox x={bbox.get('x')}% y={bbox.get('y')}% w={bbox.get('w')}% h={bbox.get('h')}%) "
        f"into `content_blocks` JSON."
    )
    target_payload = {
        "region_sequence": int(reg.get("sequence") or seq_idx),
        "regionType": rtype,
        "content_blocks": clean_blocks,
        "reading_order_verified": True,
        "confidence": 95,
    }
    return {
        "messages": [
            {"role": "system", "content": CROPPED_OCR_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": crop_url}},
                    {"type": "text", "text": user_prompt},
                ],
            },
            {"role": "assistant", "content": json.dumps(target_payload, ensure_ascii=False)},
        ],
        "metadata": {
            "stage": "ocr_extraction",
            "documentId": page_md.get("documentId"),
            "pageId": page_md.get("pageId"),
            "pageNumber": page_md.get("pageNumber"),
            "regionSequence": int(reg.get("sequence") or seq_idx),
            "regionType": rtype,
            "split": page_md.get("split"),
        },
    }


def build_split(split: str, ds_dir: Path) -> Tuple[int, Counter]:
    bbox_map: Dict[Any, Dict[str, Any]] = {}
    with open(ds_dir / f"bbox_detection_{split}.jsonl", "r", encoding="utf-8") as fb:
        for line in fb:
            if not line.strip():
                continue
            r = json.loads(line)
            bbox_map[r["metadata"]["pageId"]] = r

    out_path = ds_dir / f"ocr_cropped_{split}.jsonl"
    type_counts: Counter = Counter()
    written = 0

    with open(ds_dir / f"ocr_extraction_{split}.jsonl", "r", encoding="utf-8") as fo, open(
        out_path, "w", encoding="utf-8"
    ) as fw:
        for line in fo:
            if not line.strip():
                continue
            o_rec = json.loads(line)
            md = o_rec.get("metadata", {})
            pid = md.get("pageId")
            b_rec = bbox_map.get(pid)
            if not b_rec:
                continue

            img_url = extract_page_image_url(b_rec) or extract_page_image_url(o_rec)
            if not img_url:
                continue
            pil_img = decode_data_url(img_url)

            regs = json.loads(b_rec["messages"][-1]["content"]).get("regions", [])
            blks = json.loads(o_rec["messages"][-1]["content"]).get("content_blocks", [])
            prose_regs = [r for r in regs if str(r.get("type", "")).lower().strip() not in SKIP_VISUAL]
            prose_blks = [
                b
                for b in blks
                if str(b.get("block_type", "")).lower().strip()
                not in ("table", "stat_line", "stat_block", "header", "footer", "page_number")
                and str(b.get("text") or b.get("content") or "").strip()
            ]

            def is_title_reg(r: Dict[str, Any]) -> bool:
                return str(r.get("type", "")).lower().strip() in ("heading", "subheading")

            def is_title_blk(b: Dict[str, Any]) -> bool:
                bt = str(b.get("block_type", "")).lower().strip()
                txt = str(b.get("text") or b.get("content") or "").strip()
                return bt in ("heading", "subheading") and len(txt) <= 100

            def compatible_pair(r: Dict[str, Any], b: Dict[str, Any]) -> bool:
                if is_title_reg(r) != is_title_blk(b):
                    return False
                bh = float(r.get("bbox", {}).get("h", 5.0))
                tlen = len(str(b.get("text") or b.get("content") or "").strip())
                if is_title_reg(r):
                    return bh <= 6.5 and 2 <= tlen <= 100
                return bh >= 2.2 and tlen >= 35

            pairs: List[Tuple[Dict[str, Any], List[Dict[str, Any]]]] = []
            if len(prose_regs) == len(prose_blks) and len(prose_regs) > 0:
                if all(compatible_pair(pr, pb) for pr, pb in zip(prose_regs, prose_blks)):
                    for pr, pb in zip(prose_regs, prose_blks):
                        pairs.append((pr, [pb]))
            else:
                t_reg_idxs = [i for i, r in enumerate(prose_regs) if is_title_reg(r)]
                t_blk_idxs = [i for i, b in enumerate(prose_blks) if is_title_blk(b)]
                if 0 < len(t_reg_idxs) == len(t_blk_idxs) <= 10:
                    if all(compatible_pair(prose_regs[ri], prose_blks[bi]) for ri, bi in zip(t_reg_idxs, t_blk_idxs)):
                        for k, (ri, bi) in enumerate(zip(t_reg_idxs, t_blk_idxs)):
                            pairs.append((prose_regs[ri], [prose_blks[bi]]))
                            next_ri = t_reg_idxs[k + 1] if k + 1 < len(t_reg_idxs) else len(prose_regs)
                            next_bi = t_blk_idxs[k + 1] if k + 1 < len(t_blk_idxs) else len(prose_blks)
                            span_regs = prose_regs[ri + 1 : next_ri]
                            span_blks = prose_blks[bi + 1 : next_bi]
                            if len(span_regs) == len(span_blks) and len(span_regs) > 0:
                                if all(compatible_pair(sr, sb) for sr, sb in zip(span_regs, span_blks)):
                                    for sr, sb in zip(span_regs, span_blks):
                                        pairs.append((sr, [sb]))

            for seq_i, (reg_obj, blk_list) in enumerate(pairs, 1):
                rec_out = make_crop_record(pil_img, reg_obj, blk_list, md, seq_i)
                c_blks = json.loads(rec_out["messages"][-1]["content"])["content_blocks"]
                if not c_blks:
                    continue
                fw.write(json.dumps(rec_out, ensure_ascii=False) + "\n")
                written += 1
                type_counts[c_blks[0]["block_type"]] += 1

    return written, type_counts


def main() -> int:
    ds_dir = Path("data/datasets")
    total = 0
    for sp in ("train", "val", "test"):
        cnt, tc = build_split(sp, ds_dir)
        total += cnt
        print(f"[ocr_cropped:{sp:5s}] wrote {cnt:4d} cropped region OCR records | types={dict(tc)}")
    print(f"[ocr_cropped] Total verified BBox-Cropped OCR records: {total}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
