#!/usr/bin/env python3
"""Unit tests for the deterministic stage composite metrics in evaluate_stage.py
(and the dataset validator in train_stage_lora.py).

Run from the repo root:
    python -m unittest scripts/tuning/test_evaluate_stage.py
"""

from __future__ import annotations

import base64
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import evaluate_stage as ev  # noqa: E402
import train_stage_lora as tr  # noqa: E402


def close(a: float, b: float, tol: float = 1e-9) -> bool:
    return abs(a - b) <= tol


# 1×1 transparent PNG, valid image header, for data-URL tests.
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk"
    "YMBfDwIA/gDJTsGcAAAAAElFTkSuQmCC")
TINY_PNG_B64 = base64.b64encode(TINY_PNG).decode()
TINY_PNG_URL = f"data:image/png;base64,{TINY_PNG_B64}"


def chatml(stage: str, target: dict, doc: int = 1, page: int = 1,
           region: int | None = None, split: str = "test",
           with_image: bool = False) -> dict:
    user: object = (
        [{"type": "image", "image": TINY_PNG_URL},
         {"type": "text", "text": "do the thing"}]
        if with_image else "structured text input")
    md = {"documentId": doc, "pageId": page, "pageNumber": page,
          "stage": stage, "split": split}
    if region is not None:
        md["regionSequence"] = region
    return {"messages": [
        {"role": "system", "content": f"<{stage} prompt>"},
        {"role": "user", "content": user},
        {"role": "assistant", "content": json.dumps(target)},
    ], "metadata": md}


# ──────────────────────────────────────────────────────────────────────────────


class TestJsonExtraction(unittest.TestCase):
    def test_plain(self):
        self.assertEqual(ev.extract_json_object('{"a": 1}'), {"a": 1})

    def test_markdown_fence(self):
        self.assertEqual(ev.extract_json_object('```json\n{"a": 1}\n```'), {"a": 1})

    def test_think_and_chatter(self):
        s = '<think>reasoning here with {braces} in it</think> Here you go: {"a": {"b": 2}} Thanks!'
        self.assertEqual(ev.extract_json_object(s), {"a": {"b": 2}})

    def test_trailing_comma_recovery(self):
        self.assertEqual(ev.extract_json_object('{"a": 1, "b": [2, 3,],}'),
                         {"a": 1, "b": [2, 3]})

    def test_none_cases(self):
        self.assertIsNone(ev.extract_json_object("no json here"))
        self.assertIsNone(ev.extract_json_object('{"unbalanced": 1'))
        self.assertIsNone(ev.extract_json_object("[1, 2]"))
        self.assertIsNone(ev.extract_json_object(None))


class TestTokenMetrics(unittest.TestCase):
    def test_tokenize_casefold(self):
        self.assertEqual(ev.tokenize("AC 15, HP 7 (2d6)!"),
                         ["ac", "15", "hp", "7", "2d6"])

    def test_multiset_f1_exact(self):
        self.assertTrue(close(ev.multiset_f1(["a", "b"], ["b", "a"]), 1.0))

    def test_multiset_f1_partial(self):
        # gt {a,b}, pred {b,c} → tp=1, F1 = 2/(4) = 0.5
        self.assertTrue(close(ev.multiset_f1(["a", "b"], ["b", "c"]), 0.5))

    def test_multiset_f1_empties(self):
        self.assertTrue(close(ev.multiset_f1([], []), 1.0))
        self.assertEqual(ev.multiset_f1(["a"], []), 0.0)
        self.assertEqual(ev.multiset_f1([], ["a"]), 0.0)

    def test_abbrev_counter(self):
        c = ev.count_canonical_abbrevs("AC 15, HP 7 (2d6). Uses a d20 test; DC 12. DEX and dex both.")
        self.assertEqual(c["ac"], 1)
        self.assertEqual(c["hp"], 1)
        self.assertEqual(c["dc"], 1)
        self.assertEqual(c["dex"], 2)          # case-insensitive standalone tokens
        self.assertEqual(c["d6"], 1)           # "2d6" normalises to dice token d6
        self.assertEqual(c["d20"], 1)

    def test_abbrev_not_substring(self):
        # "achaos"/"add" must not produce AC / CHA false positives.
        c = ev.count_canonical_abbrevs("The chaos adder acts.")
        self.assertNotIn("ac", c)
        self.assertNotIn("cha", c)

    def test_abbreviation_recall(self):
        gt = "AC 15, HP 7 (2d6), DC 12"
        pred = "AC 15, HP 7, DC 12"   # dice missing
        # gt multiset: ac hp d6 dc (4); recovered 3
        self.assertTrue(close(ev.abbreviation_recall(gt, pred), 0.75))
        self.assertEqual(ev.abbreviation_recall("plain prose", "plain prose"), 1.0)


