#!/usr/bin/env python3
"""Deterministic stage-specific composite metrics for Kodex TTRPG OCR specialist models.

Compares *predicted* assistant JSON against *ground-truth* assistant JSON produced by
the corpus exporters:

  - server/pipeline/runner.ts            :: exportStageDatasetAsJsonl()
  - server/pipeline/corpusAdapter.ts     :: exportCorpusStageJsonl()

Every JSONL record is ChatML-style::

    {
      "messages": [
        {"role": "system",    "content": "<stage prompt>"},
        {"role": "user",      "content": [<image parts>] + [{"type": "text", ...}] | "<text>"},
        {"role": "assistant", "content": "<target JSON string>"}
      ],
      "metadata": {"documentId": .., "pageId": .., "pageNumber": ..,
                   "stage": "..", "split": "train|val|test", "regionSequence": ..?}
    }

Stage metrics (composite in [0, 1]):

  layout_analysis     0.45 * layout_type accuracy
                    + 0.25 * column exact-match
                    + 0.30 * element-flag Macro-F1   (6 binary flags, positive-class F1)

  bbox_detection      0.60 * matched bounding-box Macro IoU   (Hungarian or greedy)
                    + 0.40 * 17-class Region Macro-F1
                      (+ separately reported: stat_block recall, table recall)

  tabular_extraction  0.30 * header exact-match rate
                    + 0.50 * cell token F1
                    + 0.20 * row-count accuracy

  ocr_extraction      0.70 * content token F1
                    + 0.30 * canonical TTRPG abbreviation recall
                      (AC HP STR DEX CON INT WIS CHA CR XP DC + dice d4..d100)

  content_break_detect
                      0.60 * structural-break (type+heading) F1
                    + 0.40 * magazine-jump exact match
                      (continues_to_printed_page & continued_from_printed_page)

Stdlib only — no torch/unsloth/scipy — so scoring runs on any machine in the fleet.

Usage:
    python scripts/tuning/evaluate_stage.py \
        --stage bbox_detection \
        --gt-jsonl  data/corpus/bbox.test.jsonl \
        --pred-jsonl data/corpus/bbox.test.pred.jsonl \
        [--split test] [--match hungarian|greedy] [--json-report out.json] [--verbose]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

# ──────────────────────────────────────────────────────────────────────────────
# Canonical vocabularies — kept in sync with server/pipeline/runner.ts
# (REGION_TYPES, PROMPT_* enums) and server/pipeline/corpusAdapter.ts.
# ──────────────────────────────────────────────────────────────────────────────

REGION_TYPES: Tuple[str, ...] = (
    "heading", "subheading", "paragraph", "list", "sidebar", "callout", "caption",
    "table", "stat_block", "illustration", "map", "graphic", "advertisement",
    "header", "footer", "page_number", "unknown",
)

LAYOUT_TYPES: Tuple[str, ...] = (
    "cover", "title_page", "toc", "chapter_header", "body_text", "stat_block",
    "table", "illustration_full", "illustration_with_text", "index", "appendix",
    "periodical_mixed", "mixed",
)

LAYOUT_FLAGS: Tuple[str, ...] = (
    "has_table", "has_stat_block", "has_sidebar", "has_advertisement",
    "has_image_or_art", "has_list",
)

BREAK_TYPES: Tuple[str, ...] = ("chapter", "section", "subsection", "appendix")

TABLE_TYPES: Tuple[str, ...] = (
    "stat_block", "spell_list", "equipment", "combat", "saving_throw",
    "ability_score", "class_features", "random_table", "other",
)

OCR_BLOCK_TYPES: Tuple[str, ...] = (
    "heading", "subheading", "paragraph", "list", "sidebar", "callout",
    "caption", "stat_line", "rule_term", "footnote", "header", "footer",
    "page_number", "table",
)

STAGES: Tuple[str, ...] = (
    "layout_analysis", "bbox_detection", "ocr_extraction",
    "tabular_extraction", "content_break_detect",
)

# Canonical D&D/TTRPG abbreviations preserved verbatim by the OCR stages.
ABBR_TOKENS: frozenset = frozenset(
    {"ac", "hp", "str", "dex", "con", "int", "wis", "cha", "cr", "xp", "dc"}
)
DICE_RE = re.compile(r"(?<![a-z0-9])\d*d(\d+)(?![a-z0-9])")

# Composite weights per stage (bbox weights are mandated 0.60/0.40 by the E6 spec;
# the others are chosen here and documented in README.md).
STAGE_WEIGHTS: Dict[str, Dict[str, float]] = {
    "layout_analysis": {"layout_type_accuracy": 0.45, "column_exact_match": 0.25,
                        "element_flag_macro_f1": 0.30},
    "bbox_detection": {"bbox_macro_iou": 0.60, "region_macro_f1": 0.40},
    "tabular_extraction": {"header_exact_match": 0.30, "cell_token_f1": 0.50,
                           "row_count_accuracy": 0.20},
    "ocr_extraction": {"token_f1": 0.70, "abbreviation_recall": 0.30},
    "content_break_detect": {"break_heading_type_f1": 0.60, "magazine_jump_exact": 0.40},
}

# Minimum IoU for a Hungarian/greedy-matched region pair to count as a match.
DEFAULT_MATCH_IOU_FLOOR = 0.05


# ──────────────────────────────────────────────────────────────────────────────
# Robust assistant-JSON extraction
# ──────────────────────────────────────────────────────────────────────────────

_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
_FENCE_RE = re.compile(r"```(?:json|JSON)?\s*(.*?)```", re.DOTALL)


def extract_json_object(text: Any) -> Optional[Dict[str, Any]]:
    """Parse the JSON object out of a raw assistant reply.

    Tolerates markdown fences, <|im_start|> blocks, and leading/trailing chatter
    (Gemini/Gemma/reasoning models that ignore the strict-output rules).
    Returns None when no parseable object exists.
    """
    if isinstance(text, dict):
        return text
    if not isinstance(text, str):
        return None
    s = _THINK_RE.sub("", text).strip()
    m = _FENCE_RE.search(s)
    if m:
        s = m.group(1).strip()
    start = s.find("{")
    if start == -1:
        return None
    depth = 0
    in_str = False
    esc = False
    for i in range(start, len(s)):
        ch = s[i]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                blob = s[start:i + 1]
                try:
                    obj = json.loads(blob)
                except json.JSONDecodeError:
                    try:
                        obj = json.loads(_strip_trailing_commas(blob))
                    except json.JSONDecodeError:
                        return None
                return obj if isinstance(obj, dict) else None
    # Unbalanced braces: last-ditch attempt on the remainder, including truncated array recovery.
    rem = s[start:]
    try:
        obj = json.loads(_strip_trailing_commas(rem))
        return obj if isinstance(obj, dict) else None
    except json.JSONDecodeError:
        # Salvage truncated {"regions": [ {...}, {...}, {"seq... by truncating after last depth==1 '}'
        last_item_end = -1
        d = 0
        ins = False
        es = False
        for idx_c, ch in enumerate(rem):
            if ins:
                if es:
                    es = False
                elif ch == "\\":
                    es = True
                elif ch == '"':
                    ins = False
                continue
            if ch == '"':
                ins = True
            elif ch == "{":
                d += 1
            elif ch == "}":
                d -= 1
                if d == 1:
                    last_item_end = idx_c
        if last_item_end > 0:
            for suffix in ("]}", "]}}"):
                try:
                    salvaged = json.loads(_strip_trailing_commas(rem[:last_item_end + 1] + suffix))
                    if isinstance(salvaged, dict):
                        return salvaged
                except json.JSONDecodeError:
                    pass
        return None


_TRAILING_COMMA_RE = re.compile(r",\s*([}\]])")


def _strip_trailing_commas(blob: str) -> str:
    return _TRAILING_COMMA_RE.sub(r"\1", blob)


def assistant_content(record: Dict[str, Any]) -> Optional[str]:
    """Return the last assistant message content of a ChatML record."""
    content = None
    for msg in record.get("messages", []) if isinstance(record, dict) else []:
        if isinstance(msg, dict) and msg.get("role") == "assistant":
            content = msg.get("content")
    return content if isinstance(content, str) else (
        json.dumps(content) if isinstance(content, (dict, list)) else None)


# ──────────────────────────────────────────────────────────────────────────────
# Shared metric primitives
# ──────────────────────────────────────────────────────────────────────────────

_WORD_RE = re.compile(r"[a-z0-9]+")


def tokenize(text: str) -> List[str]:
    """Case-folded word/number tokens (deterministic, Unicode-light)."""
    return _WORD_RE.findall(text.casefold())


def multiset_f1(gt_tokens: Sequence[str], pred_tokens: Sequence[str]) -> float:
    """Bag-of-tokens F1. Both-empty → 1.0 (perfect agreement), one-empty → 0.0."""
    a, b = Counter(gt_tokens), Counter(pred_tokens)
    tp = sum((a & b).values())
    total = sum(a.values()) + sum(b.values())
    if total == 0:
        return 1.0
    return (2.0 * tp / total) if total else 0.0


def count_canonical_abbrevs(text: str) -> Counter:
    """Multiset of canonical TTRPG abbreviations + dice notation in `text`.

    AC/HP/ability scores match as standalone tokens; dice match as d<N> with an
    optional leading count ("2d6" → "d6"), case-insensitive.
    """
    c: Counter = Counter()
    folded = text.casefold()
    for tok in _WORD_RE.findall(folded):
        if tok in ABBR_TOKENS:
            c[tok] += 1
    for m in DICE_RE.finditer(folded):
        c[f"d{m.group(1)}"] += 1
    return c


def abbreviation_recall(gt_text: str, pred_text: str) -> float:
    """Fraction of GT abbreviation/dice occurrences recovered in pred (min-count)."""
    gt, pred = count_canonical_abbrevs(gt_text), count_canonical_abbrevs(pred_text)
    support = sum(gt.values())
    if support == 0:
        return 1.0
    return sum(min(gt[k], pred.get(k, 0)) for k in gt) / support


def norm_ws(s: Any) -> str:
    return re.sub(r"\s+", " ", str(s).casefold()).strip()


def as_float(v: Any) -> Optional[float]:
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        try:
            return float(v)
        except ValueError:
            return None
    return None


def as_int(v: Any) -> Optional[int]:
    f = as_float(v)
    return None if f is None else int(round(f))


def as_bool(v: Any) -> bool:
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return v != 0
    if isinstance(v, str):
        return v.strip().casefold() in {"true", "yes", "1"}
    return bool(v)


def bbox_of(region: Any, scale: float = 1.0) -> Optional[Tuple[float, float, float, float]]:
    if not isinstance(region, dict):
        return None
    b = region.get("bbox")
    is_xyxy = False
    if isinstance(b, dict):
        if "x1" in b and "y1" in b and "x2" in b and "y2" in b:
            vals = [as_float(b.get(k)) for k in ("x1", "y1", "x2", "y2")]
            is_xyxy = True
        elif "xmin" in b and "ymin" in b and "xmax" in b and "ymax" in b:
            vals = [as_float(b.get(k)) for k in ("xmin", "ymin", "xmax", "ymax")]
            is_xyxy = True
        else:
            vals = [as_float(b.get(k)) for k in ("x", "y", "w", "h")]
    elif isinstance(b, (list, tuple)) and len(b) == 4:
        vals = [as_float(v) for v in b]
    else:
        return None
    if any(v is None for v in vals):
        return None
    v0, v1, v2, v3 = (float(v) * scale for v in vals)  # type: ignore[misc]
    if is_xyxy:
        return (v0, v1, max(v2 - v0, 0.0), max(v3 - v1, 0.0))
    return (v0, v1, max(v2, 0.0), max(v3, 0.0))


def iou_pct(a: Tuple[float, float, float, float],
            b: Tuple[float, float, float, float]) -> float:
    """IoU for boxes in percentage coordinates (x, y, w, h; 0–100 space)."""
    ax2, ay2, bx2, by2 = a[0] + a[2], a[1] + a[3], b[0] + b[2], b[1] + b[3]
    iw = min(ax2, bx2) - max(a[0], b[0])
    ih = min(ay2, by2) - max(a[1], b[1])
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    union = a[2] * a[3] + b[2] * b[3] - inter
    return (inter / union) if union > 0 else 0.0


def _binary_f1(tp: int, fp: int, fn: int) -> Optional[float]:
    """F1 for one class; None = undefined (class never appears anywhere)."""
    if tp + fp + fn == 0:
        return None
    if tp + fp + fn and tp == 0:
        return 0.0
    prec = tp / (tp + fp)
    rec = tp / (tp + fn)
    return 0.0 if prec + rec == 0 else 2 * prec * rec / (prec + rec)


def macro_f1_from_counters(counters: Dict[str, Tuple[int, int, int]]) -> float:
    """Macro-F1 over classes that appear anywhere (tp+fp+fn > 0).

    All-absent corpus → 1.0 (perfect empty agreement).
    """
    scores = [s for s in (_binary_f1(*c) for c in counters.values()) if s is not None]
    return sum(scores) / len(scores) if scores else 1.0


# ──────────────────────────────────────────────────────────────────────────────
# Assignment matching (pure stdlib Hungarian; optional scipy fast path)
# ──────────────────────────────────────────────────────────────────────────────

def hungarian_max_pairs(scores: List[List[float]]) -> List[Tuple[int, int, float]]:
    """Maximum-total-weight one-to-one assignment for an n×m score matrix.

    Returns [(row, col, score)] pairs. Deterministic (index-order tie-breaks).
    """
    n = len(scores)
    m = len(scores[0]) if n else 0
    if n == 0 or m == 0:
        return []
    transposed = n > m
    cost_src = scores
    if transposed:
        cost_src = [[scores[i][j] for i in range(n)] for j in range(m)]
        n, m = m, n
    # Minimise -score with the classic O(n^3) potentials algorithm (n <= m).
    neg = [[-cost_src[i][j] for j in range(m)] for i in range(n)]
    INF = float("inf")
    u = [0.0] * (n + 1)
    v = [0.0] * (m + 1)
    p = [0] * (m + 1)   # p[j] = row matched to column j (1-based rows, 0 = free)
    way = [0] * (m + 1)
    for i in range(1, n + 1):
        p[0] = i
        j0 = 0
        minv = [INF] * (m + 1)
        used = [False] * (m + 1)
        while True:
            used[j0] = True
            i0 = p[j0]
            delta, j1 = INF, -1
            row = neg[i0 - 1]
            for j in range(1, m + 1):
                if not used[j]:
                    cur = row[j - 1] - u[i0] - v[j]
                    if cur < minv[j]:
                        minv[j] = cur
                        way[j] = j0
                    if minv[j] < delta:
                        delta, j1 = minv[j], j
            for j in range(m + 1):
                if used[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break
        while j0:
            j1 = way[j0]
            p[j0] = p[j1]
            j0 = j1
    row_to_col: Dict[int, int] = {}
    for j in range(1, m + 1):
        if p[j] != 0:
            row_to_col[p[j] - 1] = j - 1
    pairs: List[Tuple[int, int, float]] = []
    for r, c in sorted(row_to_col.items()):
        if transposed:
            pairs.append((c, r, scores[c][r]))
        else:
            pairs.append((r, c, scores[r][c]))
    return pairs


def greedy_max_pairs(scores: List[List[float]]) -> List[Tuple[int, int, float]]:
    """Greedy matching: repeatedly take the global max score pair. Deterministic."""
    triples = [(scores[i][j], i, j)
               for i in range(len(scores)) for j in range(len(scores[0]))]
    triples.sort(key=lambda t: (-t[0], t[1], t[2]))
    used_r, used_c, pairs = set(), set(), []
    for s, i, j in triples:
        if s <= 0 or i in used_r or j in used_c:
            continue
        used_r.add(i)
        used_c.add(j)
        pairs.append((i, j, s))
    return sorted(pairs, key=lambda t: (t[0], t[1]))


# ──────────────────────────────────────────────────────────────────────────────
# Per-stage record scorers. Each returns a components dict for ONE record;
# corpus aggregation lives in aggregate_stage().
# ──────────────────────────────────────────────────────────────────────────────

def score_layout_analysis(pred: Dict[str, Any], gt: Dict[str, Any]) -> Dict[str, Any]:
    gt_type = norm_ws(gt.get("layout_type"))
    pr_type = norm_ws(pred.get("layout_type"))
    type_ok = 1.0 if gt_type and pr_type == gt_type else 0.0
    col_ok = 1.0 if as_int(gt.get("columns")) == as_int(pred.get("columns")) \
        and as_int(gt.get("columns")) is not None else 0.0
    flag_counters: Dict[str, Tuple[int, int, int]] = {}
    flag_matches: Dict[str, float] = {}
    for flag in LAYOUT_FLAGS:
        g, p = as_bool(gt.get(flag)), as_bool(pred.get(flag))
        tp = 1 if (g and p) else 0
        fp = 1 if (p and not g) else 0
        fn = 1 if (g and not p) else 0
        flag_counters[flag] = (tp, fp, fn)
        flag_matches[flag] = 1.0 if g == p else 0.0
    return {"layout_type_match": type_ok, "column_match": col_ok,
            "flag_counters": flag_counters, "flag_agreement": flag_matches}


def _valid_regions(obj: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], int]:
    regions = obj.get("regions")
    if not isinstance(regions, list):
        return [], 0
    valid, dropped = [], 0
    for r in regions:
        if isinstance(r, dict) and bbox_of(r) is not None:
            valid.append(r)
        else:
            dropped += 1
    return valid, dropped


def score_bbox_detection(pred: Dict[str, Any], gt: Dict[str, Any],
                         match: str = "hungarian",
                         iou_floor: float = DEFAULT_MATCH_IOU_FLOOR) -> Dict[str, Any]:
    gt_regions, _ = _valid_regions(gt)
    pr_regions, pr_dropped = _valid_regions(pred)

    def rtype(r: Dict[str, Any]) -> str:
        t = norm_ws(r.get("type"))
        return t if t in REGION_TYPES else "unknown"

    # Detect if predicted bboxes are in 0..1000 scale (e.g. untuned Gemma4/QwenVL) vs 0..100 (%)
    max_pr_coord = max((max(bbox_of(p) or (0.0,)) for p in pr_regions), default=0.0)
    pr_scale = 0.1 if max_pr_coord > 108.0 else (100.0 if 0.0 < max_pr_coord <= 1.05 else 1.0)

    # Score matrix of IoUs.
    scores = [[iou_pct(bbox_of(g), bbox_of(p, scale=pr_scale)) for p in pr_regions] for g in gt_regions]
    if match == "greedy":
        pairs = greedy_max_pairs(scores)
    else:
        pairs = hungarian_max_pairs(scores)
    pairs = [(i, j, s) for (i, j, s) in pairs if s >= iou_floor]

    matched_gt = {i for i, _, _ in pairs}
    matched_pr = {j for _, j, _ in pairs}

    # Per-class IoU evidence: every GT region contributes its matched IoU or 0.0.
    iou_by_class: Dict[str, List[float]] = {}
    tp: Dict[str, int] = Counter()
    fp: Dict[str, int] = Counter()
    fn: Dict[str, int] = Counter()
    for gi, g in enumerate(gt_regions):
        t = rtype(g)
        best = None
        for i, j, s in pairs:
            if i == gi:
                best = s
                pt = rtype(pr_regions[j])
                if pt == t:
                    tp[t] += 1
                else:
                    fn[t] += 1
                    fp[pt] += 1
                break
        if best is None:  # unmatched GT region: IoU 0 + class miss
            fn[t] += 1
            iou_by_class.setdefault(t, []).append(0.0)
        else:
            iou_by_class.setdefault(t, []).append(best)
    for pj, p in enumerate(pr_regions):
        if pj not in matched_pr:
            fp[rtype(p)] += 1

    counters = {t: (tp[t], fp[t], fn[t]) for t in REGION_TYPES
                if tp[t] or fp[t] or fn[t]}
    per_class_iou = {t: sum(vals) / len(vals) for t, vals in iou_by_class.items()}
    macro_iou = sum(per_class_iou.values()) / len(per_class_iou) if per_class_iou else 1.0
    macro_region_f1 = macro_f1_from_counters(counters) if counters else 1.0
    return {"iou_by_class": per_class_iou, "class_counters": counters,
            "bbox_macro_iou": macro_iou, "region_macro_f1": macro_region_f1,
            "gt_regions": len(gt_regions), "pred_regions": len(pr_regions),
            "pred_invalid_dropped": pr_dropped}


def score_tabular_extraction(pred: Dict[str, Any], gt: Dict[str, Any]) -> Dict[str, Any]:
    def headers(obj: Dict[str, Any]) -> List[str]:
        h = obj.get("column_headers")
        return [norm_ws(x) for x in h] if isinstance(h, list) else []

    header_ok = 1.0 if headers(gt) == headers(pred) else 0.0

    def cells(obj: Dict[str, Any]) -> List[str]:
        out: List[str] = []
        rows = obj.get("rows")
        if isinstance(rows, list):
            for row in rows:
                if isinstance(row, dict):
                    out.extend(str(v) for v in row.values() if isinstance(v, (str, int, float)))
                elif isinstance(row, (list, tuple)):
                    out.extend(str(v) for v in row if isinstance(v, (str, int, float)))
                elif isinstance(row, str):
                    out.append(row)
        return out

    gt_cells, pr_cells = cells(gt), cells(pred)
    cell_f1 = multiset_f1(tokenize(" ".join(gt_cells)), tokenize(" ".join(pr_cells)))
    gt_rows = gt.get("rows") if isinstance(gt.get("rows"), list) else []
    pr_rows = pred.get("rows") if isinstance(pred.get("rows"), list) else []
    row_ok = 1.0 if len(gt_rows) == len(pr_rows) else 0.0
    return {"header_exact": header_ok, "cell_token_f1": cell_f1,
            "row_count_exact": row_ok,
            "gt_row_count": len(gt_rows), "pred_row_count": len(pr_rows)}


def _ocr_text(obj: Dict[str, Any]) -> str:
    """Flatten extractable text from an ocr_extraction structured payload."""
    parts: List[str] = []
    blocks = obj.get("content_blocks")
    if isinstance(blocks, list):
        for b in blocks:
            if isinstance(b, dict):
                for k in ("text", "term", "definition"):
                    v = b.get(k)
                    if isinstance(v, str):
                        parts.append(v)
            elif isinstance(b, str):
                parts.append(b)
    if parts:
        return " ".join(parts)
    return " ".join(_all_strings(obj))


_SKIP_KEYS = frozenset({"block_type", "regionType", "formatting", "table_type",
                        "break_type", "layout_type", "type", "confidence",
                        "reading_order_verified", "region_sequence"})


def _all_strings(obj: Any) -> List[str]:
    out: List[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in _SKIP_KEYS:
                continue
            if isinstance(v, str):
                out.append(v)
            elif isinstance(v, (dict, list)):
                out.extend(_all_strings(v))
    elif isinstance(obj, list):
        for v in obj:
            if isinstance(v, str):
                out.append(v)
            elif isinstance(v, (dict, list)):
                out.extend(_all_strings(v))
    return out


def score_ocr_extraction(pred: Dict[str, Any], gt: Dict[str, Any]) -> Dict[str, Any]:
    gt_text, pr_text = _ocr_text(gt), _ocr_text(pred)
    return {"token_f1": multiset_f1(tokenize(gt_text), tokenize(pr_text)),
            "abbreviation_recall": abbreviation_recall(gt_text, pr_text)}


def _break_key(b: Any) -> Optional[Tuple[str, str]]:
    if not isinstance(b, dict):
        return None
    return (norm_ws(b.get("break_type")), norm_ws(b.get("heading_text")))


def _page_label(v: Any) -> Optional[str]:
    if v is None:
        return None
    if isinstance(v, bool):
        return None
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    if isinstance(v, int):
        return str(v)
    s = str(v).strip()
    return s if s and s.lower() not in {"null", "none", "n/a"} else None


def _break_multiset(obj: Dict[str, Any]) -> Counter:
    raw = obj.get("structural_breaks")
    if not isinstance(raw, list):
        return Counter()
    return Counter(k for k in (_break_key(b) for b in raw) if k is not None)


def score_content_break_detect(pred: Dict[str, Any], gt: Dict[str, Any]) -> Dict[str, Any]:
    gt_breaks = _break_multiset(gt)
    pr_breaks = _break_multiset(pred)
    # Multiset precision/recall over (break_type, heading_text) pairs.
    tp = sum((gt_breaks & pr_breaks).values())
    prec = tp / sum(pr_breaks.values()) if sum(pr_breaks.values()) else (1.0 if not sum(gt_breaks.values()) else 0.0)
    rec = tp / sum(gt_breaks.values()) if sum(gt_breaks.values()) else (1.0 if not sum(pr_breaks.values()) else 0.0)
    f1 = 0.0 if prec + rec == 0 else 2 * prec * rec / (prec + rec)

    def cont(obj: Dict[str, Any]) -> Dict[str, Any]:
        c = obj.get("continuity")
        return c if isinstance(c, dict) else {}

    gc, pc = cont(gt), cont(pred)
    jump_ok = 1.0 if (_page_label(gc.get("continues_to_printed_page"))
                      == _page_label(pc.get("continues_to_printed_page"))
                      and _page_label(gc.get("continued_from_printed_page"))
                      == _page_label(pc.get("continued_from_printed_page"))) else 0.0
    return {"break_precision": prec, "break_recall": rec, "break_heading_type_f1": f1,
            "magazine_jump_exact": jump_ok,
            "gt_breaks": sum(gt_breaks.values()), "pred_breaks": sum(pr_breaks.values())}


STAGE_SCORERS = {
    "layout_analysis": score_layout_analysis,
    "bbox_detection": score_bbox_detection,
    "tabular_extraction": score_tabular_extraction,
    "ocr_extraction": score_ocr_extraction,
    "content_break_detect": score_content_break_detect,
}


# ──────────────────────────────────────────────────────────────────────────────
# Corpus aggregation
# ──────────────────────────────────────────────────────────────────────────────

def aggregate_stage(stage: str, components: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Mean out per-record components into the stage's composite score."""
    n = len(components)
    if n == 0:
        return {"records": 0, "components": {}, "composite": None}
    out: Dict[str, float] = {}
    if stage == "layout_analysis":
        out["layout_type_accuracy"] = sum(c["layout_type_match"] for c in components) / n
        out["column_exact_match"] = sum(c["column_match"] for c in components) / n
        agg: Dict[str, List[int]] = {f: [0, 0, 0] for f in LAYOUT_FLAGS}
        for c in components:
            for f, (tp, fp, fn) in c["flag_counters"].items():
                agg[f][0] += tp
                agg[f][1] += fp
                agg[f][2] += fn
        flag_f1: Dict[str, Optional[float]] = {}
        for f, (tp, fp, fn) in agg.items():
            if tp + fp + fn == 0:
                flag_f1[f] = None
            elif tp + fn == 0:  # flag never set in GT: 1.0 if model never predicts it
                flag_f1[f] = 1.0 if fp == 0 else 0.0
            else:
                flag_f1[f] = _binary_f1(tp, fp, fn)
        present = [v for v in flag_f1.values() if v is not None]
        out["element_flag_macro_f1"] = sum(present) / len(present) if present else 1.0
        out["per_flag_f1"] = {k: (round(v, 6) if v is not None else None)
                              for k, v in flag_f1.items()}
    elif stage == "bbox_detection":
        out["bbox_macro_iou"] = sum(c["bbox_macro_iou"] for c in components) / n
        out["region_macro_f1"] = sum(c["region_macro_f1"] for c in components) / n
        # Pooled per-class counters for critical-class recall + macro stats.
        pooled: Dict[str, List[int]] = {}
        for c in components:
            for t, (tp, fp, fn) in c["class_counters"].items():
                p = pooled.setdefault(t, [0, 0, 0])
                p[0] += tp
                p[1] += fp
                p[2] += fn
        critical: Dict[str, Optional[float]] = {}
        per_class_f1: Dict[str, Optional[float]] = {}
        for t in pooled:
            tp, fp, fn = pooled[t]
            per_class_f1[t] = _binary_f1(tp, fp, fn)
        for t in ("stat_block", "table"):
            if t in pooled:
                tp, _, fn = pooled[t]
                critical[t] = (tp / (tp + fn)) if (tp + fn) else 1.0
            else:
                critical[t] = None  # class absent from this corpus slice
        out["critical_recall"] = {k: (round(v, 6) if v is not None else None)
                                  for k, v in critical.items()}
        out["per_class_f1"] = {k: (round(v, 6) if v is not None else None)
                               for k, v in sorted(per_class_f1.items())}
        out["total_gt_regions"] = sum(c["gt_regions"] for c in components)
        out["total_pred_regions"] = sum(c["pred_regions"] for c in components)
    elif stage == "tabular_extraction":
        out["header_exact_match"] = sum(c["header_exact"] for c in components) / n
        out["cell_token_f1"] = sum(c["cell_token_f1"] for c in components) / n
        out["row_count_accuracy"] = sum(c["row_count_exact"] for c in components) / n
    elif stage == "ocr_extraction":
        out["token_f1"] = sum(c["token_f1"] for c in components) / n
        out["abbreviation_recall"] = sum(c["abbreviation_recall"] for c in components) / n
    elif stage == "content_break_detect":
        out["break_heading_type_f1"] = sum(c["break_heading_type_f1"] for c in components) / n
        out["magazine_jump_exact"] = sum(c["magazine_jump_exact"] for c in components) / n
        out["break_precision"] = sum(c["break_precision"] for c in components) / n
        out["break_recall"] = sum(c["break_recall"] for c in components) / n
    else:
        raise ValueError(f"unknown stage: {stage}")

    weights = STAGE_WEIGHTS[stage]
    composite = 0.0
    for key, w in weights.items():
        val = out.get(key)
        composite += w * (val if isinstance(val, (int, float)) else 0.0)
    return {"records": n,
            "components": {k: (round(v, 6) if isinstance(v, float) else v)
                           for k, v in out.items()},
            "weights": weights,
            "composite": round(composite, 6)}


