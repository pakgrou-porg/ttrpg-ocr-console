# Kodex Stage-Specific Unsloth Tuning Suite

Standalone Python tooling to fine-tune and score **small specialist models for each
primary TTRPG OCR pipeline stage**, consuming the ChatML/Unsloth JSONL produced by:

| Exporter | Source | Record shape |
|---|---|---|
| `exportStageDatasetAsJsonl` | `server/pipeline/runner.ts` | `messages: [system, user, assistant]` + `metadata.{documentId,pageId,pageNumber,stage,split[,regionSequence]}` |
| `exportCorpusStageJsonl` | `server/pipeline/corpusAdapter.ts` | Same, aggregated corpus-wide with `--split` filtering |

`metadata.split` comes from the deterministic approved-first 80/10/10 stratification
(`assignStratifiedDatasetSplits`, by `documentType:layoutType`). Untagged records
default to `train`, matching the runner exporter convention.

---

## Stage → architecture → LoRA targeting matrix

| Stage | Base models (default → alternatives) | Loader | Vision layers | Language layers | `r` / `α` | Canonical adapter |
|---|---|---|---|---|---|---|
| `layout_analysis` | `Qwen/Qwen2.5-VL-3B-Instruct` (`google/gemma-4-e4b`) | `FastVisionModel` | ✅ finetune | ✅ finetune | 16 / 32 | `kodex-layout-lora` |
| `bbox_detection` | `Qwen/Qwen2.5-VL-7B-Instruct` (`google/gemma-4-12b-it`) | `FastVisionModel` | ✅ finetune | ✅ finetune | 32 / 64 | `kodex-bbox-lora` |
| `ocr_extraction` | `Qwen/Qwen2.5-VL-7B-Instruct` (`google/gemma-4-12b-it`) | `FastVisionModel` | ❄️ frozen | ✅ finetune | 16 / 32 | `kodex-ocr-lora` |
| `tabular_extraction` | `Qwen/Qwen2.5-VL-7B-Instruct` (cropped region images) | `FastVisionModel` | ✅ finetune | ✅ finetune | 32 / 64 | `kodex-tabular-lora` |
| `content_break_detect` | `Qwen/Qwen3-4B` (`qwen3.8-flash-next` teacher) | `FastLanguageModel` QLoRA | — | ✅ finetune | 16 / 32 | `kodex-breaks-lora` |

Rationale: `ocr_extraction` keeps the pretrained visual glyph encoder frozen and only
adapts the language side to the `content_blocks` JSON structure and canonical TTRPG
abbreviations (`AC`, `HP`, `DC`, `d20`, …). Grounding (`bbox_detection`) and cropped
tabular structure (`tabular_extraction`) are 2D-geometry-critical → wider rank **and**
vision-layer adaptation. Adapter names match the E5 `stageProfiles.ts` registry.

**Response-only loss masking:** the text stage uses
`train_on_responses_only(instruction_part, response_part)` with ChatML markers picked
per model family (`<|im_start|>user\n`/`<|im_start|>assistant\n` for Qwen,
`<start_of_turn>user\n`/`<start_of_turn>model\n` for Gemma; override with
`--instruction-part`/`--response-part`). Vision runs use Unsloth's
`UnslothVisionDataCollator`, which already masks everything except assistant spans.

---

## Training

```bash
# 1. Export a stage corpus (in-app, e.g. via the Oversee Scribes / export surface):
#    exportCorpusStageJsonl({ stage: "bbox_detection", split: "train" }) → data/corpus/bbox.train.jsonl

# 2. Structural gate only — validates JSONL, image data-URLs, assistant JSON schema,
#    stage config; NO GPU / NO unsloth install required:
python scripts/tuning/train_stage_lora.py --stage bbox_detection \
    --train-jsonl data/corpus/bbox.train.jsonl --dry-run

# 3. Real QLoRA run (unsloth + torch + trl on a GPU host):
python scripts/tuning/train_stage_lora.py --stage bbox_detection \
    --train-jsonl data/corpus/bbox.train.jsonl \
    --val-jsonl   data/corpus/bbox.val.jsonl \
    --base-model  Qwen/Qwen2.5-VL-7B-Instruct \
    --output-dir  runs/kodex-bbox-lora-v1 \
    --epochs 3 --lr 2e-4 --export-gguf q4_k_m
```