class TestGeometry(unittest.TestCase):
    def test_iou_identical(self):
        self.assertTrue(close(ev.iou_pct((5, 5, 10, 10), (5, 5, 10, 10)), 1.0))

    def test_iou_disjoint(self):
        self.assertEqual(ev.iou_pct((0, 0, 10, 10), (50, 50, 10, 10)), 0.0)

    def test_iou_partial(self):
        # A=(0,0,10,10) B=(5,0,10,10): inter 5*10=50, union 200-50=150 → 1/3
        self.assertTrue(close(ev.iou_pct((0, 0, 10, 10), (5, 0, 10, 10)), 1 / 3))

    def test_bbox_coercion(self):
        self.assertEqual(ev.bbox_of({"bbox": {"x": "1", "y": 2, "w": "3.5", "h": 4}}),
                         (1.0, 2.0, 3.5, 4.0))
        self.assertIsNone(ev.bbox_of({"bbox": [1, 2, 3]}))
        self.assertIsNone(ev.bbox_of({"bbox": {"x": 1}}))


class TestAssignment(unittest.TestCase):
    def test_hungarian_known_optimum(self):
        scores = [[4, 1, 3], [2, 0, 5], [3, 2, 2]]
        pairs = ev.hungarian_max_pairs(scores)
        self.assertEqual(len(pairs), 3)
        self.assertEqual(sum(s for _, _, s in pairs), 11)  # rows 0→0, 1→2, 2→1

    def test_hungarian_rectangular(self):
        scores = [[0.5, 0.9], [0.8, 0.1], [0.2, 0.7]]   # n=3 > m=2
        pairs = ev.hungarian_max_pairs(scores)
        self.assertEqual(len(pairs), 2)
        # Optimum over 2 assigned rows: rows 0 & 1 → 0.9 + 0.8.
        self.assertTrue(close(sum(s for _, _, s in pairs), 1.7))

    def test_hungarian_beats_greedy_trap(self):
        scores = [[0.90, 0.80], [0.85, 0.10]]
        # Greedy takes 0.90 first, leaving only the 0.10 pair for row 1 (total 1.0);
        # Hungarian finds the true optimum 0.80 + 0.85 = 1.65. Both matchers return
        # full assignments — the scorer's --match-iou-floor filters junk pairs.
        g = sum(s for _, _, s in ev.greedy_max_pairs(scores))
        h = sum(s for _, _, s in ev.hungarian_max_pairs(scores))
        self.assertTrue(close(g, 1.00))
        self.assertTrue(close(h, 1.65))

    def test_empty_matrices(self):
        self.assertEqual(ev.hungarian_max_pairs([]), [])
        self.assertEqual(ev.hungarian_max_pairs([[]]), [])
        self.assertEqual(ev.greedy_max_pairs([[0, 0], [0, 0]]), [])


# ──────────────────────────────────────────────────────────────────────────────
# Stage scorers
# ──────────────────────────────────────────────────────────────────────────────

GT_LAYOUT = {"layout_type": "periodical_mixed", "columns": 2, "has_table": True,
             "has_stat_block": False, "has_sidebar": True, "has_advertisement": True,
             "has_image_or_art": True, "has_list": False, "confidence": 95}