# ──────────────────────────────────────────────────────────────────────────────
# JSONL loading / record alignment
# ──────────────────────────────────────────────────────────────────────────────

def iter_jsonl(path: str) -> Iterable[Tuple[int, Optional[Dict[str, Any]], str]]:
    """Yield (line_no, record_or_None, raw_line) for each non-blank line."""
    with open(path, "r", encoding="utf-8") as fh:
        for line_no, line in enumerate(fh, 1):
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
                yield line_no, (rec if isinstance(rec, dict) else None), line
            except json.JSONDecodeError:
                yield line_no, None, line


def record_key(rec: Dict[str, Any]) -> Tuple:
    """Alignment key: (documentId, pageId, regionSequence). Unique per stage file;
    `stage` is intentionally NOT part of the key so prediction dumps that echo
    only page coordinates still align."""
    md = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
    return (md.get("documentId"), md.get("pageId"), md.get("regionSequence"))


def record_split(rec: Dict[str, Any]) -> str:
    """Untagged records default to 'train' (runner.ts exporter convention)."""
    md = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
    return str(md.get("split") or "train")


def _pred_payload(rec: Dict[str, Any]) -> Optional[str]:
    """Assistant JSON from either ChatML form or {prediction|output|completion}."""
    for field in ("prediction", "output", "completion"):
        if isinstance(rec.get(field), (str, dict)):
            return rec[field] if isinstance(rec[field], str) else json.dumps(rec[field])
    return assistant_content(rec)


