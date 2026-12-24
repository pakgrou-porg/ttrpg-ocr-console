"""Pinpoint WHICH parameters get non-finite gradients and WHICH loss term explodes.

v15 crash chain established:
  forward finite -> backward yields Inf grads -> clip_grad_norm_ computes
  clip_coef = 0.1/Inf = 0 -> grads *= 0 -> Inf*0 = NaN -> poisoned weights ->
  next forward emits all-NaN pred_boxes -> matcher ValueError.

This run reports the offending parameter names and the per-layer loss breakdown.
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

torch.manual_seed(0)
for step, (px, labels, ids) in enumerate(dl):
    px = px.to(DEV)
    labels = [{k: (v.to(DEV) if torch.is_tensor(v) else v) for k, v in l.items()} for l in labels]
    out = model(pixel_values=px, labels=labels)

    if step < 4:
        print("\n--- batch %d loss_dict ---" % step)
        for k, v in sorted(out.loss_dict.items()):
            print("    %-28s %.4f  finite=%s" % (k, float(v.detach()), bool(torch.isfinite(v))))

    loss = out.loss / ACCUM
    loss.backward()

    if (step + 1) % ACCUM == 0:
        bad = []
        for n, p in model.named_parameters():
            if p.grad is None:
                continue
            ni = int(torch.isinf(p.grad).sum())
            nn_ = int(torch.isnan(p.grad).sum())
            if ni or nn_:
                bad.append((n, ni, nn_, tuple(p.shape)))
        if bad:
            print("\n*** batch %d: %d params with non-finite grads ***" % (step, len(bad)))
            for n, ni, nn_, shp in bad:
                print("    %-58s Inf=%d NaN=%d shape=%s" % (n, ni, nn_, shp))
            print("    pages: %s" % ", ".join(fn for _, fn, _ in ids))
            # what do the finite grads look like in the same module family?
            print("\n    grad magnitude stats (finite grads only):")
            mx = 0.0
            for n, p in model.named_parameters():
                if p.grad is None:
                    continue
                g = p.grad[torch.isfinite(p.grad)]
                if g.numel():
                    m = float(g.abs().max())
                    mx = max(mx, m)
            print("      max |finite grad| across model = %.4e" % mx)
            break
        opt.step()
        opt.zero_grad()
    if step >= 12:
        print("\nNo non-finite grads in first %d batches at this seed." % (step + 1))
        break