class TestLayoutScoring(unittest.TestCase):
    def test_perfect(self):
        comp = ev.score_layout_analysis(dict(GT_LAYOUT), GT_LAYOUT)
        self.assertEqual(comp["layout_type_match"], 1.0)
        self.assertEqual(comp["column_match"], 1.0)
        agg = ev.aggregate_stage("layout_analysis", [comp])
        self.assertTrue(close(agg["composite"], 1.0))

    def test_wrong_type_and_column(self):
        pred = dict(GT_LAYOUT, layout_type="body_text", columns=1)
        agg = ev.aggregate_stage("layout_analysis",
                                 [ev.score_layout_analysis(pred, GT_LAYOUT)])
        c = agg["components"]
        self.assertEqual(c["layout_type_accuracy"], 0.0)
        self.assertEqual(c["column_exact_match"], 0.0)
        self.assertEqual(c["element_flag_macro_f1"], 1.0)  # flags all agree
        # composite = 0.30 (flags only)
        self.assertTrue(close(agg["composite"], 0.30))

    def test_flag_macro_f1_corpus_level(self):
        # Two records: model misses has_table on both; perfect elsewhere.
        gt1 = dict(GT_LAYOUT)
        p1 = dict(GT_LAYOUT, has_table=False)
        gt2 = dict(GT_LAYOUT, has_table=True)
        p2 = dict(GT_LAYOUT, has_table=False)
        agg = ev.aggregate_stage("layout_analysis",
                                 [ev.score_layout_analysis(p1, gt1),
                                  ev.score_layout_analysis(p2, gt2)])
        per = agg["components"]["per_flag_f1"]
        self.assertEqual(per["has_table"], 0.0)       # 0 tp, 0 fp, 2 fn
        self.assertEqual(per["has_sidebar"], 1.0)     # both true in gt & pred
        self.assertIsNone(per["has_stat_block"])      # never positive anywhere
        # macro over flags with evidence: table(0) + sidebar(1) + adv(1) + image(1)
        self.assertTrue(close(agg["components"]["element_flag_macro_f1"], 3 / 4))

    def test_columns_string_coercion(self):
        pred = dict(GT_LAYOUT, columns="2")
        comp = ev.score_layout_analysis(pred, GT_LAYOUT)
        self.assertEqual(comp["column_match"], 1.0)


def _reg(seq, rtype, x, y, w, h):
    return {"sequence": seq, "type": rtype, "label": "",
            "bbox": {"x": x, "y": y, "w": w, "h": h}, "confidence": 90}


class TestBboxScoring(unittest.TestCase):
    def test_perfect(self):
        gt = {"regions": [_reg(1, "heading", 5, 3, 90, 7),
                          _reg(2, "stat_block", 51, 13, 44, 35)]}
        comp = ev.score_bbox_detection({"regions": [dict(r) for r in gt["regions"]]}, gt)
        agg = ev.aggregate_stage("bbox_detection", [comp])
        self.assertTrue(close(agg["composite"], 1.0))
        self.assertEqual(agg["components"]["critical_recall"]["stat_block"], 1.0)
        self.assertIsNone(agg["components"]["critical_recall"]["table"])  # absent class

    def test_shifted_box_exact_iou(self):
        gt = {"regions": [_reg(1, "paragraph", 0, 0, 10, 10)]}
        pred = {"regions": [_reg(1, "paragraph", 5, 0, 10, 10)]}
        comp = ev.score_bbox_detection(pred, gt)
        # composite = 0.6 * (1/3) + 0.4 * 1.0
        agg = ev.aggregate_stage("bbox_detection", [comp])
        self.assertTrue(close(agg["composite"], 0.6 / 3 + 0.4))

    def test_type_swap_scores_zero_f1(self):
        gt = {"regions": [_reg(1, "stat_block", 0, 0, 10, 10),
                          _reg(2, "table", 50, 50, 10, 10)]}
        pred = {"regions": [_reg(1, "table", 0, 0, 10, 10),
                            _reg(2, "stat_block", 50, 50, 10, 10)]}
        comp = ev.score_bbox_detection(pred, gt)
        agg = ev.aggregate_stage("bbox_detection", [comp])
        self.assertTrue(close(agg["components"]["bbox_macro_iou"], 1.0))
        self.assertTrue(close(agg["components"]["region_macro_f1"], 0.0))
        crit = agg["components"]["critical_recall"]
        self.assertEqual(crit["stat_block"], 0.0)
        self.assertEqual(crit["table"], 0.0)
        self.assertTrue(close(agg["composite"], 0.6))

    def test_iou_floor_drops_junk_match(self):
        gt = {"regions": [_reg(1, "paragraph", 0, 0, 10, 10)]}
        pred = {"regions": [_reg(1, "paragraph", 30, 30, 10, 10)]}  # IoU 0
        comp = ev.score_bbox_detection(pred, gt)
        agg = ev.aggregate_stage("bbox_detection", [comp])
        self.assertTrue(close(agg["composite"], 0.0))

    def test_greedy_matches_hungarian_when_clear(self):
        gt = {"regions": [_reg(1, "heading", 5, 3, 90, 7),
                          _reg(2, "paragraph", 5, 20, 40, 30),
                          _reg(3, "paragraph", 55, 20, 40, 30)]}
        pred = {"regions": [_reg(1, "heading", 6, 3, 88, 7),
                            _reg(2, "paragraph", 5, 21, 40, 29),
                            _reg(3, "paragraph", 55, 20, 40, 30)]}
        a = ev.aggregate_stage("bbox_detection",
                               [ev.score_bbox_detection(pred, gt, match="hungarian")])
        b = ev.aggregate_stage("bbox_detection",
                               [ev.score_bbox_detection(pred, gt, match="greedy")])
        self.assertEqual(a["composite"], b["composite"])

    def test_both_empty(self):
        agg = ev.aggregate_stage("bbox_detection",
                                 [ev.score_bbox_detection({"regions": []}, {"regions": []})])
        self.assertTrue(close(agg["composite"], 1.0))

    def test_unknown_type_maps_to_unknown(self):
        gt = {"regions": [_reg(1, "paragraph", 0, 0, 10, 10)]}
        pred = {"regions": [_reg(1, "figure", 0, 0, 10, 10)]}  # "figure" not in vocab
        comp = ev.score_bbox_detection(pred, gt)
        self.assertIn("unknown", comp["class_counters"])


