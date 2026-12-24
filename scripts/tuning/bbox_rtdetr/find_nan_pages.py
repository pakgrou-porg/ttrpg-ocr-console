"""Find the page that makes RT-DETR v2 emit all-NaN predictions.

boxes1 in the crash = center_to_corners_format(out.pred_boxes) -> predictions.
Served weights are finite (they score 0.5787), so NaN preds => NaN in pixel_values
(or a corrupt/odd image the processor chokes on). Scan every TRAIN page.
"""
import json, os
import numpy as np
import torch
from PIL import Image
from transformers import RTDetrImageProcessor

COCO = "/home/karlm/kodex/tuning/bbox_coco_20261223"
proc = RTDetrImageProcessor.from_pretrained("PekingU/rtdetr_v2_r50vd")
proc.size = {"height": 960, "width": 960}

for split in ("train", "val"):
    d = json.load(open(os.path.join(COCO, "instances_%s.json" % split)))
    anns_by = {}
    for a in d["annotations"]:
        anns_by.setdefault(a["image_id"], []).append(a)
    bad_nan, bad_corrupt, bad_zero, bad_meta = [], [], [], []
    print("\n=== %s: %d pages ===" % (split, len(d["images"])))
    for im in d["images"]:
        p = os.path.join(COCO, im["file_name"])
        # integrity
        try:
            img = Image.open(p).convert("RGB")
        except Exception as e:
            bad_corrupt.append((im["file_name"], repr(e)[:80]))
            continue
        w, h = img.size
        if (w, h) != (im["width"], im["height"]):
            bad_meta.append((im["file_name"], "declared %dx%d actual %dx%d"
                           % (im["width"], im["height"], w, h)))
        arr = np.asarray(img, dtype=np.float32)
        if not np.isfinite(arr).all():
            bad_nan.append((im["file_name"], "non-finite pixels: %d" % int((~np.isfinite(arr)).sum())))
            continue
        # processor output
        try:
            enc = proc(images=[img], return_tensors="pt")["pixel_values"]
            if torch.isnan(enc).any():
                bad_nan.append((im["file_name"], "NaN in pixel_values: %d" % int(torch.isnan(enc).sum())))
            if torch.isinf(enc).any():
                bad_nan.append((im["file_name"], "Inf in pixel_values: %d" % int(torch.isinf(enc).sum())))
        except Exception as e:
            bad_corrupt.append((im["file_name"], "processor error: " + repr(e)[:80]))
        if len(anns_by.get(im["id"], [])) == 0:
            bad_zero.append(im["file_name"])
    print("  NaN/Inf pixels or processor output : %d" % len(bad_nan))
    for f, why in bad_nan[:15]:
        print("     %s  <- %s" % (f, why))
    print("  corrupt / processor errors        : %d" % len(bad_corrupt))
    for f, why in bad_corrupt[:15]:
        print("     %s  <- %s" % (f, why))
    print("  declared-vs-actual size mismatch  : %d" % len(bad_meta))
    for f, why in bad_meta[:15]:
        print("     %s  <- %s" % (f, why))
    print("  pages with ZERO GT annotations    : %d" % len(bad_zero))
    for f in bad_zero[:15]:
        print("     %s" % f)
