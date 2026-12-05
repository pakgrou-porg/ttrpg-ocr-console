/**
 * server/pipeline/tocGrounding.ts
 *
 * Two-Pass Document Heading Skeleton & 15-Page Front-Matter Master TOC Grounding
 * for Stage 5 (`content_break_detect`) and Document Content Assembly.
 *
 * Why 15-page front-matter scan + full-document heading skeleton:
 *   1. In TTRPG core rulebooks (e.g. 1e PHB, 1e DMG, Monstrous Manual) and magazines
 *      (Dragon / Dungeon), front-matter Tables of Contents, Lists of Tables, and
 *      department listings frequently span PDF pages 1..15.
 *   2. Feeding 100-400 raw page images into a 1M-context VLM suffers from visual token
 *      downsampling, middle-page recall collapse, and output token truncation.
 *   3. Extracting the 15-page Front-Matter TOC + the compact Full-Document Heading &
 *      Envelope Skeleton (~25-40 tokens/page) produces a compact global hierarchy map
 *      that deterministically grounds Stage 5 (`content_break_detect`) on every page.
 */

export const FRONT_MATTER_TOC_MAX_PAGES = 15;

export type CanonicalBreakLevel = "chapter" | "section" | "subsection" | "appendix";

export interface FrontMatterTocEntry {
  title: string;
  normalizedTitle: string;
  targetPrintedPage: string | null;
  sourcePdfPage: number;
  inferredLevel: CanonicalBreakLevel;
}

export interface PageHeadingSkeletonItem {
  text: string;
  normalizedText: string;
  blockType: "heading" | "subheading";
  levelHint: number | null;
  bboxHeightPct: number | null;
  inferredBreakType: CanonicalBreakLevel;
  matchedFromFrontMatterToc: boolean;
}

export interface PageSkeletonNode {
  pageNumber: number;
  printedPageLabel: string | null;
  runningHeader: string | null;
  runningFooter: string | null;
  headings: PageHeadingSkeletonItem[];
  activeChapterBeforePage: string | null;
  activeSectionBeforePage: string | null;
}

export interface DocumentMasterTocSkeleton {
  documentId?: number;
  documentTitle: string;
  documentType: string;
  frontMatterScanPages: number;
  medianPdfToPrintedOffset: number;
  frontMatterTocEntries: FrontMatterTocEntry[];
  pages: Map<number, PageSkeletonNode>;
}

export interface RawPageForTocSkeleton {
  pageNumber: number;
  printedPageLabel?: string | null;
  runningHeader?: string | null;
  runningFooter?: string | null;
  rawText?: string | null;
  nativeText?: string | null;
  structuredData?: Record<string, unknown> | null;
  regions?: any[] | null;
}

const CHAPTER_PAT =
  /^(?:chapter|part|book|module|adventure|act|episode)\b|\b(?:table of contents|character abilities|character classes|spell[s]?|psionics|combat|experience|treasure|monsters|encounters|magic items)\b/i;
const APPENDIX_PAT = /^appendix\b/i;

export function normalizeHeadingKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function inferBreakLevelFromHeading(
  text: string,
  opts?: {
    blockType?: string | null;
    levelHint?: number | null;
    bboxHeightPct?: number | null;
    matchedTocLevel?: CanonicalBreakLevel | null;
  },
): CanonicalBreakLevel {
  const clean = text.trim();
  if (APPENDIX_PAT.test(clean)) return "appendix";
  if (opts?.matchedTocLevel) return opts.matchedTocLevel;
  if (/^(?:chapter|part|book)\s+[0-9ivxlcdm]+/i.test(clean)) return "chapter";
  if (opts?.blockType === "subheading") return "subsection";
  if (opts?.levelHint && opts.levelHint >= 3) return "subsection";
  if (opts?.bboxHeightPct != null && opts.bboxHeightPct >= 3.2 && clean === clean.toUpperCase()) {
    return "chapter";
  }
  if (opts?.levelHint === 1 && CHAPTER_PAT.test(clean)) {
    return "chapter";
  }
  return "section";
}

/**
 * Scan the first `maxFrontMatterPages` (default 15) pages for printed Table of Contents
 * entries (dotted leaders, tabular TOC rows, or `Title ... PageNum` / `PageNum ... Title` lines).
 */