class TestTabularScoring(unittest.TestCase):
    GT_T = {"region_sequence": 1, "table_type": "stat_block", "caption": "Goblin",
            "column_headers": ["AC", "HP", "Speed"],
            "rows": [{"AC": "15", "HP": "7 (2d6)", "Speed": "30 ft."}],
            "merged_cells": [], "footnotes": [], "confidence": 90}

    def test_perfect(self):
        agg = ev.aggregate_stage("tabular_extraction",
                                 [ev.score_tabular_extraction(json.loads(json.dumps(self.GT_T)),
                                                              self.GT_T)])
        self.assertTrue(close(agg["composite"], 1.0))

    def test_header_order_matters_cells_survive(self):
        pred = dict(self.GT_T, column_headers=["HP", "AC", "Speed"])
        agg = ev.aggregate_stage("tabular_extraction",
                                 [ev.score_tabular_extraction(pred, self.GT_T)])
        self.assertEqual(agg["components"]["header_exact_match"], 0.0)
        # same cell tokens → cell_token_f1 1.0; composite = 0.5 + 0.2 = 0.7
        self.assertTrue(close(agg["components"]["cell_token_f1"], 1.0))
        self.assertTrue(close(agg["composite"], 0.7))

    def test_missing_row(self):
        pred = dict(self.GT_T, rows=[])
        agg = ev.aggregate_stage("tabular_extraction",
                                 [ev.score_tabular_extraction(pred, self.GT_T)])
        self.assertEqual(agg["components"]["row_count_accuracy"], 0.0)
        self.assertEqual(agg["components"]["cell_token_f1"], 0.0)
        self.assertTrue(close(agg["composite"], 0.30))  # header only

    def test_case_insensitive_headers(self):
        pred = dict(self.GT_T, column_headers=["ac", "hp", "speed"])
        comp = ev.score_tabular_extraction(pred, self.GT_T)
        self.assertEqual(comp["header_exact"], 1.0)

    def test_rows_as_lists(self):
        gt = {"column_headers": ["A", "B"], "rows": [["1", "2"]]}
        pred = {"column_headers": ["A", "B"], "rows": [["1", "2"]]}
        comp = ev.score_tabular_extraction(pred, gt)
        self.assertTrue(close(comp["cell_token_f1"], 1.0))


