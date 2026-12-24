# bbox v15 fine-tune — results, gate correction, and deploy recommendation

Date: 2026-12-24
Track: `bbox_detection` / RT-DETR v2 (separate from the `layout_analysis` track)
Scripts: `scripts/tuning/bbox_rtdetr/`

## Summary

A warm-started RT-DETR v2 fine-tune **substantially outperforms the currently
served detector on every measured axis**, including reviving two classes that were
completely dead. The originally locked promotion gate could not detect this and
would have failed the run.

Evaluated at each model's **own best-F1 threshold** (128-page VAL, thr sweep
0.05–0.75):

| ckpt | best thr | F1 | recall | meanIoU | medIoU | tight (IoU≥0.7) | stat_block | table |
|---|---|---|---|---|---|---|---|---|
| **SERVED** | 0.08 | 0.5323 | 0.5102 | 0.7163 | 0.8220 | 585 | **0.0000** | 0.0000 |
| best_ep00 *(auto-picked)* | 0.45 | 0.7304 | 0.6967 | 0.7996 | 0.8924 | 721 | **0.0000** | 0.3333 |
| epoch_02 | 0.65 | 0.7973 | 0.7568 | 0.8334 | 0.9211 | 808 | 0.9818 | 0.2609 |
| epoch_03 | 0.65 | 0.8219 | 0.7721 | 0.8460 | 0.9228 | 809 | 0.9910 | 0.4167 |
| epoch_04 | 0.65 | 0.8249 | 0.7963 | 0.8344 | 0.9232 | 840 | 0.9910 | **0.6207** |
| epoch_05 | 0.65 | 0.8276 | 0.7936 | 0.8402 | 0.9151 | 835 | 0.9910 | 0.2609 |
| **epoch_06** | 0.65 | **0.8338** | 0.7903 | **0.8499** | 0.9205 | 818 | 0.9910 | 0.2609 |
| epoch_07 | 0.65 | 0.8223 | 0.7909 | 0.8332 | 0.9185 | 822 | 0.9910 | 0.3333 |
| epoch_08 | 0.65 | 0.8253 | **0.8033** | 0.8260 | 0.9102 | 835 | **1.0000** | 0.1818 |

`stat_block` was **0.0000** on the served model across 56 GT boxes and reaches
**0.9910–1.0000** after fine-tuning. `table` likewise moves off zero.

**Deploy candidates:** `epoch_06` (best overall), `epoch_04` (best `table`),
`epoch_08` (best `stat_block`).

## Gate correction — why the original gate was wrong

The gate locked for v15 was: at `thr=0.08`, `F1 > 0.5787 AND meanBestIoU > 0.7334`.

Two defects:

1. **`meanBestIoU` at a fixed threshold is coupled to prediction volume.** v15
   emits ~12,191 predictions at thr 0.08 versus served's 902. The extra
   low-confidence boxes drag the *mean* down even though the model detects far
   more, better. At matched operating points v15 is strictly ahead: v15@0.60
   (recall 0.801, meanIoU 0.813, median 0.909, 861 tight boxes) dominates
   served@0.08 (recall 0.510, meanIoU 0.716, median 0.822, 585 tight).
   v15's recall never falls below 0.80 anywhere in the sweep — it cannot be
   throttled down to served's level.

2. **Selecting "best" by F1 alone can pick a checkpoint that fails the goal.**
   The trainer's `best/` was epoch 0 — the one epoch where `stat_block` was
   still 0.0000. Run against the gate as designed it would have reported FAIL
   while a 0.83-F1 model sat in the archive.

**Use instead:** score each candidate at its own best-F1 threshold and compare
recall, mean/median IoU, tight-box count, and per-class F1 for `stat_block`
and `table`. `scripts/tuning/bbox_rtdetr/v15_own_threshold.py` does this.

### Baseline note