def load_stage_pairs(stage: str, gt_path: str, pred_path: str,
                     split: Optional[str] = None
                     ) -> Tuple[List[Tuple[Optional[Dict[str, Any]],
                                            Optional[Dict[str, Any]], Dict]],
                                Dict[str, Any]]:
    """Align GT and prediction records → [(gt_obj|None, pred_obj|None, info)]."""
    stats: Dict[str, Any] = {"gt_parse_failures": [], "pred_parse_failures": [],
                             "gt_stage_mismatches": 0, "missing_predictions": [],
                             "extra_predictions": 0, "split_filtered": 0}
    gt_by_key: Dict[Tuple, Dict[str, Any]] = {}
    gt_order: List[Tuple] = []
    occurrence: Counter = Counter()
    for line_no, rec, _raw in iter_jsonl(gt_path):
        if rec is None:
            stats["gt_parse_failures"].append(line_no)
            continue
        if split is not None and record_split(rec) != split:
            stats["split_filtered"] += 1
            continue
        md = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
        if md.get("stage") and md.get("stage") != stage:
            stats["gt_stage_mismatches"] += 1
            continue
        base = record_key(rec)
        occurrence[base] += 1
        key = base + (occurrence[base] - 1,)
        gt_by_key[key] = {"rec": rec, "line": line_no}
        gt_order.append(key)

    pred_by_key: Dict[Tuple, Dict[str, Any]] = {}
    pred_order: List[Tuple] = []
    p_occ: Counter = Counter()
    p_raw_ordered: List[Dict[str, Any]] = []
    for line_no, rec, _raw in iter_jsonl(pred_path):
        if rec is None:
            stats["pred_parse_failures"].append(line_no)
            continue
        p_raw_ordered.append({"rec": rec, "line": line_no})
        base = record_key(rec)
        if all(v is None for v in base):
            continue  # positional-only record; aligned by order below
        p_occ[base] += 1
        key = base + (p_occ[base] - 1,)
        pred_by_key[key] = {"rec": rec, "line": line_no}
        pred_order.append(key)

    keyed_gt = all(k[:3] != (None, None, None) for k in gt_order)
    pairs: List[Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]], Dict]] = []
    for pos, key in enumerate(gt_order):
        ginfo = gt_by_key[key]
        pinfo = pred_by_key.get(key)
        if pinfo is None and not keyed_gt and pos < len(p_raw_ordered):
            pinfo = p_raw_ordered[pos]  # positional fallback (untagged predictions)
        info = {"gt_line": ginfo["line"], "key": list(key)}
        gt_obj = extract_json_object(assistant_content(ginfo["rec"]))
        info["gt_json_invalid"] = gt_obj is None
        if pinfo is None:
            info["missing_prediction"] = True
            stats["missing_predictions"].append(ginfo["line"])
            pairs.append((gt_obj, None, info))
            continue
        info["pred_line"] = pinfo["line"]
        pr_obj = extract_json_object(_pred_payload(pinfo["rec"]))
        info["pred_json_invalid"] = pr_obj is None
        pairs.append((gt_obj, pr_obj, info))

    stats["extra_predictions"] = sum(1 for k in pred_order if k not in gt_by_key)
    return pairs, stats


