"""Scan COCO annotation GEOMETRY for things that make GIoU / L1 produce NaN.

Degenerate boxes (zero width/height, zero area), negative dims, or boxes that
fall outside the image bounds can make generalized_box_iou emit NaN, which then
poisons gradients -> clip_grad_norm_ spreads NaN to every parameter -> the next
forward pass returns all-NaN pred_boxes -> matcher ValueError.
"""
import json, os

COCO = "/home/karlm/kodex/tuning/bbox_coco_20261223"
names = None

for split in ("train", "val", "test"):
    d = json.load(open(os.path.join(COCO, "instances_%s.json" % split)))
    names = {c["id"]: c["name"] for c in d["categories"]}
    imgs = {i["id"]: i for i in d["images"]}
    zero_wh, zero_area, neg, oob, nan_geom = [], [], [], [], []
    for a in d["annotations"]:
        x, y, w, h = a["bbox"]
        im = imgs.get(a["image_id"])
        tag = "%s ann_cat=%s bbox=%s" % (im["file_name"] if im else "?", names.get(a["category_id"]), a["bbox"])
        if any(v != v for v in (x, y, w, h)):
            nan_geom.append(tag); continue
        if w <= 0 or h <= 0:
            (zero_wh if w == 0 or h == 0 else neg).append(tag)
        area = a.get("area", w * h)
        if area is not None and area <= 0 and w > 0 and h > 0:
            zero_area.append(tag + "  (area field=%s but w*h=%.2f)" % (area, w * h))
        if im and (x < 0 or y < 0 or x + w > im["width"] + 1 or y + h > im["height"] + 1):
            oob.append(tag + "  img=%dx%d" % (im["width"], im["height"]))

    print("\n=== %s: %d annotations ===" % (split, len(d["annotations"])))
    print("  NaN in bbox            : %d" % len(nan_geom))
    print("  zero width or height   : %d" % len(zero_wh))
    for t in zero_wh[:12]:
        print("     %s" % t)
    print("  negative dims          : %d" % len(neg))
    for t in neg[:12]:
        print("     %s" % t)
    print("  area field <= 0 (w,h>0): %d" % len(zero_area))
    for t in zero_area[:12]:
        print("     %s" % t)
    print("  out-of-image bounds    : %d" % len(oob))
    for t in oob[:12]:
        print("     %s" % t)

    # smallest boxes by area -- GIoU is least stable on tiny boxes
    sized = sorted([a for a in d["annotations"] if a["bbox"][2] > 0 and a["bbox"][3] > 0],
                  key=lambda a: a["bbox"][2] * a["bbox"][3])[:8]
    print("  smallest 8 boxes:")
    for a in sized:
        w, h = a["bbox"][2], a["bbox"][3]
        print("     %-28s %.2fx%.2f  area=%.2f" % (names.get(a["category_id"]), w, h, w * h))