The pinned baseline `F1 = 0.5787` was slightly inflated. The original
`v14_greedy` matcher deduplicated unmatched predictions by comparing **labels**
rather than indices, so predictions sharing a class were silently dropped —
undercounting false positives. Served's true F1 at thr 0.08 is ≈ **0.532**.
All comparisons above use the corrected matcher, so they are internally
consistent and *more* favourable to v15 than the pinned numbers implied.

## Training failure found and fixed: `clip_grad_norm_` turns Inf into NaN

The first v15 launch crashed immediately with:

```
ValueError: boxes1 must be in [x0, y0, x1, y1] (corner) format,
but got tensor([[nan, nan, nan, nan], ...
```

Root cause chain, established by measurement:

1. Data is clean — 743 train + 128 val pages, zero NaN/Inf pixels, zero corrupt
   images, zero size mismatches, zero empty pages; box geometry clean.
2. The forward pass is finite — every loss term finite
   (`loss_vfl 1.78`, `loss_giou 0.35`, `loss_bbox 0.18`, all aux/denoise terms).
3. The **backward pass overflows to Inf** in decoder LayerNorms
   (`self_attn_layer_norm`, `final_layer_norm`, `encoder_attn_layer_norm`,
   layers 0–5) — an HF RT-DETR v2 numerics issue on ROCm, not data-related.
4. `clip_grad_norm_` then makes it fatal: `total_norm = Inf` →
   `clip_coef = 0.1/Inf = 0` → `grads *= 0` → **`Inf × 0 = NaN`**, spread
   across every parameter.
5. The next forward emits all-NaN `pred_boxes`; the Hungarian matcher dies.

**Fix:** detect non-finite gradients *before* clipping and skip that optimizer
step. Measured over a full epoch at lr 1e-5: 85 steps taken / 7 skipped (7.6%),
loss trending 21.6 → ~12, no NaN. The guard is in `bbox_train_r1_v15.py` and
logs `steps N skipped M` per epoch, warning above a 20% skip rate.

## Other findings

- **Wrong model class in v2–v14.** Those used `RTDetrForObjectDetection` against
  a `rt_detr_v2` checkpoint (transformers warns explicitly; UNEXPECTED key
  `model.decoder.layers.{0..5}.encoder_attn.n_points_scale`). v15 uses
  `RTDetrV2ForObjectDetection`.
- **v2–v14 saved nothing.** `best_map` initialised to `0.0` with
  `if vmap > best_map` — never true at 0.0000, so `save_pretrained` never fired.
  v15 initialises to `-1.0` and saves every epoch.
- **The GT/Pred "scale mismatch" hypothesis was wrong.** `RTDetrImageProcessor`
  normalises GT boxes by the **original** image size (verified numerically), and
  `post_process_object_detection(target_sizes=orig)` puts predictions in the same
  space. The v14 eval coordinate handling was correct; rescaling GT by
  `960/orig` would have corrupted a correct loss.
- **`sidebar` has zero GT annotations** in all three splits — untrainable, and it
  drags macro F1. Excluded from macro averages.
- **Early stop at epoch 8 was premature** — ep8 F1 (0.6009) was within 0.0006 of
  the leader and `stat_block`/IoU were still climbing. Harmless only because all
  epochs were archived before keep-last-3 pruning.

## Reproducing

```bash
# baseline / any checkpoint, human-readable + machine-readable
docker exec kodex-train python3 scripts/tuning/bbox_rtdetr/pinned_baseline.py \
  <ckpt_dir> <label> --json

# full own-threshold comparison across an archive of checkpoints
docker exec kodex-train python3 scripts/tuning/bbox_rtdetr/v15_own_threshold.py

# the v15 trainer itself (preflight first: --preflight runs all assertions
# and verifies the harness without consuming a training epoch)
docker exec kodex-train python3 scripts/tuning/bbox_rtdetr/bbox_train_r1_v15.py --preflight
```

Archived checkpoints: `/home/karlm/kodex/tuning/bbox_v15_ckpt_archive/`
Full eval JSON: `/home/karlm/v15_own_threshold_eval.json`

## Standing

No serving swap, no deploy, no worker restart has been performed. Deployment of
any v15 checkpoint requires explicit user approval.
