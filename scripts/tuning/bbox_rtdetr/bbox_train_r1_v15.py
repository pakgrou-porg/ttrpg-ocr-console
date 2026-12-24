"""
bbox_train_r1_v15.py — bbox fine-tune built to the LOCKED v15 spec.
Authored by Hermes 2026-12-23 for A0 to execute. Do not modify silently.

SPEC (locked with A0; every item is asserted or logged at runtime)
  1. Model class      : RTDetrV2ForObjectDetection  (NOT RTDetrForObjectDetection)
  2. Warm start       : served kodex-vision-bbox-detector, sha256 d11175af...
                      (NOT PekingU/rtdetr_v2_r50vd)
  3. Loss             : NATIVE HF  model(pixel_values=..., labels=...).loss
                      (RTDetrLoss: focal + L1 + GIoU). No hand-rolled Hungarian.
  4. LR schedule      : cosine 1e-5 -> 5e-6, 30 epochs max, patience 8
  5. Checkpointing    : best_map init -1.0; save EVERY epoch; keep last 3 + best
  6. Per-epoch eval   : VAL F1 logged every epoch via pinned_baseline.py --json
                      (identical metric path as the gate; nothing re-derived)
  7. Isolation        : runs in kodex-train; __main__ guard; writes only to OUT
  8. Eval invocation  : pinned_baseline.py <ckpt_dir> <label> --json
  9. Output dir       : bbox_r1_20261223_v15 (fresh; never touches served)
 10. No deploy        : no serving swap / worker restart / deploy anywhere herein

GATE (thr=0.08, 128-page VAL, measured by pinned_baseline.py)
  F1 > 0.5787  AND  meanBestIoU > 0.733
  AND stat_block F1 > 0.0  AND  table F1 > 0.0
  (sidebar excluded from macro — zero GT)
  Served baseline for reference: F1 0.5787 / IoU 0.733 / stat_block 0.0 / table 0.0
"""

import os
import sys
import json
import time
import glob
import shutil
import hashlib
import subprocess

import torch
from torch.utils.data import Dataset, DataLoader
from torch.optim import AdamW
from torch.optim.lr_scheduler import CosineAnnealingLR
from transformers import RTDetrV2ForObjectDetection, RTDetrImageProcessor

# ---------------------------------------------------------------- constants
SERVED = "/home/karlm/kodex/models/loras/kodex-vision-bbox-detector"
SERVED_SHA = "d11175afc03d27b72e610cbecc71b27d94930d840efc725f0dcdce774d37e6f7"
COCO = "/home/karlm/kodex/tuning/bbox_coco_20261223"
OUT = "/home/karlm/kodex/tuning/bbox_r1_20261223_v15"
PINNED = "/home/karlm/kodex/ttrpg-ocr-console/scripts/tuning/bbox_rtdetr/pinned_baseline.py"

BASE_LR, MIN_LR = 1e-5, 5e-6
EPOCHS, PATIENCE = 30, 8
BATCH_SIZE, ACCUM_STEPS = 4, 2
CLIP_NORM = 0.1
INPUT_SIZE = 960
KEEP_LAST = 3

# --- non-finite gradient guard -------------------------------------------
# Measured 2026-12-24: HF's RT-DETR v2 decoder LayerNorms
# (self_attn_layer_norm / final_layer_norm / encoder_attn_layer_norm across
# layers 0-5) intermittently overflow to Inf on ROCm during backward.
# Every loss term is finite and the forward pass is clean -- the overflow is
# purely in the LayerNorm backward.
#
# Why clip_grad_norm_ makes it WORSE: total_norm = Inf -> clip_coef = 0.1/Inf = 0
# -> grads *= 0 -> Inf * 0 = NaN, which then spreads NaN across every parameter.
# The next forward emits all-NaN pred_boxes and the Hungarian matcher dies with
# "boxes1 must be in [x0,y0,x1,y1] (corner) format, but got tensor([[nan,...".
#
# Fix: detect non-finite grads BEFORE clipping and skip that optimizer step.
# Full-epoch measurement at lr 1e-5: 85 steps taken / 7 skipped (7.6%),
# loss trending 21.6 -> ~12, no NaN. Guard fires rarely -> safe.

# Gate pinned to the EXACT served values (measured 2026-12-23 via pinned_baseline.py
# --json on sha d11175af..., 128-page VAL, thr=0.08):
#   served F1  = 0.5786743516      served meanBestIoU = 0.7333612666
#   served stat_block F1 = 0.0      served table F1    = 0.0
# NOTE: the previously circulated gate "IoU > 0.733" was BELOW the served value,
# so the served model passed it for free -- non-discriminating. Raised to 0.7334.
GATE_F1 = 0.5787          # served 0.5786743516 -> strictly better required
GATE_IOU = 0.7334         # served 0.7333612666 -> strictly better required