class TestOcrScoring(unittest.TestCase):
    GT_O = {"confidence": 91, "region_sequence": 1, "regionType": "text",
            "content_blocks": [
                {"block_type": "heading", "level": 1, "text": "Goblin"},
                {"block_type": "stat_line", "text": "AC 15, HP 7 (2d6), Speed 30 ft."},
                {"block_type": "rule_term", "term": "Darkvision",
                 "definition": "60 ft. of DC 12 perception"}],
            "reading_order_verified": True}

    def test_perfect(self):
        agg = ev.aggregate_stage("ocr_extraction",
                                 [ev.score_ocr_extraction(json.loads(json.dumps(self.GT_O)),
                                                          self.GT_O)])
        self.assertTrue(close(agg["composite"], 1.0))

    def test_missing_hp_penalises_recall_not_just_tokens(self):
        pred = json.loads(json.dumps(self.GT_O))
        pred["content_blocks"][1]["text"] = "AC 15, Speed 30 ft."  # drops HP 7 (2d6)
        agg = ev.aggregate_stage("ocr_extraction",
                                 [ev.score_ocr_extraction(pred, self.GT_O)])
        c = agg["components"]
        self.assertLess(c["token_f1"], 1.0)
        # gt abbrevs: ac, hp, d6, dc → recovered ac, dc → 0.5
        self.assertTrue(close(c["abbreviation_recall"], 0.5))
        self.assertTrue(close(agg["composite"], 0.7 * c["token_f1"] + 0.3 * 0.5,
                              tol=1e-5))

    def test_legacy_flat_text_fallback(self):
        gt = {"text": "AC 15 dwarf"}
        pred = {"text": "AC 15 dwarf"}
        comp = ev.score_ocr_extraction(pred, gt)
        self.assertTrue(close(comp["token_f1"], 1.0))
        self.assertTrue(close(comp["abbreviation_recall"], 1.0))


class TestBreakScoring(unittest.TestCase):
    def _gt(self):
        return {"page_number": 40, "printed_page_label": "38",
                "structural_breaks": [
                    {"break_type": "section", "heading_text": "Bazaar of the Bizarre",
                     "author": None, "position": 1, "is_continuation_landing": True,
                     "continued_from_printed_page": "18"}],
                "continuity": {"continues_from_previous_page": False,
                               "continues_to_next_page": True,
                               "continues_to_printed_page": None,
                               "continued_from_printed_page": "18",
                               "continuation_marker_text": "Continued from page 18",
                               "mid_sentence_break_at_end": False,
                               "section_continues_from_previous_page": False},
                "confidence": 92}

    def test_perfect(self):
        agg = ev.aggregate_stage("content_break_detect",
                                 [ev.score_content_break_detect(self._gt(), self._gt())])
        self.assertTrue(close(agg["composite"], 1.0))

    def test_heading_case_and_spacing_insensitive(self):
        pred = self._gt()
        pred["structural_breaks"][0]["heading_text"] = "  BAZAAR  of the  bizarre "
        comp = ev.score_content_break_detect(pred, self._gt())
        self.assertTrue(close(comp["break_heading_type_f1"], 1.0))

    def test_break_type_mismatch(self):
        pred = self._gt()
        pred["structural_breaks"][0]["break_type"] = "chapter"
        comp = ev.score_content_break_detect(pred, self._gt())
        self.assertEqual(comp["break_heading_type_f1"], 0.0)
        # jump fields still exact → 0.4 component survives
        agg = ev.aggregate_stage("content_break_detect", [comp])
        self.assertTrue(close(agg["composite"], 0.4))

    def test_jump_page_label_int_vs_string(self):
        pred = self._gt()
        pred["continuity"]["continued_from_printed_page"] = 18  # int vs GT "18"
        comp = ev.score_content_break_detect(pred, self._gt())
        self.assertEqual(comp["magazine_jump_exact"], 1.0)

    def test_jump_page_mismatch(self):
        pred = self._gt()
        pred["continuity"]["continued_from_printed_page"] = "19"
        comp = ev.score_content_break_detect(pred, self._gt())
        self.assertEqual(comp["magazine_jump_exact"], 0.0)

    def test_empty_breaks_both_sides(self):
        gt = {"structural_breaks": [], "continuity": {}}
        pred = {"structural_breaks": [], "continuity": {}}
        comp = ev.score_content_break_detect(pred, gt)
        self.assertEqual(comp["break_heading_type_f1"], 1.0)
        self.assertEqual(comp["magazine_jump_exact"], 1.0)


