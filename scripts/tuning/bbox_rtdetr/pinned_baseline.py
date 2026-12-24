"""PINNED BASELINE for the v15 exit gate.

Measures the SERVED kodex-vision-bbox-detector checkpoint under exactly the
conditions v15 will be evaluated under:
  - ALL 128 VAL pages (not the 24-page sample)
  - threshold sweep 0.05 / 0.08 / 0.15 / 0.25  (one forward pass, filter by score)
  - global greedy F1 using v14's OWN matching logic (IoU-ordered argmax), so the
    number is directly comparable to the 0.7221 already reported
  - per-class F1, macro over classes with GT>0, reported BOTH with and without
    `sidebar` (zero-GT class A0 excluded)

This is the apples-to-apples reference. v15 must beat THESE numbers at the SAME
threshold, not the best-of-sweep against a single-threshold baseline.
"""
import json, os, sys, hashlib, numpy as np, torch
from PIL import Image
from transformers import RTDetrV2ForObjectDetection, RTDetrImageProcessor
from torchvision.ops import box_iou

COCO = "/home/karlm/kodex/tuning/bbox_coco_20261223"
SERVED = "/home/karlm/kodex/models/loras/kodex-vision-bbox-detector"
# --- checkpoint under test: argv[1] = ckpt dir, argv[2] = label -------------
# REQUIRED: without this the script always scores the SERVED model, so "run
# pinned_baseline.py verbatim" on a v15 checkpoint silently re-scores the
# baseline instead. Pass the v15 ckpt dir explicitly.
CKPT = sys.argv[1] if len(sys.argv) > 1 else SERVED
LABEL = sys.argv[2] if len(sys.argv) > 2 else os.path.basename(CKPT.rstrip("/"))
DEV = "cuda" if torch.cuda.is_available() else "cpu"
THRESHOLDS = [0.05, 0.08, 0.15, 0.25]
LOW = min(THRESHOLDS)
INPUT_SIZE = 960
EXCLUDE = {"sidebar"}

proc = RTDetrImageProcessor.from_pretrained("PekingU/rtdetr_v2_r50vd")
proc.size = {"height": INPUT_SIZE, "width": INPUT_SIZE}
model = RTDetrV2ForObjectDetection.from_pretrained(CKPT).to(DEV).eval()