def evaluate(stage: str, gt_path: str, pred_path: str,
             split: Optional[str] = None, match: str = "hungarian",
             iou_floor: float = DEFAULT_MATCH_IOU_FLOOR,
             verbose: bool = False) -> Dict[str, Any]:
    """Full corpus evaluation for one stage. Deterministic report dict."""
    if stage not in STAGE_SCORERS:
        raise ValueError(f"unknown stage {stage!r}; expected one of {STAGES}")
    pairs, stats = load_stage_pairs(stage, gt_path, pred_path, split=split)
    scorer = STAGE_SCORERS[stage]

    def score_one(pred_obj: Dict[str, Any], gt_obj: Dict[str, Any]) -> Dict[str, Any]:
        if stage == "bbox_detection":
            return scorer(pred_obj, gt_obj, match=match, iou_floor=iou_floor)  # type: ignore[call-arg]
        return scorer(pred_obj, gt_obj)

    components: List[Dict[str, Any]] = []
    details: List[Dict[str, Any]] = []
    invalid_gt = 0
    zeroed_pred = 0
    for gt_obj, pr_obj, info in pairs:
        if gt_obj is None or info.get("gt_json_invalid"):
            # Unparseable ground truth: excluded from scoring, reported separately.
            invalid_gt += 1
            if verbose:
                details.append({**info, "skipped": "invalid_gt"})
            continue
        if pr_obj is None or info.get("pred_json_invalid") \
                or info.get("missing_prediction"):
            # Missing / unparseable prediction → real GT vs empty prediction (zeros).
            zeroed_pred += 1
            pr_obj = {}
        comp = score_one(pr_obj, gt_obj)
        components.append(comp)
        if verbose:
            details.append({k: v for k, v in info.items()} |
                           {"components": {kk: vv for kk, vv in comp.items()
                                           if kk not in ("iou_by_class",
                                                        "class_counters")}})
    alignment = {k: (v[:50] if isinstance(v, list) else v) for k, v in stats.items()}
    alignment_counts = {k: (len(v) if isinstance(v, list) else v)
                        for k, v in stats.items()}
    report = {"stage": stage, "match": match if stage == "bbox_detection" else None,
              "split_filter": split,
              "skipped_invalid_gt": invalid_gt,
              "zero_scored_predictions": zeroed_pred,
              "alignment": alignment, "alignment_counts": alignment_counts,
              **aggregate_stage(stage, components)}
    if verbose:
        report["per_record"] = details
    return report