# ──────────────────────────────────────────────────────────────────────────────
# End-to-end JSONL evaluation
# ──────────────────────────────────────────────────────────────────────────────

class TestEndToEnd(unittest.TestCase):
    def _write(self, dirpath: str, name: str, records) -> str:
        path = os.path.join(dirpath, name)
        with open(path, "w", encoding="utf-8") as fh:
            for r in records:
                fh.write(json.dumps(r) + "\n")
        return path

    def test_layout_stage_files_alignment_split_filter_and_missing(self):
        gt_ok = chatml("layout_analysis", GT_LAYOUT, doc=1, page=10, split="test")
        gt_val = chatml("layout_analysis", GT_LAYOUT, doc=1, page=11, split="val")
        pred = chatml("layout_analysis", dict(GT_LAYOUT, layout_type="body_text"),
                      doc=1, page=10, split="test")
        with tempfile.TemporaryDirectory() as d:
            gp = self._write(d, "gt.jsonl", [gt_ok, gt_val])
            pp = self._write(d, "pred.jsonl", [pred])
            rep = ev.evaluate("layout_analysis", gp, pp, split="test")
            self.assertEqual(rep["records"], 1)              # val row filtered out
            self.assertEqual(rep["alignment_counts"]["split_filtered"], 1)
            c = rep["components"]
            self.assertEqual(c["layout_type_accuracy"], 0.0)
            self.assertEqual(c["column_exact_match"], 1.0)
            self.assertTrue(close(rep["composite"], 0.25 + 0.30))

    def test_untagged_records_default_to_train(self):
        rec = chatml("layout_analysis", GT_LAYOUT, split="test")
        del rec["metadata"]["split"]
        with tempfile.TemporaryDirectory() as d:
            gp = self._write(d, "gt.jsonl", [rec])
            rep = ev.evaluate("layout_analysis", gp, gp, split="train")
            self.assertEqual(rep["records"], 1)   # untagged → train per convention

    def test_prediction_field_and_invalid_json_handling(self):
        gt = chatml("ocr_extraction", {"content_blocks": [{"block_type": "paragraph",
                                                           "text": "AC 15"}]},
                    doc=2, page=5)
        # Prediction as bare {"metadata": …, "prediction": "…"} with markdown fence.
        pred_rec = {"metadata": gt["metadata"],
                    "prediction": "```json\n" + json.dumps(
                        {"content_blocks": [{"block_type": "paragraph",
                                             "text": "AC 15"}]}) + "\n```"}
        # Second GT record whose prediction is un-parseable → zero-scored, not skipped.
        gt2 = chatml("ocr_extraction", {"content_blocks": [{"block_type": "paragraph",
                                                            "text": "HP 7"}]},
                     doc=2, page=6)
        pred2 = {"metadata": gt2["metadata"], "prediction": "I cannot answer."}
        with tempfile.TemporaryDirectory() as d:
            gp = self._write(d, "gt.jsonl", [gt, gt2])
            pp = self._write(d, "pred.jsonl", [pred_rec, pred2])
            rep = ev.evaluate("ocr_extraction", gp, pp)
            self.assertEqual(rep["records"], 2)
            self.assertEqual(rep["zero_scored_predictions"], 1)
            # record 1 perfect, record 2 zero → composite 0.5 of the per-record mean
            self.assertTrue(close(rep["composite"], 0.5))

    def test_tabular_region_sequence_alignment(self):
        t1 = {"column_headers": ["A"], "rows": [{"A": "1"}], "table_type": "other"}
        t2 = {"column_headers": ["B"], "rows": [{"B": "2"}], "table_type": "other"}
        gt1 = chatml("tabular_extraction", t1, doc=3, page=7, region=1)
        gt2 = chatml("tabular_extraction", t2, doc=3, page=7, region=2)
        # Prediction file lists region 2 FIRST — keys must keep them apart.
        p2 = chatml("tabular_extraction", dict(t2), doc=3, page=7, region=2)
        p1 = chatml("tabular_extraction", {"column_headers": ["WRONG"], "rows": []},
                    doc=3, page=7, region=1)
        with tempfile.TemporaryDirectory() as d:
            gp = self._write(d, "gt.jsonl", [gt1, gt2])
            pp = self._write(d, "pred.jsonl", [p2, p1])
            rep = ev.evaluate("tabular_extraction", gp, pp)
            self.assertEqual(rep["alignment_counts"]["missing_predictions"], 0)
            self.assertEqual(rep["records"], 2)
            # one perfect, one all-wrong → header 0.5, cells 0.5, rows 0.5
            c = rep["components"]
            self.assertTrue(close(c["header_exact_match"], 0.5))
            self.assertTrue(close(rep["composite"], 0.5))

    def test_positional_fallback_for_unkeyed_predictions(self):
        gt = chatml("content_break_detect",
                    {"structural_breaks": [], "continuity": {}}, doc=9, page=1)
        pred_bare = {"messages": [{"role": "assistant",
                                   "content": json.dumps(
                                       {"structural_breaks": [], "continuity": {}})}]}
        with tempfile.TemporaryDirectory() as d:
            gp = self._write(d, "gt.jsonl", [gt])
            pp = self._write(d, "pred.jsonl", [pred_bare])
            rep = ev.evaluate("content_break_detect", gp, pp)
            self.assertEqual(rep["records"], 1)
            self.assertTrue(close(rep["composite"], 1.0))

    def test_bbox_end_to_end(self):
        gt = {"regions": [_reg(1, "table", 0, 0, 10, 10)]}
        rec_gt = chatml("bbox_detection", gt, doc=4, page=4)
        rec_pr = chatml("bbox_detection",
                        {"regions": [_reg(1, "table", 0, 0, 10, 5)]}, doc=4, page=4)
        with tempfile.TemporaryDirectory() as d:
            gp = self._write(d, "gt.jsonl", [rec_gt])
            pp = self._write(d, "pred.jsonl", [rec_pr])
            rep = ev.evaluate("bbox_detection", gp, pp)
            # IoU (10*10 ∩ 10*5)/(100+50-50) = 0.5
            self.assertTrue(close(rep["components"]["bbox_macro_iou"], 0.5, tol=1e-6))
            self.assertTrue(close(rep["components"]["region_macro_f1"], 1.0))
            self.assertTrue(close(rep["composite"], 0.6 * 0.5 + 0.4, tol=1e-6))


