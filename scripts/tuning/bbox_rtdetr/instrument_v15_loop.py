"""Instrumented replica of the v15 training loop.

Purpose: locate WHERE NaN originates -- forward preds, loss, or gradients --
and at which batch, with which pages. Mirrors v15 exactly:
  warm start served / bs=4 / accum=2 / AdamW lr=1e-5 wd=1e-4 / clip 0.1 / train()
Prints every batch's NaN counts so the first bad step is unambiguous.
"""
import json, os, torch
from PIL import Image
from torch.utils.data import Dataset, DataLoader
from torch.optim import AdamW
from transformers import RTDetrV2ForObjectDetection, RTDetrImageProcessor

SERVED = "/home/karlm/kodex/models/loras/kodex-vision-bbox-detector"
COCO = "/home/karlm/kodex/tuning/bbox_coco_20261223"
DEV = "cuda" if torch.cuda.is_available() else "cpu"
BS, ACCUM, LR, WD, CLIP = 4, 2, 1e-5, 1e-4, 0.1

proc = RTDetrImageProcessor.from_pretrained("PekingU/rtdetr_v2_r50vd")
proc.size = {"height": 960, "width": 960}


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
        img = Image.open(os.path.join(COCO, info["file_name"])).convert("RGB")
        anns = [{"category_id": a["category_id"], "bbox": a["bbox"],
                "area": a.get("area", a["bbox"][2] * a["bbox"][3]), "iscrowd": 0}
               for a in self.anns.get(self.ids[i], [])]
        return img, {"image_id": self.ids[i], "file_name": info["file_name"],
                    "annotations": anns, "orig_size": (info["height"], info["width"])}


def collate(batch):
    images = [b[0] for b in batch]
    targets = [{"image_id": b[1]["image_id"], "annotations": b[1]["annotations"],
               "orig_size": b[1]["orig_size"]} for b in batch]
    enc = proc(images=images, annotations=targets, return_tensors="pt")
    ids = [(b[1]["image_id"], b[1]["file_name"], len(b[1]["annotations"])) for b in batch]
    return enc.pixel_values, enc.labels, ids


model = RTDetrV2ForObjectDetection.from_pretrained(SERVED).to(DEV)
model.config.num_labels = 17
model.train()
opt = AdamW(model.parameters(), lr=LR, weight_decay=WD)
dl = DataLoader(CocoDS(os.path.join(COCO, "instances_train.json")), batch_size=BS,
                shuffle=True, collate_fn=collate, num_workers=0, drop_last=True)

print("batches/epoch = %d" % len(dl))
first_bad = None
for step, (px, labels, ids) in enumerate(dl):
    px = px.to(DEV)
    labels = [{k: (v.to(DEV) if torch.is_tensor(v) else v) for k, v in l.items()} for l in labels]

    out = model(pixel_values=px, labels=labels)
    pb = out.pred_boxes
    nan_pred = int(torch.isnan(pb).sum())
    inf_pred = int(torch.isinf(pb).sum())
    finite_loss = bool(torch.isfinite(out.loss))

    if nan_pred or inf_pred or not finite_loss:
        print("\n*** NaN/Inf at FORWARD, batch %d ***" % step)
        print("    loss=%s finite=%s  pred NaN=%d Inf=%d  pred shape=%s"
              % (out.loss.item() if finite_loss else "NaN/Inf", finite_loss, nan_pred, inf_pred, tuple(pb.shape)))
        print("    pixel_values NaN=%d Inf=%d min=%.4f max=%.4f"
              % (int(torch.isnan(px).sum()), int(torch.isinf(px).sum()),
                 float(px.min()), float(px.max())))
        for iid, fn, na in ids:
            print("      page id=%s %s  gt_boxes=%d" % (iid, fn, na))
        first_bad = step
        break

    loss = out.loss / ACCUM
    loss.backward()

    if (step + 1) % ACCUM == 0:
        gnan_b = sum(int(torch.isnan(p.grad).sum()) for p in model.parameters() if p.grad is not None)
        ginf_b = sum(int(torch.isinf(p.grad).sum()) for p in model.parameters() if p.grad is not None)
        torch.nn.utils.clip_grad_norm_(model.parameters(), CLIP)
        gnan_a = sum(int(torch.isnan(p.grad).sum()) for p in model.parameters() if p.grad is not None)
        if gnan_b or ginf_b or gnan_a:
            print("\n*** NaN/Inf in GRADIENTS at batch %d (before clip NaN=%d Inf=%d, after clip NaN=%d) ***"
                  % (step, gnan_b, ginf_b, gnan_a))
            for iid, fn, na in ids:
                print("      page id=%s %s  gt_boxes=%d" % (iid, fn, na))
            first_bad = step
            break
        opt.step()
        opt.zero_grad()

    if step % 20 == 0:
        print("  batch %3d  loss=%.4f  predNaN=%d  ok" % (step, float(out.loss), nan_pred))
    if step >= 250:
        break

if first_bad is None:
    print("\nNo NaN found in %d batches -- instability is not reproducing at this lr/clip." % (step + 1))
else:
    print("\nFirst bad batch = %d" % first_bad)