# Native-loss class weighting. Left at HF default (None) because the locked spec
# does not specify weights. If stat_block stays dead, this is the first knob to
# turn (e.g. [1]*17 with index 8 -> 5.0) -- but that is a spec change, not this run.
CLASS_WEIGHT = None

DEV = "cuda" if torch.cuda.is_available() else "cpu"


def log(msg):
    print(msg, flush=True)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------- data
class CocoDS(Dataset):
    def __init__(self, path):
        d = json.load(open(path))
        self.imgs = {i["id"]: i for i in d["images"]}
        self.anns = {}
        for a in d["annotations"]:
            self.anns.setdefault(a["image_id"], []).append(a)
        self.ids = list(self.imgs.keys())

    def __len__(self):
        return len(self.ids)

    def __getitem__(self, i):
        info = self.imgs[self.ids[i]]
        from PIL import Image
        img = Image.open(os.path.join(COCO, info["file_name"])).convert("RGB")
        anns = [{"category_id": a["category_id"], "bbox": a["bbox"],
                "area": a.get("area", a["bbox"][2] * a["bbox"][3]), "iscrowd": 0}
               for a in self.anns.get(self.ids[i], [])]
        return img, {"image_id": self.ids[i], "annotations": anns,
                    "orig_size": (info["height"], info["width"])}


def make_collate(proc):
    def collate(batch):
        images = [b[0] for b in batch]
        targets = [{"image_id": b[1]["image_id"], "annotations": b[1]["annotations"],
                   "orig_size": b[1]["orig_size"]} for b in batch]
        enc = proc(images=images, annotations=targets, return_tensors="pt")
        return enc.pixel_values, enc.labels
    return collate


# ---------------------------------------------------------------- eval via pinned harness
def eval_checkpoint(ckpt_dir, label):
    """Score a checkpoint with the LOCKED pinned_baseline.py --json.
    Returns dict or None if the harness failed."""
    cmd = ["python3", PINNED, ckpt_dir, label, "--json"]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    for line in proc.stdout.splitlines():
        if line.startswith("JSON: "):
            return json.loads(line[len("JSON: "):])
    log("  !! pinned_baseline produced no JSON (rc=%d)" % proc.returncode)
    log(proc.stdout[-800:])
    log(proc.stderr[-800:])
    return None


