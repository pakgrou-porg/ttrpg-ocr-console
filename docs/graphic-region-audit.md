# Graphic Region Audit — 2026-12-08

## Question

`graphic` held 970 instances in the library while `advertisement` held 29 and `map` 35.
Hypothesis: `graphic` was a catch-all bucket hiding mislabelled advertisements,
sidebars, and maps — meaning reclassifying existing boxes could close the rare-class
gap without ingesting new material.

## Method

Stratified sample of 37 `graphic` boxes, 4 per document across all 10 library titles,
so the six Dungeon issues carried equal visual weight against the monster manuals
(which supply 634 of the 970 boxes). Crops reviewed by hand in Trials-of-Truth style
verdict sheet.

## Result — hypothesis REJECTED

| Verdict | Count |
|---|---|
| Art / illustration | 36 |
| Advertisement | 1 (#06, logo/masthead — arguably still `graphic`) |

**~97% of sampled `graphic` boxes are correctly classified.** The class is doing its
job. It describes creature art, full-page illustration, and decorative imagery —
not hidden advertisements or sidebars.

### Secondary observations

- **#28, #35** — box shape and positioning are loose, bleeding into adjacent text.
  The *classification* is right; the *localisation* is imprecise. This is a bbox
  precision issue, distinct from the class-balance issue.
- **#37** — a signature. Correctly `graphic`.

## Conclusion

The rare-class gap is a **coverage problem, not a labelling problem.** The
advertisements and maps needed for retraining are not sitting mislabelled in the
library — they were never ingested. The corpus is ~65% monster manuals and only
~251 `graphic` boxes from six Dungeon issues.

Reclassifying existing boxes will not produce the ~170 advertisements and ~165
maps the training targets require. New periodical ingestion is required.

## Library class distribution at audit time (14,133 region instances / 1,348 pages)

| Class | Instances |
|---|---|
| paragraph | 5,778 |
| table | 2,028 |
| heading | 1,775 |
| subheading | 1,505 |
| page_number | 1,108 |
| graphic | 970 |
| callout | 288 |
| list | 231 |
| footer | 124 |
| illustration | 38 |
| map | 35 |
| advertisement | 29 |
| caption | 25 |
| header | 24 |
| sidebar | 3 |
| unknown | 2 |
| **stat_block** | **0** |

`stat_block` is class 8 in the trained detector's `id2label` and is designated a
**critical recall** metric in `scripts/tuning/README.md`, yet has zero instances.
See follow-up investigation below.

## Follow-up: why `stat_block` is unreachable

Two hypotheses were tested and one was confirmed.

**Hypothesis A — stat blocks are mislabelled as `table`.** Tested by sampling 12
`table` boxes from Monstrous Manual (452 total). **REJECTED.** All 11 reviewed
verdicts were genuine tables: abbreviation/action keys, hit-point-to-roll charts,
spell-slot progressions, and stat-impact tables. The reviewer's distinction was
consistent — tables *about* stats are not character stat blocks.

**Hypothesis B — 1e stat blocks are prose, not tables, and were absorbed into
`paragraph`.** **CONFIRMED.**

The 1st-edition monster stat block is not a bordered table. It is aligned
typographic prose:

```
NOVICULUS
No. Enc.: 1d10   Alignment: CE   AC: 8        No. Attacks: 1
Move: 12          HD: 1+1        THAC0: 20    Damage/Attack: By weapon type
```

Text-level evidence:

| Title | Pages | contains `THAC0` | `Save vs` | `HD: <n>` |
|---|---|---|---|---|
| Monstrous Manual | 391 | **214 (55%)** | 48 | 29 |
| Monster Manual 1e | 114 | 1 | 0 | 0 |

Region types present on those 214 THAC0-bearing pages:

| Class | Boxes |
|---|---|
| paragraph | **449** |
| table | 260 |
| heading | 226 |
| page_number | 211 |
| graphic | 187 |
| list | 10 |
| **stat_block** | **0** |

The stat-line prose is being absorbed into `paragraph`. `paragraph` is a
*defensible* classification for aligned prose — but it is not the precise one,
and class 8 is never emitted.

## Why this went unnoticed

`TABULAR_CONTENT_TYPES` in the pipeline includes both `table` and `stat_block`, so
tabular extraction runs on these boxes regardless of which label the detector
emits. Downstream behaviour looks correct. The failure is invisible at the
pipeline level and surfaces only as a zero on a metric designated critical recall.

## Revised priority ordering

| Gap | Volume | Fix requires |
|---|---|---|
| `stat_block` unreachable | ~449 boxes on 214 pages | Retag existing prose + boundary training |
| `advertisement` | 29 instances | **New periodical ingestion** |
| `map` | 35 instances | **New periodical ingestion** |
| `sidebar` | 3 instances | **New periodical ingestion** |

The `stat_block` gap is the largest by volume and the **only one fixable without
new material** — the content is already ingested, already boxed, and already
OCR'd. It needs relabelling and a training signal that separates a prose stat
block from narrative paragraph text.

The ad/map/sidebar gaps have nothing to retag. They require ingesting periodical
issues, prioritising ad-heavy sections (back covers, centre spreads, indexer
advertisements) and map-bearing modules.

## Decision (2026-12-08)

**Deferred for a future retrain:** the `stat_block` retag-and-retrain path. Kept as
an option, not scheduled.

**Chosen now:** ingest and review additional periodical content to build up
`advertisement`, `map`, and `sidebar` training material.



## Reproducing

Sample: `scratch/graphic_audit/sample.json` (regenerable — seed 7)
Review sheet: `scratch/graphic_audit/graphic_audit.html`
