# Evos' Infinite Kodex — Pipeline & Model Tuning Status Report (`v0.2.115`)

*Last saved: 2026-12-04 UTC*

---

## 1. Infrastructure & Live Deployment Status

* **Pipboy (`10.116.2.253` — Dedicated App, DB, Vector & TTS Host):**
  * `kodex-console-1` (`:3000`, `https://kodex.pakgroup.org`), `supabase-db` (`:5432`, PostgreSQL 15 + `pgvector` HNSW indexes), `supabase-kong` (`:8100`), TTS (`:8020`).
  * Removed Pipboy (`id=5`) and duplicate secondary NICs (`.92` `id=6`, `.120` `id=8`) from `llm_providers`.
  * Active LLM Providers in `supabase-db`:
    1. **Asus (`10.116.2.56:11434/v1`)** — `google/gemma-4-31B-it-qat-w4a16-ct` (Vision + Text).
    2. **Susa (`10.116.2.103:8000/v1`)** — `qwen3.8-flash-next` (Fast Text/JSON, speculative decoding enabled; `min_p` stripped).
    3. **Framework (`10.116.2.145:1234/v1`)** — `qwen/qwen3.6-27b` + `text-embedding-nomic-embed-text-v1.5`.
    4. **OpenRouter** — Cloud fallback.
* **MSI (`Local Host` — NVIDIA GeForce RTX 5080 Laptop GPU, 16 GB VRAM):**
  * Primary Unsloth QLoRA & Vision Training workstation (`C:\Users\karlm\.unsloth\studio\unsloth_studio\Scripts\python.exe`, `torch 2.11.0+cu130`).

---

## 2. Validated & Expanded Stage Datasets (`data/datasets/` & Pipboy `/home/karlm/kodex/datasets/`)

All 5 stage datasets are exported from the 10-document, 1,381-page corpus and pass `scripts/tuning/train_stage_lora.py --dry-run` with **100% validity (`0` errors)**:

| Stage | Train Records | Val Records | Test Records | Total Records | Key Refinements Applied |
|---|---:|---:|---:|---:|---|
| **`layout_analysis`** | `1,056` | `127` | `124` | **`1,307`** | Geometric column inference (`inferColumnsFromRegions`: `137` 1-col, `1,176` 2-col, `33` 3-col). |
| **`bbox_detection`** | `1,087` (`11,221` boxes) | `132` (`1,389` boxes) | `127` (`1,310` boxes) | **`1,346` pages (`13,920` boxes)** | Causal `{x,y,w,h}` & `[x1,y1,x2,y2]` support, 1-decimal precision, stripped `<N> regions;` target leak, synced Stage 1→2 column counts. |
| **`tabular_extraction`** | `371` | `48` | `42` | **`461` crops** | Expanded `8.2×` (`56 → 461`) via `scripts/tuning/expand_tabular_dataset.py` pairing 1-to-1 `table`/`stat_block` bboxes (+1.5% safety margin) with OCR `stat_line` groups & tables. |
| **`ocr_extraction`** | `917` | `114` | `128` | **`1,159`** | Normalized 14-class `block_type` schema; canonical TTRPG abbreviation preservation (`AC`, `HP`, `THAC0`, `d4..d100`). |
| **`content_break_detect`** | `1,100` | `133` | `128` | **`1,361`** | Filtered hallucinated break types; magazine jump continuity (`continues_to_printed_page` / `continued_from_printed_page`). |

---

## 3. Preserved LoRA Adapters, Checksums & Backup Locations