# ──────────────────────────────────────────────────────────────────────────────
# Trainer dry-run / dataset validation (no GPU, no unsloth needed)
# ──────────────────────────────────────────────────────────────────────────────

class TestDatasetValidation(unittest.TestCase):
    def test_valid_bbox_dataset(self):
        rec = chatml("bbox_detection",
                     {"regions": [_reg(1, "stat_block", 5, 5, 50, 40)]},
                     with_image=True, split="train")
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "ds.jsonl")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(rec) + "\n")
            rep = tr.validate_jsonl(p, "bbox_detection")
            self.assertEqual(rep.errors, [])
            self.assertEqual(rep.valid_records, 1)
            self.assertEqual(rep.images_checked, 1)

    def test_detects_bad_region_type_and_image(self):
        # Record A: valid image but region type outside the 17-class vocabulary.
        rec_a = chatml("bbox_detection",
                       {"regions": [{"sequence": 1, "type": "figure",
                                     "bbox": {"x": 0, "y": 0, "w": 10, "h": 10}}]},
                       with_image=True, page=1)
        # Record B: malformed base64 image (schema never reached).
        rec_b = chatml("bbox_detection",
                       {"regions": [_reg(1, "table", 0, 0, 10, 10)]},
                       with_image=True, page=2)
        rec_b["messages"][1]["content"][0]["image"] = \
            "data:image/png;base64!!!not-b64!!!"
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "ds.jsonl")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(rec_a) + "\n" + json.dumps(rec_b) + "\n")
            rep = tr.validate_jsonl(p, "bbox_detection")
            self.assertTrue(any("figure" in e for e in rep.errors))
            self.assertTrue(any("image data URL invalid" in e for e in rep.errors))
            self.assertEqual(rep.valid_records, 0)

    def test_text_stage_tolerates_string_user_content(self):
        rec = chatml("content_break_detect",
                     {"page_number": 1, "structural_breaks": [],
                      "continuity": {"continues_from_previous_page": False,
                                     "continues_to_next_page": False,
                                     "continues_to_printed_page": None,
                                     "continued_from_printed_page": None,
                                     "continuation_marker_text": None,
                                     "mid_sentence_break_at_end": False,
                                     "section_continues_from_previous_page": False}},
                     with_image=False)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "ds.jsonl")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(rec) + "\n")
            rep = tr.validate_jsonl(p, "content_break_detect")
            self.assertEqual(rep.errors, [])
            self.assertEqual(rep.valid_records, 1)

    def test_vision_stage_requires_image(self):
        rec = chatml("layout_analysis", GT_LAYOUT, with_image=False)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "ds.jsonl")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(rec) + "\n")
            rep = tr.validate_jsonl(p, "layout_analysis")
            self.assertTrue(any("no image part" in e for e in rep.errors))

    def test_stage_mismatch_rejected(self):
        rec = chatml("bbox_detection", {"regions": []}, with_image=True)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "ds.jsonl")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(rec) + "\n")
            rep = tr.validate_jsonl(p, "layout_analysis")
            self.assertEqual(rep.stage_mismatches, 1)

    def test_image_data_url_magic_check(self):
        self.assertIsNone(tr.validate_image_data_url(TINY_PNG_URL))
        bad = "data:image/png;base64," + base64.b64encode(b"not an image at all").decode()
        self.assertIn("image header", tr.validate_image_data_url(bad))
        self.assertIn("base64", tr.validate_image_data_url("data:image/png;base64,@@@"))
        self.assertIsNotNone(tr.validate_image_data_url("http://example.com/x.png"))

    def test_response_mask_markers_selection(self):
        i, r = tr.response_mask_parts("Qwen/Qwen2.5-VL-7B-Instruct", None, None)
        self.assertEqual(i, "<|im_start|>user\n")
        self.assertEqual(r, "<|im_start|>assistant\n")
        i, r = tr.response_mask_parts("google/gemma-4-12b-it", None, None)
        self.assertEqual(i, "<start_of_turn>user\n")
        self.assertEqual(r, "<start_of_turn>model\n")
        i, r = tr.response_mask_parts("whatever", "A", "B")
        self.assertEqual((i, r), ("A", "B"))

    def test_stage_config_defaults_match_card(self):
        self.assertEqual(tr.STAGE_CONFIGS["bbox_detection"].lora_r, 32)
        self.assertEqual(tr.STAGE_CONFIGS["bbox_detection"].lora_alpha, 64)
        self.assertFalse(tr.STAGE_CONFIGS["ocr_extraction"].finetune_vision_layers)
        self.assertTrue(tr.STAGE_CONFIGS["tabular_extraction"].finetune_vision_layers)
        self.assertEqual(tr.STAGE_CONFIGS["content_break_detect"].architecture,
                         "FastLanguageModel")
        self.assertEqual(tr.STAGE_CONFIGS["layout_analysis"].lora_r, 16)

    def test_train_cli_help_and_required_args(self):
        ap = tr.build_arg_parser()
        with self.assertRaises(SystemExit) as ctx:
            ap.parse_args(["--help"])
        self.assertEqual(ctx.exception.code, 0)
        ns = ap.parse_args(["--stage", "ocr_extraction",
                            "--train-jsonl", "x.jsonl", "--dry-run"])
        self.assertIsNone(ns.base_model)  # resolved later from stage config


class TestCompositeWeightsContract(unittest.TestCase):
    def test_bbox_weights_are_card_mandated(self):
        self.assertEqual(ev.STAGE_WEIGHTS["bbox_detection"],
                         {"bbox_macro_iou": 0.60, "region_macro_f1": 0.40})

    def test_every_stage_has_scorer_and_weights(self):
        for s in ev.STAGES:
            self.assertIn(s, ev.STAGE_SCORERS)
            self.assertIn(s, ev.STAGE_WEIGHTS)
            self.assertTrue(close(sum(ev.STAGE_WEIGHTS[s].values()), 1.0))


if __name__ == "__main__":
    unittest.main(verbosity=2)