def ckpt_sha(path):
    f = os.path.join(path, "model.safetensors")
    if not os.path.exists(f):
        return "no model.safetensors at " + f
    h = hashlib.sha256()
    with open(f, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

d = json.load(open(f"{COCO}/instances_val.json"))
names = {c["id"]: c["name"] for c in d["categories"]}
anns_by = {}
for a in d["annotations"]:
    anns_by.setdefault(a["image_id"], []).append(a)


def v14_greedy(db, dl, gb, gl):
    """v14's exact matching: IoU-ordered global argmax while max > 0.5.
    Returns list of (pred_label, gt_label_or_None) match records + matched set."""
    records = []
    if len(gl) == 0:
        return [(int(dl[i]), None) for i in range(len(db))], set()
    ious = box_iou(db, gb)
    matched = set()
    while ious.numel() and float(ious.max()) > 0.5:
        r, c = np.unravel_index(int(ious.argmax()), ious.shape)
        records.append((int(dl[r]), int(gl[c])))
        matched.add(c)
        ious[r, :] = -1
        ious[:, c] = -1
    for i in range(len(db)):
        if not any(rec[0] == int(dl[i]) for rec in records):
            records.append((int(dl[i]), None))
    for c in range(len(gl)):
        if c not in matched:
            records.append((None, int(gl[c])))
    return records, matched


pages = d["images"]
print("CKPT   : %s" % CKPT)
print("LABEL  : %s" % LABEL)
print("SHA256 : %s" % ckpt_sha(CKPT))
print("pages=%d  thresholds=%s  input=%d  excluding=%s" % (len(pages), THRESHOLDS, INPUT_SIZE, EXCLUDE))

# cache per-page raw dets + GT once
cache = []
with torch.no_grad():
    for n, im in enumerate(pages):
        W, H = im["width"], im["height"]
        img = Image.open(os.path.join(COCO, im["file_name"])).convert("RGB")
        px = proc(images=[img], return_tensors="pt")["pixel_values"].to(DEV)
        det = proc.post_process_object_detection(
            model(pixel_values=px),
            target_sizes=torch.tensor([[H, W]], dtype=torch.float32, device=DEV),
            threshold=LOW)
        det = det[0] if isinstance(det, (list, tuple)) else det

        def _t(x, dtype=torch.float32):
            if torch.is_tensor(x):
                return x.to(DEV).to(dtype)
            return torch.tensor(x, dtype=dtype, device=DEV)

        anns = anns_by.get(im["id"], [])
        gb = _t([a["bbox"] for a in anns]) if anns \
            else torch.zeros((0, 4), device=DEV)
        gb = torch.stack([gb[:, 0], gb[:, 1], gb[:, 0] + gb[:, 2], gb[:, 1] + gb[:, 3]], dim=-1) \
            if len(gb) else gb
        gl = _t([a["category_id"] for a in anns], torch.long) if anns \
            else torch.zeros((0,), dtype=torch.long, device=DEV)
        cache.append((_t(det["boxes"]), _t(det["scores"]), _t(det["labels"], torch.long), gb, gl))
        if (n + 1) % 32 == 0:
            print("  forward %d/%d" % (n + 1, len(pages)))

print("\n%-8s %7s %7s %7s %8s %9s %10s %11s" %
      ("thr", "F1glob", "P", "R", "meanBIoU", "macroF1", "macroF1*", "excluded"))
print("-" * 82)
SWEEP = {}
for t in THRESHOLDS:
    tp = fp = fn = 0
    per = {}
    bio = []
    for db, ds_, dl, gb, gl in cache:
        keep = (ds_ >= t).nonzero().flatten()
        dbk, dsk, dlk = db[keep], ds_[keep], dl[keep]
        if len(dbk) and len(gb):
            bio.append(float(box_iou(dbk, gb).max(dim=1).values.mean()))
        recs, _ = v14_greedy(dbk, dlk, gb, gl)
        for pl, gcl in recs:
            cid = gcl if gcl is not None else pl
            per.setdefault(cid, [0, 0, 0])
            if pl is not None and gcl is not None and pl == gcl:
                tp += 1
                per[cid][0] += 1
            elif pl is not None:
                fp += 1
                per[cid][1] += 1
            else:
                fn += 1
                per[cid][2] += 1
    p = tp / (tp + fp) if tp + fp else 0.0
    r = tp / (tp + fn) if tp + fn else 0.0
    f = 2 * p * r / (p + r) if p + r else 0.0
    macro_all, macro_ex = [], []
    for cid, v in per.items():
        den = 2 * v[0] + v[1] + v[2]
        if den <= 0:
            continue
        f1c = 2 * v[0] / den
        macro_all.append(f1c)
        if names.get(cid, "") not in EXCLUDE:
            macro_ex.append(f1c)
    mA = float(np.mean(macro_all)) if macro_all else 0.0
    mE = float(np.mean(macro_ex)) if macro_ex else 0.0
    print("%-8.2f %7.4f %7.4f %7.4f %8.3f %9.4f %10.4f %11s"
          % (t, f, p, r, float(np.mean(bio)) if bio else 0.0, mA, mE, "sidebar"))
    SWEEP[t] = {"f1": f, "precision": p, "recall": r,
                "mean_best_iou": float(np.mean(bio)) if bio else 0.0,
                "macro_f1": mA, "macro_f1_excl_sidebar": mE}

print("\n=== per-class F1 @ thr=0.08 (GT count) ===")
t = 0.08
per = {}
gtc = {}
for db, ds_, dl, gb, gl in cache:
    keep = (ds_ >= t).nonzero().flatten()
    dbk, dlk = db[keep], dl[keep]
    for cid in gl.tolist():
        gtc[cid] = gtc.get(cid, 0) + 1
    recs, _ = v14_greedy(dbk, dlk, gb, gl)
    for pl, gcl in recs:
        cid = gcl if gcl is not None else pl
        per.setdefault(cid, [0, 0, 0])
        if pl is not None and gcl is not None and pl == gcl:
            per[cid][0] += 1
        elif pl is not None:
            per[cid][1] += 1
        else:
            per[cid][2] += 1
rows = []
for cid, v in per.items():
    den = 2 * v[0] + v[1] + v[2]
    f1c = 2 * v[0] / den if den else 0.0
    rows.append((names.get(cid, str(cid)), f1c, gtc.get(cid, 0)))
for nm, f1c, g in sorted(rows, key=lambda x: -x[1]):
    print("  %-14s F1=%.4f  GT=%d" % (nm, f1c, g))
print("\nsidebar GT count in VAL = %d  (confirms zero-GT exclusion)" % gtc.get(
    [k for k, v in names.items() if v == "sidebar"][0], 0) if any(v == "sidebar" for v in names.values()) else "sidebar not in category list")

# --- machine-readable line for the training loop (--json) -------------------
# Same computation path as the human table above; nothing re-derived here.
if "--json" in sys.argv:
    payload = {
        "ckpt": CKPT,
        "label": LABEL,
        "sha256": ckpt_sha(CKPT),
        "pages": len(pages),
        "threshold": 0.08,
        "global": SWEEP.get(0.08, {}),
        "per_class": {nm: {"f1": round(f1c, 4), "gt": g} for nm, f1c, g in rows},
    }
    print("JSON: " + json.dumps(payload))