| Stage | Adapter Name | Base Model | Rank / Alpha | SHA-256 Checksum (`adapter_model.safetensors`) | Local MSI Path | Pipboy Backup Path (`10.116.2.253`) | Best Score |
|---|---|---|---|---|---|---|---:|
| **Stage 1 (`layout_analysis`)** | `kodex-layout-lora` (R2 QR-SVD) | `unsloth/gemma-4-E4B-it` | `r=16, α=32` | `ca44b7b9686743d6...` (`193.4 MB`) | `runs/promoted/kodex-layout-lora` | `/home/karlm/kodex/models/loras/kodex-layout-lora` | **`0.7389` (`val`) / `0.7908` (`test`)** |
| **Stage 2 (`bbox_detection`) — Pilot 1** | `kodex-bbox-gemma4-e4b-lora` (R3 QR-SVD) | `unsloth/gemma-4-E4B-it` | `r=32, α=64` | `ee369cfc9bca5341...` (`386.7 MB`) | `runs/bbox_detection/.../round_3_svd/adapter` | `/home/karlm/kodex/models/loras/kodex-bbox-gemma4-e4b-lora` | **`0.2512` (`0.2791` + XY-Cut CV)** |
| **Stage 2 (`bbox_detection`) — Pilot 2** | `kodex-bbox-qwen35-4b-lora` (`504×672, xyxy`) | `unsloth/Qwen3.5-4B` | `r=32, α=64` | `f7af6487ed41cc9e...` (`310.1 MB`) | `runs/promoted/kodex-bbox-lora` | `/home/karlm/kodex/models/loras/kodex-bbox-qwen35-4b-lora` | **`0.2923` single / `0.3256` consensus** |
| **Stage 2 (`bbox_detection`) — Dedicated Vision Detector 🏆** | `kodex-vision-bbox-detector` (`RT-DETR-v2-R50vd`, R2+R3_RFS Soup) | `PekingU/rtdetr_v2_r50vd` | Full 42M Detector (`GIoU + VFL`) | `d11175afc03d27b7...` (`171.7 MB`) | `runs/promoted/kodex-vision-bbox-detector` | `/home/karlm/kodex/models/loras/kodex-vision-bbox-detector` | **`0.8287` (`val`) / `0.8094` (`test`) @ `13.4 ms/page`** |
| **Stage 3 (`tabular_extraction`) 🏆** | `kodex-tabular-lora` (`r=32`, expanded 461-crop dataset) | `unsloth/Qwen3.5-4B` | `r=32, α=64` | `2da56180c61d1078...` (`310.1 MB`) | `runs/promoted/kodex-tabular-lora` | `/home/karlm/kodex/models/loras/kodex-tabular-lora` | **`0.7684` (`val`) / `0.8047` (`test`)** |
| **Stage 4 (`ocr_extraction` — BBox-Cropped) 🏆** | `kodex-ocr-lora` (`r=16`, lang-only, 699 crops) | `unsloth/Qwen3.5-4B` | `r=16, α=32` | `664208f9d3506e37...` (`135.2 MB`) | `runs/promoted/kodex-ocr-lora` | `/home/karlm/kodex/models/loras/kodex-ocr-lora` | **`0.8715` (`val`) / `0.9087` (`test`) (`100%` abbrev recall)** |
| **Stage 5 (`content_break_detect` — 15p TOC Grounded) 🏆** | `kodex-breaks-lora` (`r=16`, 15p Front-Matter TOC + Skeleton) | `unsloth/Qwen3.5-4B` | `r=16, α=32` | `49a68a10bae50fd0...` (`135.2 MB`) | `runs/promoted/kodex-breaks-lora` | `/home/karlm/kodex/models/loras/kodex-breaks-lora` | **`0.7075` (`val`) / `0.6625` (`test`) (`3.25×` break F1 vs 31B)** |

---

## 4. Summary of Key Architectural Lessons Discovered

1. **Stage 1 (`layout_analysis`):**
   * Fixing the legacy `columns: 1` ground-truth bug (`inferColumnsFromRegions`) and merging Round 1 (natural distribution) + Round 2 (oversampled minority flags) via **Exact Rank-16 QR-SVD** lifted `unsloth/gemma-4-E4B-it` from **`0.5168` → `0.7389` (`val`) / `0.7908` (`test`)** (`95%–100%` layout accuracy, `90%` column exact match).
2. **Stage 2 (`bbox_detection`):**
   * **Consecutive Same-Column Paragraphs:** Empirical audit of all `229` consecutive same-column `paragraph` pairs confirmed **96.1%** represent distinct rule clauses, lettered class abilities, or spell-entry triads (`subheading → spell-metadata table → description paragraph`), so paragraph boundaries must be preserved.
   * **VLM Limitations on Dense Coordinate Regression:** Even with `(504, 672)` high resolution, `[x1, y1, x2, y2]` corner conversion, spatial augmentation, and Recursive XY-Cut CV snapping (`0.2923` single-model / `0.3256` multi-VLM consensus, beating the 31B Asus model's `0.1725` by `+88.8%`), autoregressive text generation of 15–27 bounding boxes per page takes `~37–60s/page` and optimizes token cross-entropy rather than geometric 2D IoU.