export function extractFrontMatterTocEntries(
  pages: RawPageForTocSkeleton[],
  maxFrontMatterPages: number = FRONT_MATTER_TOC_MAX_PAGES,
): FrontMatterTocEntry[] {
  const entries: FrontMatterTocEntry[] = [];
  const seen = new Set<string>();

  const frontPages = pages
    .filter((p) => p.pageNumber >= 1 && p.pageNumber <= maxFrontMatterPages)
    .sort((a, b) => a.pageNumber - b.pageNumber);

  // Pattern 1: "Title ....... 42" or "Title 42"
  const trailingPageRe = /^([A-Za-z][A-Za-z0-9\s,'":;&/()-]{2,75}?)\s*(?:[.·•…\s-]{2,}|\s+)(\d{1,3}|[ivxlcdm]{1,6})$/i;
  // Pattern 2: "42  Title" (common in Dragon/Dungeon magazine TOCs)
  const leadingPageRe = /^(\d{1,3})\s+([A-Za-z][A-Za-z0-9\s,'":;&/()-]{3,75})$/;

  for (const p of frontPages) {
    const lines: string[] = [];
    if (p.rawText) lines.push(...p.rawText.split(/\r?\n/));
    if (p.nativeText) lines.push(...p.nativeText.split(/\r?\n/));
    const blocks = Array.isArray((p.structuredData as any)?.content_blocks)
      ? ((p.structuredData as any).content_blocks as any[])
      : [];
    for (const b of blocks) {
      if (typeof b?.text === "string") {
        lines.push(...b.text.split(/\r?\n/));
      }
      if (Array.isArray(b?.rows)) {
        for (const r of b.rows) {
          if (Array.isArray(r) && r.length >= 2) {
            lines.push(`${r[0]} ... ${r[r.length - 1]}`);
          }
        }
      }
    }

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.length < 4 || line.length > 110) continue;
      let title: string | null = null;
      let pageTarget: string | null = null;

      const m1 = trailingPageRe.exec(line);
      if (m1) {
        title = m1[1].replace(/[.·•…-]+$/g, "").trim();
        pageTarget = m1[2].trim();
      } else {
        const m2 = leadingPageRe.exec(line);
        if (m2) {
          pageTarget = m2[1].trim();
          title = m2[2].trim();
        }
      }

      if (!title || title.length < 3) continue;
      const norm = normalizeHeadingKey(title);
      if (!norm || norm.length < 3 || /^\d+$/.test(norm)) continue;
      // Filter out dice expressions or stat lines masquerading as TOC lines
      if (/\b(?:d4|d6|d8|d10|d12|d20|d100|ac|hp|thac0|xp)\b/i.test(norm)) continue;

      const dedupeKey = `${norm}@${pageTarget ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const inferredLevel: CanonicalBreakLevel = APPENDIX_PAT.test(title)
        ? "appendix"
        : CHAPTER_PAT.test(title) || title === title.toUpperCase()
          ? "chapter"
          : "section";

      entries.push({
        title,
        normalizedTitle: norm,
        targetPrintedPage: pageTarget,
        sourcePdfPage: p.pageNumber,
        inferredLevel,
      });
    }
  }

  return entries;
}

/**
 * Build the complete Document Master TOC & Heading Skeleton across all pages,
 * scanning the first 15 pages for Front-Matter TOC entries and linking every
 * page's headings into a coherent document hierarchy.
 */
export function buildDocumentMasterTocSkeleton(params: {
  documentId?: number;
  documentTitle?: string | null;
  documentType?: string | null;
  pages: RawPageForTocSkeleton[];
  frontMatterMaxPages?: number;
}): DocumentMasterTocSkeleton {
  const maxFm = params.frontMatterMaxPages ?? FRONT_MATTER_TOC_MAX_PAGES;
  const sortedPages = [...params.pages].sort((a, b) => a.pageNumber - b.pageNumber);
  const tocEntries = extractFrontMatterTocEntries(sortedPages, maxFm);

  // Build lookup maps for front-matter TOC entries by normalized title and by printed page
  const tocByNormTitle = new Map<string, FrontMatterTocEntry>();
  const tocByPrintedPage = new Map<string, FrontMatterTocEntry[]>();
  for (const e of tocEntries) {
    if (!tocByNormTitle.has(e.normalizedTitle)) {
      tocByNormTitle.set(e.normalizedTitle, e);
    }
    if (e.targetPrintedPage) {
      const list = tocByPrintedPage.get(e.targetPrintedPage) ?? [];
      list.push(e);
      tocByPrintedPage.set(e.targetPrintedPage, list);
    }
  }

  // Estimate median (pdfPageNumber - numericPrintedPageLabel) offset
  const offsets: number[] = [];
  for (const p of sortedPages) {
    const lbl = (p.printedPageLabel ?? "").trim();
    if (/^\d{1,3}$/.test(lbl)) {
      const num = parseInt(lbl, 10);
      if (num > 0 && Math.abs(p.pageNumber - num) <= 25) {
        offsets.push(p.pageNumber - num);
      }
    }
  }
  offsets.sort((a, b) => a - b);
  const medianOffset = offsets.length > 0 ? offsets[Math.floor(offsets.length / 2)] : 0;

  const pageMap = new Map<number, PageSkeletonNode>();
  let runningChapter: string | null = null;
  let runningSection: string | null = null;

  for (const p of sortedPages) {
    const blocks = Array.isArray((p.structuredData as any)?.content_blocks)
      ? ((p.structuredData as any).content_blocks as any[])
      : [];
    const regs = Array.isArray(p.regions) ? p.regions : [];
    const headingRegs = regs.filter((r) => {
      const t = String(r?.type ?? "").toLowerCase();
      return t === "heading" || t === "subheading";
    });

    const items: PageHeadingSkeletonItem[] = [];
    let hRegCursor = 0;

    for (const b of blocks) {
      const bt = String(b?.block_type ?? "").toLowerCase();
      if (bt !== "heading" && bt !== "subheading") continue;
      const txt = String(b?.text ?? b?.content ?? "").trim();
      if (!txt) continue;
      const norm = normalizeHeadingKey(txt);
      const matchedEntry = tocByNormTitle.get(norm) ?? null;
      const reg = headingRegs[hRegCursor++] ?? null;
      const bboxH = typeof reg?.bbox?.h === "number" ? Number(reg.bbox.h) : null;
      const lvlHint = typeof b?.level === "number" ? Number(b.level) : null;

      const breakType = inferBreakLevelFromHeading(txt, {
        blockType: bt,
        levelHint: lvlHint,
        bboxHeightPct: bboxH,
        matchedTocLevel: matchedEntry?.inferredLevel ?? null,
      });

      items.push({
        text: txt,
        normalizedText: norm,
        blockType: bt as "heading" | "subheading",
        levelHint: lvlHint,
        bboxHeightPct: bboxH,
        inferredBreakType: breakType,
        matchedFromFrontMatterToc: matchedEntry !== null,
      });
    }

    const node: PageSkeletonNode = {
      pageNumber: p.pageNumber,
      printedPageLabel: p.printedPageLabel ?? null,
      runningHeader: p.runningHeader ?? null,
      runningFooter: p.runningFooter ?? null,
      headings: items,
      activeChapterBeforePage: runningChapter,
      activeSectionBeforePage: runningSection,
    };
    pageMap.set(p.pageNumber, node);

    for (const h of items) {
      if (h.inferredBreakType === "chapter" || h.inferredBreakType === "appendix") {
        runningChapter = h.text;
        runningSection = null;
      } else if (h.inferredBreakType === "section") {
        runningSection = h.text;
      }
    }
  }

  return {
    documentId: params.documentId,
    documentTitle: params.documentTitle ?? "Unknown",
    documentType: params.documentType ?? "unknown",
    frontMatterScanPages: maxFm,
    medianPdfToPrintedOffset: medianOffset,
    frontMatterTocEntries: tocEntries,
    pages: pageMap,
  };
}

/**
 * Format the per-page Master TOC & Document Heading Skeleton grounding snippet
 * to inject into Stage 5 (`content_break_detect`) prompts.
 */
export function formatPageMasterTocGrounding(
  skeleton: DocumentMasterTocSkeleton,
  pageNumber: number,
  printedPageLabel?: string | null,
): string {
  const node = skeleton.pages.get(pageNumber);
  const effPrinted =
    printedPageLabel && printedPageLabel !== "[unnumbered]"
      ? printedPageLabel
      : String(Math.max(1, pageNumber - skeleton.medianPdfToPrintedOffset));

  // Find front-matter TOC entries matching this page's printed number or headings
  const pageEntries = skeleton.frontMatterTocEntries.filter((e) => {
    if (e.targetPrintedPage && e.targetPrintedPage === effPrinted) return true;
    if (node?.headings.some((h) => h.normalizedText === e.normalizedTitle)) return true;
    return false;
  });

  // Collect neighboring page headings (N-2 .. N+1) for global skeleton continuity
  const neighborLines: string[] = [];
  for (let p = Math.max(1, pageNumber - 2); p <= pageNumber + 1; p++) {
    const nNode = skeleton.pages.get(p);
    if (!nNode || nNode.headings.length === 0) continue;
    const hSummary = nNode.headings
      .slice(0, 5)
      .map((h) => `[${h.inferredBreakType}] "${h.text}"`)
      .join("; ");
    const marker = p === pageNumber ? ">>> CURRENT PAGE" : `Page ${p}`;
    neighborLines.push(`  ${marker} (printed=${nNode.printedPageLabel ?? effPrinted}): ${hSummary}`);
  }

  const lines: string[] = [
    `--- MASTER TOC & DOCUMENT SKELETON GROUNDING (FRONT-MATTER ${skeleton.frontMatterScanPages}-PAGE SCAN) ---`,
    `Active Breadcrumb Entering Page ${pageNumber}: chapter=${node?.activeChapterBeforePage ? `"${node.activeChapterBeforePage}"` : "none"} | section=${node?.activeSectionBeforePage ? `"${node.activeSectionBeforePage}"` : "none"}`,
  ];

  if (pageEntries.length > 0) {
    lines.push(
      `Front-Matter TOC Matches for Page ${pageNumber} (printed ~${effPrinted}): ` +
        pageEntries.map((e) => `"${e.title}" (${e.inferredLevel}, p.${e.targetPrintedPage ?? "?"})`).join(", "),
    );
  }
  if (neighborLines.length > 0) {
    lines.push("Document Heading Skeleton Window (Pages N-2..N+1):");
    lines.push(...neighborLines);
  }
  lines.push("--- END MASTER TOC GROUNDING ---");
  return lines.join("\n");
}
