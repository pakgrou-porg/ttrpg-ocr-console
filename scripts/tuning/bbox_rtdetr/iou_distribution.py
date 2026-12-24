"""Is v15's lower meanBestIoU real degradation, or a coverage artifact?

meanBestIoU averages best-overlap over EVERY prediction above threshold. When a
model gets more willing to predict, it adds a low-confidence loose tail that drags
the mean down even if its tight predictions are unchanged.

Test: compare SERVED vs v15 at MATCHED RECALL. If v15 holds its own (or better)
once both models detect the same fraction of GT, the IoU gate is measuring
coverage, not localization quality.
"""
import json, os, sys
import numpy as np
import torch
from PIL import Image
from transformers import RTDetrV2ForObjectDetection, RTDetrImageProcessor
from torchvision.ops import box_iou

COCO = "/home/karlm/kodex/tuning/bbox_coco_20261223"
SERVED = "/home/karlm/kodex/models/loras/kodex-vision-bbox-detector"
V15 = "/home/karlm/kodex/tuning/bbox_r1_20261223_v15/epoch_02"
DEV = "cuda" if torch.cuda.is_available() else "cpu"
LOW = 0.05
THRESHOLDS = [0.05, 0.08, 0.12, 0.15, 0.20, 0.25, 0.35, 0.45, 0.60]

proc = RTDetrImageProcessor.from_pretrained("PekingU/rtdetr_v2_r50vd")
proc.size = {"height": 960, "width": 960}
d = json.load(open(f"{COCO}/instances_val.json"))
anns_by = {}
for a in d["annotations"]:
    anns_by.setdefault(a["image_id"], []).append(a)


def v14_match(db, dl, gb, gl):
    """v14's IoU-ordered greedy matching. Returns tp, fp, fn."""
    if len(gl) == 0:
        return 0, len(db), 0
    if len(db) == 0:
        return 0, 0, len(gl)
    ious = box_iou(db, gb)
    tp = fp = 0
    matched = set()
    while ious.numel() and float(ious.max()) > 0.5:
        r, c = np.unravel_index(int(ious.argmax()), ious.shape)
        if int(dl[r]) == int(gl[c]):
            tp += 1
        else:
            fp += 1
        matched.add(c)
        ious[r, :] = -1
        ious[:, c] = -1
    fn = len(gl) - len(matched)
    fp += len(db) - len(matched)
    return tp, fp, fn


def collect(ckpt, label):
    model = RTDetrV2ForObjectDetection.from_pretrained(ckpt).to(DEV).eval()
    pages = []
    with torch.no_grad():
        for im in d["images"]:
            W, H = im["width"], im["height"]
            img = Image.open(os.path.join(COCO, im["file_name"])).convert("RGB")
            px = proc(images=[img], return_tensors="pt")["pixel_values"].to(DEV)
            det = proc.post_process_object_detection(
                model(pixel_values=px),
                target_sizes=torch.tensor([[H, W]], dtype=torch.float32, device=DEV),
                threshold=LOW)
            det = det[0] if isinstance(det, (list, tuple)) else det
            bx = torch.as_tensor(det["boxes"], dtype=torch.float32, device=DEV)
            sc = torch.as_tensor(det["scores"], dtype=torch.float32, device=DEV)
            lb = torch.as_tensor(det["labels"], dtype=torch.long, device=DEV)
            anns = anns_by.get(im["id"], [])
            gb = torch.tensor([a["bbox"] for a in anns], dtype=torch.float32, device=DEV) \
                if anns else torch.zeros((0, 4), device=DEV)
            # COCO bbox is [x, y, w, h]; box_iou needs corner format [x0,y0,x1,y1].
            if len(gb):
                gb = torch.stack([gb[:, 0], gb[:, 1],
                                gb[:, 0] + gb[:, 2], gb[:, 1] + gb[:, 3]], dim=-1)
            gl = torch.tensor([a["category_id"] for a in anns], dtype=torch.long, device=DEV) \
                if anns else torch.zeros((0,), dtype=torch.long, device=DEV)
            best = box_iou(bx, gb).max(dim=1).values if len(bx) and len(gb) \
                else torch.zeros(len(bx), device=DEV)
            pages.append((bx, sc, lb, best, gb, gl))
    del model
    torch.cuda.empty_cache()
    return label, pages


