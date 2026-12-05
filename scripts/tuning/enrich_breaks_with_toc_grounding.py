#!/usr/bin/env python3
"""Build the 15-Page Front-Matter Master TOC & Full-Document Heading Skeleton
for all ingested documents (`data/datasets/master_toc_skeletons.json`) and
enrich `data/datasets/content_break_detect_{train,val,test}.jsonl` with
deterministic Master TOC & Document Skeleton Grounding.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

FRONT_MATTER_TOC_MAX_PAGES = 15

CHAPTER_PAT = re.compile(
    r"^(?:chapter|part|book|module|adventure|act|episode)\b|\b(?:table of contents|character abilities|character classes|spell[s]?|psionics|combat|experience|treasure|monsters|encounters|magic items)\b",
    re.I,
)
APPENDIX_PAT = re.compile(r"^appendix\b", re.I)
TRAILING_PAGE_RE = re.compile(
    r"^([A-Za-z][A-Za-z0-9\s,'\":;&/()-]{2,75}?)\s*(?:[.·•…\s-]{2,}|\s+)(\d{1,3}|[ivxlcdm]{1,6})$",
    re.I,
)
LEADING_PAGE_RE = re.compile(r"^(\d{1,3})\s+([A-Za-z][A-Za-z0-9\s,'\":;&/()-]{3,75})$")
NOISE_TOC_RE = re.compile(r"\b(?:d4|d6|d8|d10|d12|d20|d100|ac|hp|thac0|xp)\b", re.I)


def norm_heading_key(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(s).lower()).strip()


def infer_break_level(
    text: str,
    block_type: str = "heading",
    level_hint: Optional[int] = None,
    bbox_h: Optional[float] = None,
    matched_toc_level: Optional[str] = None,
) -> str:
    clean = text.strip()
    if APPENDIX_PAT.search(clean):
        return "appendix"
    if matched_toc_level:
        return matched_toc_level
    if re.match(r"^(?:chapter|part|book)\s+[0-9ivxlcdm]+", clean, re.I):
        return "chapter"
    if block_type == "subheading":
        return "subsection"
    if level_hint is not None and level_hint >= 3:
        return "subsection"
    if bbox_h is not None and bbox_h >= 3.2 and clean == clean.upper():
        return "chapter"
    if level_hint == 1 and CHAPTER_PAT.search(clean):
        return "chapter"
    return "section"


def main() -> int:
    ds_dir = Path("data/datasets")

    # 1. Collect per-page OCR blocks, BBox regions, and break records across all splits
    ocr_by_doc_page: Dict[Tuple[int, int], Dict[str, Any]] = {}
    bbox_by_doc_page: Dict[Tuple[int, int], List[Dict[str, Any]]] = {}
    cb_by_doc_page: Dict[Tuple[int, int], Dict[str, Any]] = {}
    doc_titles: Dict[int, Tuple[str, str]] = {}

    for sp in ("train", "val", "test"):
        for line in (ds_dir / f"ocr_extraction_{sp}.jsonl").read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            md = r.get("metadata", {})
            did, pnum = int(md.get("documentId", 0)), int(md.get("pageNumber", 0))
            ocr_by_doc_page[(did, pnum)] = json.loads(r["messages"][-1]["content"])

        for line in (ds_dir / f"bbox_detection_{sp}.jsonl").read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            md = r.get("metadata", {})
            did, pnum = int(md.get("documentId", 0)), int(md.get("pageNumber", 0))
            bbox_by_doc_page[(did, pnum)] = json.loads(r["messages"][-1]["content"]).get("regions", [])

        for line in (ds_dir / f"content_break_detect_{sp}.jsonl").read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            md = r.get("metadata", {})
            did, pnum = int(md.get("documentId", 0)), int(md.get("pageNumber", 0))
            cb_by_doc_page[(did, pnum)] = r
            u_txt = str(r["messages"][1]["content"])
            m_doc = re.match(r"Document:\s*(.+?)\s*\(type:\s*([^)]+)\)", u_txt)
            if m_doc and did not in doc_titles:
                doc_titles[did] = (m_doc.group(1).strip(), m_doc.group(2).strip())

    # 2. Build 15-page Front-Matter TOC + Full-Document Heading Skeleton per document
    all_doc_ids = sorted({did for (did, _) in cb_by_doc_page.keys() if did > 0})
    master_skeletons: Dict[int, Dict[str, Any]] = {}

    for did in all_doc_ids:
        d_title, d_type = doc_titles.get(did, (f"Document {did}", "unknown"))
        doc_pages = sorted({pnum for (d, pnum) in cb_by_doc_page.keys() if d == did})

        # Scan pages 1..15 for Front-Matter TOC entries
        toc_entries: List[Dict[str, Any]] = []
        seen_toc = set()
        for pnum in doc_pages:
            if pnum > FRONT_MATTER_TOC_MAX_PAGES:
                break
            cb_rec = cb_by_doc_page.get((did, pnum))
            ocr_ast = ocr_by_doc_page.get((did, pnum), {})
            cand_lines: List[str] = []
            if cb_rec:
                cand_lines.extend(str(cb_rec["messages"][1]["content"]).splitlines())
            for b in ocr_ast.get("content_blocks", []):
                if isinstance(b, dict) and b.get("text"):
                    cand_lines.extend(str(b["text"]).splitlines())

            for raw_l in cand_lines:
                line = raw_l.strip()
                if len(line) < 4 or len(line) > 110:
                    continue
                title = page_target = None
                m1 = TRAILING_PAGE_RE.match(line)
                if m1:
                    title = re.sub(r"[.·•…-]+$", "", m1.group(1)).strip()
                    page_target = m1.group(2).strip()
                else:
                    m2 = LEADING_PAGE_RE.match(line)
                    if m2:
                        page_target = m2.group(1).strip()
                        title = m2.group(2).strip()
                if not title or len(title) < 3:
                    continue
                norm = norm_heading_key(title)
                if len(norm) < 3 or norm.isdigit() or NOISE_TOC_RE.search(norm):
                    continue
                dkey = f"{norm}@{page_target}"
                if dkey in seen_toc:
                    continue
                seen_toc.add(dkey)
                lvl = "appendix" if APPENDIX_PAT.search(title) else ("chapter" if CHAPTER_PAT.search(title) or title.isupper() else "section")
                toc_entries.append({
                    "title": title,
                    "normalizedTitle": norm,
                    "targetPrintedPage": page_target,
                    "sourcePdfPage": pnum,
                    "inferredLevel": lvl,
                })

        toc_by_norm = {e["normalizedTitle"]: e for e in toc_entries}

        # Build per-page heading skeleton across the full document
        page_nodes: Dict[int, Dict[str, Any]] = {}
        running_chapter: Optional[str] = None
        running_section: Optional[str] = None

        for pnum in doc_pages:
            cb_rec = cb_by_doc_page.get((did, pnum))
            cb_ast = json.loads(cb_rec["messages"][-1]["content"]) if cb_rec else {}
            printed_lbl = cb_ast.get("printed_page_label")
            ocr_ast = ocr_by_doc_page.get((did, pnum), {})
            regs = bbox_by_doc_page.get((did, pnum), [])
            h_regs = [r for r in regs if str(r.get("type", "")).lower() in ("heading", "subheading")]

            headings: List[Dict[str, Any]] = []
            h_idx = 0
            for b in ocr_ast.get("content_blocks", []):
                if not isinstance(b, dict):
                    continue
                bt = str(b.get("block_type", "")).lower().strip()
                if bt not in ("heading", "subheading"):
                    continue
                txt = str(b.get("text") or b.get("content") or "").strip()
                if not txt:
                    continue
                norm = norm_heading_key(txt)
                matched_toc = toc_by_norm.get(norm)
                reg = h_regs[h_idx] if h_idx < len(h_regs) else None
                h_idx += 1
                bh = float(reg["bbox"]["h"]) if reg and isinstance(reg.get("bbox"), dict) and reg["bbox"].get("h") is not None else None
                lvl_hint = int(b["level"]) if b.get("level") is not None else None
                btype = infer_break_level(
                    txt,
                    block_type=bt,
                    level_hint=lvl_hint,
                    bbox_h=bh,
                    matched_toc_level=matched_toc["inferredLevel"] if matched_toc else None,
                )
                headings.append({
                    "text": txt,
                    "normalizedText": norm,
                    "blockType": bt,
                    "bboxHeightPct": bh,
                    "inferredBreakType": btype,
                    "matchedFromFrontMatterToc": matched_toc is not None,
                })

            page_nodes[pnum] = {
                "pageNumber": pnum,
                "printedPageLabel": printed_lbl,
                "headings": headings,
                "activeChapterBeforePage": running_chapter,
                "activeSectionBeforePage": running_section,
            }
            for h in headings:
                if h["inferredBreakType"] in ("chapter", "appendix"):
                    running_chapter = h["text"]
                    running_section = None
                elif h["inferredBreakType"] == "section":
                    running_section = h["text"]

        master_skeletons[did] = {
            "documentId": did,
            "documentTitle": d_title,
            "documentType": d_type,
            "frontMatterScanPages": FRONT_MATTER_TOC_MAX_PAGES,
            "frontMatterTocEntries": toc_entries,
            "pages": page_nodes,
        }
        print(
            f"[toc-skeleton] doc_{did} ({d_title}): {len(doc_pages)} pages, "
            f"{len(toc_entries)} front-matter (1..15) TOC entries, "
            f"{sum(len(n['headings']) for n in page_nodes.values())} skeleton headings"
        )

    (ds_dir / "master_toc_skeletons.json").write_text(
        json.dumps(master_skeletons, indent=2, ensure_ascii=False), encoding="utf-8"
    )

    # 3. Enrich content_break_detect_{train,val,test}.jsonl with the Master TOC Grounding block
    MARKER = "--- MASTER TOC & DOCUMENT SKELETON GROUNDING"
    for sp in ("train", "val", "test"):
        p_in = ds_dir / f"content_break_detect_{sp}.jsonl"
        rows = [json.loads(l) for l in p_in.read_text(encoding="utf-8").splitlines() if l.strip()]
        enriched = 0
        for r in rows:
            md = r.get("metadata", {})
            did, pnum = int(md.get("documentId", 0)), int(md.get("pageNumber", 0))
            skel = master_skeletons.get(did)
            if not skel:
                continue
            u_txt = str(r["messages"][1]["content"])
            if MARKER in u_txt:
                # Strip previous grounding block before replacing
                u_txt = re.sub(
                    r"\n*--- MASTER TOC & DOCUMENT SKELETON GROUNDING.*?--- END MASTER TOC GROUNDING ---\n*",
                    "\n\n",
                    u_txt,
                    flags=re.S,
                )
            node = skel["pages"].get(pnum, {})
            printed_lbl = node.get("printedPageLabel") or str(pnum)
            page_toc = [
                e
                for e in skel["frontMatterTocEntries"]
                if e.get("targetPrintedPage") == str(printed_lbl)
                or any(h["normalizedText"] == e["normalizedTitle"] for h in node.get("headings", []))
            ]
            neighbor_lines = []
            for np_num in range(max(1, pnum - 2), pnum + 2):
                n_node = skel["pages"].get(np_num)
                if not n_node or not n_node.get("headings"):
                    continue
                h_sum = "; ".join(f'[{h["inferredBreakType"]}] "{h["text"]}"' for h in n_node["headings"][:5])
                prefix = ">>> CURRENT PAGE" if np_num == pnum else f"Page {np_num}"
                neighbor_lines.append(f"  {prefix} (printed={n_node.get('printedPageLabel') or np_num}): {h_sum}")

            g_lines = [
                f"--- MASTER TOC & DOCUMENT SKELETON GROUNDING (FRONT-MATTER {FRONT_MATTER_TOC_MAX_PAGES}-PAGE SCAN) ---",
                f'Active Breadcrumb Entering Page {pnum}: chapter={json.dumps(node.get("activeChapterBeforePage"))} | section={json.dumps(node.get("activeSectionBeforePage"))}',
            ]
            if page_toc:
                g_lines.append(
                    f"Front-Matter TOC Matches for Page {pnum}: "
                    + ", ".join(f'"{e["title"]}" ({e["inferredLevel"]}, p.{e.get("targetPrintedPage")})' for e in page_toc[:6])
                )
            if neighbor_lines:
                g_lines.append("Document Heading Skeleton Window (Pages N-2..N+1):")
                g_lines.extend(neighbor_lines)
            g_lines.append("--- END MASTER TOC GROUNDING ---")
            grounding_block = "\n".join(g_lines)

            # Insert grounding block right after first header line
            first_nl = u_txt.find("\n")
            if first_nl > 0:
                r["messages"][1]["content"] = u_txt[:first_nl] + "\n\n" + grounding_block + "\n" + u_txt[first_nl:]
            else:
                r["messages"][1]["content"] = grounding_block + "\n\n" + u_txt
            enriched += 1

        with open(p_in, "w", encoding="utf-8") as fw:
            for r in rows:
                fw.write(json.dumps(r, ensure_ascii=False) + "\n")
        print(f"[toc-grounding:{sp:5s}] enriched {enriched}/{len(rows)} content_break_detect records")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