# ──────────────────────────────────────────────────────────────────────────────
# CLI
# ──────────────────────────────────────────────────────────────────────────────

def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(
        prog="evaluate_stage.py",
        description="Deterministic composite metrics for Kodex OCR pipeline "
                    "stage specialist models (predicted vs ground-truth JSONL).")
    ap.add_argument("--stage", required=True, choices=STAGES)
    ap.add_argument("--gt-jsonl", required=True,
                    help="Ground-truth ChatML JSONL from exportCorpusStageJsonl / "
                         "exportStageDatasetAsJsonl")
    ap.add_argument("--pred-jsonl", required=True,
                    help="Model predictions: same ChatML format (assistant message = "
                         "prediction), or lines with a 'prediction'/'output' field. "
                         "metadata keys align records; untagged files align by order.")
    ap.add_argument("--split", choices=("train", "val", "test"), default=None,
                    help="Only evaluate GT records tagged with this datasetSplit "
                         "(untagged = 'train'). Use the locked 'test' golden split "
                         "for promotion gating.")
    ap.add_argument("--match", choices=("hungarian", "greedy"), default="hungarian",
                    help="bbox_detection region matching strategy (default hungarian)")
    ap.add_argument("--match-iou-floor", type=float, default=DEFAULT_MATCH_IOU_FLOOR,
                    help="Minimum IoU for a region pair to count as matched "
                         f"(default {DEFAULT_MATCH_IOU_FLOOR})")
    ap.add_argument("--json-report", metavar="PATH",
                    help="Also write the full report JSON to this file")
    ap.add_argument("--verbose", action="store_true",
                    help="Include per-record component details")
    args = ap.parse_args(argv)

    try:
        report = evaluate(args.stage, args.gt_jsonl, args.pred_jsonl,
                          split=args.split, match=args.match,
                          iou_floor=args.match_iou_floor, verbose=args.verbose)
    except FileNotFoundError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.json_report:
        with open(args.json_report, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