Outputs under `--output-dir`:

* `adapter/` — HuggingFace **PEFT LoRA adapter** → vLLM multi-LoRA serving:

  ```bash
  # Asus / Susa: one shared base VLM, five stage adapters, route by modelId
  vllm serve Qwen/Qwen2.5-VL-7B-Instruct --enable-lora \
      --max-loras 5 --max-lora-rank 64 \
      --lora-modules kodex-layout-lora=… kodex-bbox-lora=… kodex-ocr-lora=… \
                     kodex-tabular-lora=… kodex-breaks-lora=…
  ```

* `gguf/` — merged + quantised **GGUF** (`q4_k_m` / `q8_0`) for LM Studio on
  Pipboy/Framework. If the in-process conversion stack is missing, the trainer falls
  back to `gguf/merged-fp16/` and prints the `convert_hf_to_gguf.py` +
  `llama-quantize` commands.
* `training_manifest.json` — stage config, hyperparameters, dataset paths + SHA-256
  hashes, record/split counts, final loss.

If `--val-jsonl` is omitted, a deterministic seeded 90/10 split is carved from train.
A pre-train validation gate (same checks as `--dry-run`) blocks runs on malformed
corpora; skip only with `--skip-validation`.

---

## Evaluation — composite metrics per stage

`evaluate_stage.py` compares predicted assistant JSON vs ground-truth assistant JSON.
Both files are the exporter format itself; predictions may also be bare
`{"metadata": …, "prediction": "…"}` lines. Records align on
`(documentId, pageId, regionSequence)`; unkeyed prediction dumps align positionally.
Parsing is fence/`think`-tolerant. Invalid GT → excluded and reported
(`skipped_invalid_gt`); missing/invalid prediction → scored zero against real GT
(`zero_scored_predictions`). **Stdlib only** — runs on any fleet machine.

| Stage | Composite |
|---|---|
| `layout_analysis` | `0.45·layout_type accuracy + 0.25·column exact-match + 0.30·element-flag Macro-F1` (6 positive-class flags: table / stat_block / sidebar / advertisement / image_or_art / list) |
| `bbox_detection` | `0.60·matched bbox Macro IoU + 0.40·17-class Region Macro-F1`, plus `stat_block` & `table` **critical recall** |
| `tabular_extraction` | `0.30·header exact-match + 0.50·cell token F1 + 0.20·row-count accuracy` |
| `ocr_extraction` | `0.70·content token F1 + 0.30·canonical abbreviation recall` (`AC HP STR DEX CON INT WIS CHA CR XP DC` + dice `d4…d100`, multiset min-count) |
| `content_break_detect` | `0.60·structural-break (type+heading) F1 + 0.40·magazine-jump exact match` (`continues_to_printed_page` / `continued_from_printed_page`, int/string-normalised) |

Region matching uses an exact **Hungarian** (pure-Python O(n³), deterministic;
`--match greedy` available) maximum-weight IoU assignment; pairs below
`--match-iou-floor` (default 0.05) count as unmatched so junk overlaps can't buy
free class matches. Per-class F1/precision/recall and per-class mean IoU are pooled
corpus-wide; macro averages run over classes with evidence in the corpus slice.

```bash
# Gate adapter promotion on the locked golden split (metadata.split == "test"):
python scripts/tuning/evaluate_stage.py --stage bbox_detection \
    --gt-jsonl  data/corpus/bbox.test.jsonl \
    --pred-jsonl runs/kodex-bbox-lora-v1/preds.test.jsonl \
    --split test --json-report runs/kodex-bbox-lora-v1/eval.test.json --verbose
```

## Promotion workflow (skill §4)

1. Train candidate adapter on the `train` split (dry-run gate first).
2. Generate predictions for the `test` split with the stage's runtime prompt/sampling
   profile (the `tuned_lora` inscription from `stageProfiles.ts`).
3. `evaluate_stage.py --split test` → compare `composite` (and critical recalls for
   bbox) against the incumbent on the **same locked golden rows** before updating the
   stage inscription.

## Tests

```bash
python -m unittest scripts/tuning/test_evaluate_stage.py   # 62 tests, stdlib only
python scripts/tuning/train_stage_lora.py --help
```