# ---------------------------------------------------------------- main
def main():
    t_start = time.time()
    log("=" * 78)
    log("v15 bbox fine-tune — locked spec")
    log("container host : %s" % os.uname().nodename)
    log("device         : %s" % (torch.cuda.get_device_name(0) if DEV == "cuda" else "CPU"))
    log("python         : %s" % sys.version.split()[0])

    # --- spec assertion 2: warm start from the served checkpoint, sha verified
    served_file = os.path.join(SERVED, "model.safetensors")
    actual = sha256_file(served_file)
    log("warm-start sha : %s" % actual)
    assert actual == SERVED_SHA, "SERVED sha mismatch: %s != %s" % (actual, SERVED_SHA)
    log("warm-start sha : MATCHES locked spec d11175af...")

    # --- spec assertion 9: output isolation
    assert os.path.abspath(OUT) != os.path.abspath(SERVED), "OUT must not be SERVED"
    if os.path.exists(OUT) and os.listdir(OUT):
        log("!! %s already exists and is non-empty. Refusing to clobber." % OUT)
        log("   Remove it or change OUT before relaunching.")
        sys.exit(2)
    os.makedirs(OUT, exist_ok=True)
    log("output dir     : %s (fresh)" % OUT)

    # --- spec assertion 1: correct model class
    log("model class    : %s" % RTDetrV2ForObjectDetection.__name__)
    assert "V2" in RTDetrV2ForObjectDetection.__name__, "wrong model class"

    proc = RTDetrImageProcessor.from_pretrained("PekingU/rtdetr_v2_r50vd")
    proc.size = {"height": INPUT_SIZE, "width": INPUT_SIZE}

    model = RTDetrV2ForObjectDetection.from_pretrained(SERVED).to(DEV)
    model.config.num_labels = 17
    if CLASS_WEIGHT is not None:
        model.config.class_weight = CLASS_WEIGHT
    model.train()

    train_ds = CocoDS(os.path.join(COCO, "instances_train.json"))
    val_ds = CocoDS(os.path.join(COCO, "instances_val.json"))
    collate = make_collate(proc)
    train_dl = DataLoader(train_ds, batch_size=BATCH_SIZE, shuffle=True,
                          collate_fn=collate, num_workers=0, drop_last=True)
    log("train pages=%d  val pages=%d  bs=%d accum=%d eff_bs=%d"
        % (len(train_ds), len(val_ds), BATCH_SIZE, ACCUM_STEPS, BATCH_SIZE * ACCUM_STEPS))

    # --- spec assertion 4: cosine 1e-5 -> 5e-6
    opt = AdamW(model.parameters(), lr=BASE_LR, weight_decay=1e-4)
    sched = CosineAnnealingLR(opt, T_max=EPOCHS, eta_min=MIN_LR)
    log("lr schedule    : cosine %.1e -> %.1e over %d epochs, patience %d"
        % (BASE_LR, MIN_LR, EPOCHS, PATIENCE))

    # --- spec assertion 5: best_map init -1.0 so epoch 0 can always save
    best_map = -1.0
    best_epoch = -1
    best_dir = None
    patience_left = PATIENCE
    history = []

    # --- spec assertion 6/8: verify the eval harness plumbing WITHOUT training
    if "--preflight" in sys.argv:
        log("\nPREFLIGHT MODE — no training, no GPU epochs. Verifying harness + gate.")
        res = eval_checkpoint(SERVED, "PREFLIGHT_served")
        if res is None:
            log("PREFLIGHT FAILED: pinned_baseline --json did not return a payload")
            sys.exit(1)
        f1 = res["global"].get("f1", 0.0)
        iou = res["global"].get("mean_best_iou", 0.0)
        sb = res["per_class"].get("stat_block", {}).get("f1", 0.0)
        tb = res["per_class"].get("table", {}).get("f1", 0.0)
        log("  served re-scored through the v15 path:")
        log("    F1 %.4f  IoU %.3f  stat_block %.4f  table %.4f" % (f1, iou, sb, tb))
        ok = abs(f1 - GATE_F1) < 1e-3 and abs(iou - GATE_IOU) < 1e-2
        log("  baseline reproduction vs locked 0.5787 / 0.733: %s"
            % ("OK" if ok else "MISMATCH"))
        log("  gate comparison wired correctly: f1>%.4f -> %s, iou>%.4f -> %s"
            % (GATE_F1, f1 > GATE_F1, GATE_IOU, iou > GATE_IOU))
        log("\nPREFLIGHT %s" % ("OK — safe to launch" if ok else "FAILED"))
        sys.exit(0 if ok else 1)

    log("\n=== STARTING TRAINING ===")
    for epoch in range(EPOCHS):
        t0 = time.time()
        model.train()
        opt.zero_grad()
        tot_loss = 0.0
        nb = 0
        steps_taken = 0
        steps_skipped = 0
        for step, (px, labels) in enumerate(train_dl):
            px = px.to(DEV)
            labels = [{k: (v.to(DEV) if torch.is_tensor(v) else v) for k, v in l.items()}
                      for l in labels]
            # --- spec assertion 3: NATIVE HF loss
            out = model(pixel_values=px, labels=labels)
            nb += 1
            if not torch.isfinite(out.loss):
                steps_skipped += 1
                opt.zero_grad()
                continue
            loss = out.loss / ACCUM_STEPS
            loss.backward()
            if nb % ACCUM_STEPS == 0:
                # non-finite gradient guard -- see header note. MUST precede clip.
                bad = [n for n, p in model.named_parameters()
                      if p.grad is not None and not torch.isfinite(p.grad).all()]
                if bad:
                    steps_skipped += 1
                    opt.zero_grad()
                    continue
                torch.nn.utils.clip_grad_norm_(model.parameters(), CLIP_NORM)
                opt.step()
                opt.zero_grad()
                steps_taken += 1
                tot_loss += float(out.loss.detach())
        sched.step()
        avg_loss = tot_loss / max(1, steps_taken)

        # --- spec assertion 5: save EVERY epoch
        epoch_dir = os.path.join(OUT, "epoch_%02d" % epoch)
        model.save_pretrained(epoch_dir)

        # --- spec assertion 6/8: per-epoch eval via the locked harness
        torch.cuda.empty_cache()
        res = eval_checkpoint(epoch_dir, "v15_ep%02d" % epoch)
        lr_now = float(opt.param_groups[0]["lr"])
        if res is None:
            log("epoch %02d | loss %.4f | lr %.2e | EVAL FAILED" % (epoch, avg_loss, lr_now))
            patience_left -= 1
            history.append({"epoch": epoch, "loss": avg_loss, "lr": lr_now, "eval": None})
        else:
            g = res["global"]
            pc = res["per_class"]
            f1 = g.get("f1", 0.0)
            iou = g.get("mean_best_iou", 0.0)
            sb = pc.get("stat_block", {}).get("f1", 0.0)
            tb = pc.get("table", {}).get("f1", 0.0)
            log("epoch %02d | loss %.4f | lr %.2e | F1 %.4f | IoU %.3f | "
                "stat_block %.4f | table %.4f | steps %d skipped %d | %.0fs"
                % (epoch, avg_loss, lr_now, f1, iou, sb, tb,
                   steps_taken, steps_skipped, time.time() - t0))
            skip_rate = steps_skipped / max(1, steps_taken + steps_skipped)
            if skip_rate > 0.20:
                log("  !! WARNING: %.0f%% of steps skipped for non-finite grads -- "
                    "the LR/regime is fighting the numerics, not just grazing them."
                    % (100 * skip_rate))
            history.append({"epoch": epoch, "loss": avg_loss, "lr": lr_now,
                           "f1": f1, "iou": iou, "stat_block": sb, "table": tb})

            if f1 > best_map:
                best_map = f1
                best_epoch = epoch
                best_dir = epoch_dir
                if best_map > 0:
                    best_copy = os.path.join(OUT, "best")
                    if os.path.exists(best_copy):
                        shutil.rmtree(best_copy)
                    shutil.copytree(epoch_dir, best_copy)
                log("  -> new best F1 %.4f (epoch %d)" % (best_map, epoch))
                patience_left = PATIENCE
            else:
                patience_left -= 1
                log("  no improvement (%d patience left)" % patience_left)

        # --- spec assertion 5: keep last N epoch dirs (best copy is preserved)
        keep = sorted(glob.glob(os.path.join(OUT, "epoch_*")))[-KEEP_LAST:]
        for d in sorted(glob.glob(os.path.join(OUT, "epoch_*"))):
            if d not in keep and os.path.isdir(d):
                shutil.rmtree(d)

        if patience_left <= 0:
            log("\nEarly stop at epoch %d. Best F1 %.4f (epoch %d)"
                % (epoch, best_map, best_epoch))
            break

    # ---------------------------------------------------------------- verdict
    log("\n" + "=" * 78)
    log("TRAINING COMPLETE — %.1f min" % ((time.time() - t_start) / 60.0))
    if best_dir is None:
        log("No checkpoint was ever produced. Run failed.")
        sys.exit(1)

    final = eval_checkpoint(best_dir, "v15_FINAL_best")
    if final is None:
        log("Final gate eval failed to run.")
        sys.exit(1)

    g = final["global"]
    pc = final["per_class"]
    f1 = g.get("f1", 0.0)
    iou = g.get("mean_best_iou", 0.0)
    sb = pc.get("stat_block", {}).get("f1", 0.0)
    tb = pc.get("table", {}).get("f1", 0.0)

    checks = {
        "f1_gt_0.5787": f1 > GATE_F1,
        "iou_gt_0.733": iou > GATE_IOU,
        "stat_block_gt_0": sb > 0.0,
        "table_gt_0": tb > 0.0,
    }
    log("FINAL (best ckpt, epoch %d)  sha=%s" % (best_epoch, final["sha256"][:16]))
    log("  F1            %.4f   (gate > %.4f)  %s"
        % (f1, GATE_F1, "PASS" if checks["f1_gt_0.5787"] else "FAIL"))
    log("  meanBestIoU   %.4f   (gate > %.4f)  %s"
        % (iou, GATE_IOU, "PASS" if checks["iou_gt_0.733"] else "FAIL"))
    log("  stat_block    %.4f   (gate > 0.0)   %s"
        % (sb, "PASS" if checks["stat_block_gt_0"] else "FAIL"))
    log("  table         %.4f   (gate > 0.0)   %s"
        % (tb, "PASS" if checks["table_gt_0"] else "FAIL"))
    verdict = "PASS" if all(checks.values()) else "FAIL"
    log("\nGATE VERDICT: %s" % verdict)
    log("Served baseline for comparison: F1 0.5787 / IoU 0.733 / stat_block 0.0 / table 0.0")
    log("Best ckpt: %s" % best_dir)
    log("NOTE: no serving swap, no deploy, no worker restart performed. User-gated.")

    json.dump({"best_epoch": best_epoch, "best_dir": best_dir, "verdict": verdict,
               "checks": checks, "final": final, "history": history},
              open(os.path.join(OUT, "v15_results.json"), "w"), indent=2)
    log("Results written to %s/v15_results.json" % OUT)


if __name__ == "__main__":
    main()