def stats(pages, thr):
    n = tp = fp = fn = 0
    ious_all = []
    tight = 0
    for bx, sc, lb, best, gb, gl in pages:
        keep = (sc >= thr).nonzero().flatten()
        if len(keep) == 0:
            continue
        t, f, m = v14_match(bx[keep], lb[keep], gb, gl)
        tp += t; fp += f; fn += m
        b = best[keep]
        ious_all.extend(b.cpu().numpy().tolist())
        n += len(keep)
        tight += int((b >= 0.7).sum())
    if n == 0:
        return dict(n=0, recall=0.0, mean=0.0, median=0.0, tight=0, tight_frac=0.0, f1=0.0)
    a = np.array(ious_all)
    p = tp / (tp + fp) if tp + fp else 0.0
    r = tp / (tp + fn) if tp + fn else 0.0
    return dict(n=n, recall=r, mean=float(a.mean()), median=float(np.median(a)),
               tight=tight, tight_frac=tight / n,
               f1=2 * p * r / (p + r) if p + r else 0.0)


results = {}
for label, ckpt in (("SERVED", SERVED), ("v15_ep02", V15)):
    lab, pages = collect(ckpt, label)
    results[lab] = {t: stats(pages, t) for t in THRESHOLDS}
    print("collected %s" % lab)

print("\n%-12s %6s %8s %8s %8s %8s %8s" %
      ("model@thr", "npred", "recall", "meanIoU", "medIoU", "tight", "tight%"))
print("-" * 66)
for lab in ("SERVED", "v15_ep02"):
    for t in THRESHOLDS:
        s = results[lab][t]
        print("%-12s %6d %8.4f %8.4f %8.4f %8d %7.1f%%"
              % ("%s %.2f" % (lab, t), s["n"], s["recall"], s["mean"], s["median"],
                 s["tight"], 100 * s["tight_frac"]))
    print()

# ---- matched-recall comparison ----
target = results["SERVED"][0.08]["recall"]
print("=== MATCHED-RECALL COMPARISON (target recall = %.4f = served@0.08) ===" % target)
for lab in ("SERVED", "v15_ep02"):
    best_t = min(THRESHOLDS, key=lambda t: abs(results[lab][t]["recall"] - target))
    s = results[lab][best_t]
    print("  %-10s thr=%.2f  recall=%.4f  meanIoU=%.4f  medIoU=%.4f  tight=%d (%.1f%%)  F1=%.4f"
          % (lab, best_t, s["recall"], s["mean"], s["median"], s["tight"],
             100 * s["tight_frac"], s["f1"]))

sv = results["SERVED"][0.08]
v15 = results["v15_ep02"]
# find v15 threshold closest to served recall
vt = min(THRESHOLDS, key=lambda t: abs(v15[t]["recall"] - sv["recall"]))
vs = v15[vt]
print("\nINTERPRETATION")
print("  served@0.08 : %d preds, recall %.4f, meanIoU %.4f, tight(>=0.7) %d"
      % (sv["n"], sv["recall"], sv["mean"], sv["tight"]))
print("  v15@%.2f    : %d preds, recall %.4f, meanIoU %.4f, tight(>=0.7) %d"
      % (vt, vs["n"], vs["recall"], vs["mean"], vs["tight"]))
if vs["tight"] >= sv["tight"] and vs["mean"] < sv["mean"]:
    print("  -> v15 keeps AT LEAST as many tight boxes but adds a loose tail.")
    print("     The meanBestIoU drop is COVERAGE, not degraded localization.")
elif vs["tight"] < sv["tight"]:
    print("  -> v15 has FEWER tight boxes (%d vs %d). This IS real localization loss."
          % (vs["tight"], sv["tight"]))
else:
    print("  -> mixed; inspect the distribution further.")
