"""Definitive v15 evaluation: each checkpoint at its OWN best-F1 threshold.

The locked gate compared everything at thr=0.08, which is threshold-coupled to
prediction volume and penalises a more willing detector. It also selected "best"
by F1 alone, which picked epoch 0 -- the checkpoint where stat_block is dead.

This scores every archived checkpoint at its own best-F1 operating point and
reports recall, mean/median IoU, tight-box count (IoU>=0.7), and the two
classes that matter (stat_block, table).
"""
import json, os, glob
import numpy as np
import torch
from PIL import Image
from transformers import RTDetrV2ForObjectDetection, RTDetrImageProcessor
from torchvision.ops import box_iou

COCO = "/home/karlm/kodex/tuning/bbox_coco_20261223"
ARC = "/home/karlm/kodex/tuning/bbox_v15_ckpt_archive"
SERVED = "/home/karlm/kodex/models/loras/kodex-vision-bbox-detector"
DEV = "cuda" if torch.cuda.is_available() else "cpu"
LOW = 0.05
SWEEP = [0.05, 0.08, 0.12, 0.15, 0.20, 0.25, 0.30, 0.35, 0.45, 0.55, 0.65, 0.75]

proc = RTDetrImageProcessor.from_pretrained("PekingU/rtdetr_v2_r50vd")
proc.size = {"height": 960, "width": 960}
d = json.load(open(f"{COCO}/instances_val.json"))
names = {c["id"]: c["name"] for c in d["categories"]}
anns_by = {}
for a in d["annotations"]:
    anns_by.setdefault(a["image_id"], []).append(a)


def v14_match(db, dl, gb, gl):
    if len(gl) == 0:
        return 0, len(db), 0, {}
    if len(db) == 0:
        return 0, 0, len(gl), {}
    ious = box_iou(db, gb)
    tp = fp = 0
    per = {}
    matched = set()
    while ious.numel() and float(ious.max()) > 0.5:
        r, c = np.unravel_index(int(ious.argmax()), ious.shape)
        cid = int(gl[c])
        per.setdefault(cid, [0, 0, 0])
        if int(dl[r]) == cid:
            tp += 1
            per[cid][0] += 1
        else:
            fp += 1
            per[cid][1] += 1
        matched.add(c)
        ious[r, :] = -1
        ious[:, c] = -1
    fn = len(gl) - len(matched)
    fp += len(db) - len(matched)
    for c in range(len(gl)):
        if c not in matched:
            per.setdefault(int(gl[c]), [0, 0, 0])[2] += 1
    return tp, fp, fn, per


def collect(ckpt):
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
            if len(gb):
                gb = torch.stack([gb[:, 0], gb[:, 1], gb[:, 0] + gb[:, 2], gb[:, 1] + gb[:, 3]], -1)
            gl = torch.tensor([a["category_id"] for a in anns], dtype=torch.long, device=DEV) \
                if anns else torch.zeros((0,), dtype=torch.long, device=DEV)
            best = box_iou(bx, gb).max(dim=1).values if len(bx) and len(gb) \
                else torch.zeros(len(bx), device=DEV)
            pages.append((bx, sc, lb, best, gb, gl))
    del model
    torch.cuda.empty_cache()
    return pages


def at(pages, thr):
    tp = fp = fn = n = tight = 0
    per = {}
    ious_all = []
    for bx, sc, lb, best, gb, gl in pages:
        keep = (sc >= thr).nonzero().flatten()
        if len(keep) == 0:
            continue
        t, f, m, p = v14_match(bx[keep], lb[keep], gb, gl)
        tp += t; fp += f; fn += m
        for k, v in p.items():
            per.setdefault(k, [0, 0, 0])
            for i in range(3):
                per[k][i] += v[i]
        b = best[keep]
        ious_all.extend(b.cpu().numpy().tolist())
        n += len(keep)
        tight += int((b >= 0.7).sum())
    p_ = tp / (tp + fp) if tp + fp else 0.0
    r_ = tp / (tp + fn) if tp + fn else 0.0
    f_ = 2 * p_ * r_ / (p_ + r_) if p_ + r_ else 0.0
    a = np.array(ious_all) if ious_all else np.zeros(1)
    def cf(cid):
        v = per.get(cid, [0, 0, 0])
        den = 2 * v[0] + v[1] + v[2]
        return 2 * v[0] / den if den else 0.0
    sb_id = [k for k, v in names.items() if v == "stat_block"][0]
    tb_id = [k for k, v in names.items() if v == "table"][0]
    return dict(thr=thr, n=n, f1=f_, precision=p_, recall=r_, mean=float(a.mean()),
                median=float(np.median(a)), tight=tight,
                stat_block=cf(sb_id), table=cf(tb_id))


ckpts = [("SERVED", SERVED)]
for p in sorted(glob.glob(os.path.join(ARC, "*"))):
    if os.path.isdir(p):
        ckpts.append((os.path.basename(p), p))

print("%-12s %6s %8s %8s %8s %8s %8s %8s %8s" %
      ("ckpt", "bestthr", "F1", "recall", "meanIoU", "medIoU", "tight", "stat_bl", "table"))
print("-" * 82)
rows = []
for label, path in ckpts:
    pages = collect(path)
    scored = [at(pages, t) for t in SWEEP]
    best = max(scored, key=lambda s: s["f1"])
    rows.append((label, best))
    print("%-12s %6.2f %8.4f %8.4f %8.4f %8.4f %8d %8.4f %8.4f"
          % (label, best["thr"], best["f1"], best["recall"], best["mean"],
             best["median"], best["tight"], best["stat_block"], best["table"]), flush=True)

sv = dict(rows)["SERVED"]
print("\n=== vs SERVED at each model's own best-F1 threshold ===")
print("%-12s %8s %8s %8s %8s %8s %8s" %
      ("ckpt", "dF1", "dRecall", "dIoU", "dMedIoU", "dstat_bl", "dtable"))
for label, b in rows:
    if label == "SERVED":
        continue
    print("%-12s %+8.4f %+8.4f %+8.4f %+8.4f %+8.4f %+8.4f"
          % (label, b["f1"] - sv["f1"], b["recall"] - sv["recall"],
             b["mean"] - sv["mean"], b["median"] - sv["median"],
             b["stat_block"] - sv["stat_block"], b["table"] - sv["table"]))

overall = max([r for r in rows if r[0] != "SERVED"], key=lambda r: r[1]["f1"])
print("\nBEST v15 CHECKPOINT BY OWN-THRESHOLD F1: %s (thr %.2f, F1 %.4f, stat_block %.4f, table %.4f)"
      % (overall[0], overall[1]["thr"], overall[1]["f1"], overall[1]["stat_block"], overall[1]["table"]))
json.dump({l: b for l, b in rows}, open("/home/karlm/v15_own_threshold_eval.json", "w"), indent=2)
print("saved /home/karlm/v15_own_threshold_eval.json")
