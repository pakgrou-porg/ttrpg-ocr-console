"""Validate the non-finite-gradient guard over a FULL epoch.

Fix for the v15 crash: check grads for Inf/NaN BEFORE clip_grad_norm_.
If any are non-finite, skip that optimizer step (zero and continue) rather than
letting clip_coef = CLIP/Inf = 0 turn Inf*0 into NaN and poison the weights.

Reports how often the guard fires. If skips are rare, the fix is safe and the
run is healthy. If skips are frequent, the LR/regime needs rethinking instead.
"""
import json, os, time, torch
from PIL import Image
from torch.utils.data import Dataset, DataLoader
from torch.optim import AdamW
from torch.optim.lr_scheduler import CosineAnnealingLR
from transformers import RTDetrV2ForObjectDetection, RTDetrImageProcessor

SERVED = "/home/karlm/kodex/models/loras/kodex-vision-bbox-detector"
COCO = "/home/karlm/kodex/tuning/bbox_coco_20261223"
DEV = "cuda" if torch.cuda.is_available() else "cpu"
BS, ACCUM, LR, MIN_LR, WD, CLIP, EPOCH = 4, 2, 1e-5, 5e-6, 1e-4, 0.1, 30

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
        return img, {"image_id": self.ids[i], "annotations": anns,
                    "orig_size": (info["height"], info["width"])}


def collate(batch):
    images = [b[0] for b in batch]
    targets = [{"image_id": b[1]["image_id"], "annotations": b[1]["annotations"],
               "orig_size": b[1]["orig_size"]} for b in batch]
    enc = proc(images=images, annotations=targets, return_tensors="pt")
    return enc.pixel_values, enc.labels


model = RTDetrV2ForObjectDetection.from_pretrained(SERVED).to(DEV)
model.config.num_labels = 17
model.train()
opt = AdamW(model.parameters(), lr=LR, weight_decay=WD)
sched = CosineAnnealingLR(opt, T_max=EPOCH, eta_min=MIN_LR)
dl = DataLoader(CocoDS(os.path.join(COCO, "instances_train.json")), batch_size=BS,
                shuffle=True, collate_fn=collate, num_workers=0, drop_last=True)

steps = skipped = 0
tot = 0.0
bad_layers = {}
t0 = time.time()
print("epoch of %d batches with non-finite-grad guard" % len(dl), flush=True)

for step, (px, labels) in enumerate(dl):
    px = px.to(DEV)
    labels = [{k: (v.to(DEV) if torch.is_tensor(v) else v) for k, v in l.items()} for l in labels]
    out = model(pixel_values=px, labels=labels)
    if not torch.isfinite(out.loss):
        skipped += 1
        opt.zero_grad()
        print("  batch %d: non-finite LOSS, skipped" % step, flush=True)
        continue
    (out.loss / ACCUM).backward()

    if (step + 1) % ACCUM == 0:
        nonfinite = []
        for n, p in model.named_parameters():
            if p.grad is None:
                continue
            if not torch.isfinite(p.grad).all():
                ni = int(torch.isinf(p.grad).sum()) + int(torch.isnan(p.grad).sum())
                nonfinite.append((n, ni))
        if nonfinite:
            skipped += 1
            for n, c in nonfinite:
                bad_layers[n] = bad_layers.get(n, 0) + 1
            opt.zero_grad()
            if skipped <= 6:
                print("  batch %d: skipped (%s)" % (step, ", ".join("%s x%d" % t for t in nonfinite[:3])), flush=True)
            continue
        torch.nn.utils.clip_grad_norm_(model.parameters(), CLIP)
        opt.step()
        opt.zero_grad()
        steps += 1
        tot += float(out.loss.detach())
    if step % 30 == 0:
        print("  batch %3d loss=%.4f steps=%d skipped=%d (%.0fs)"
              % (step, float(out.loss.detach()), steps, skipped, time.time() - t0), flush=True)

sched.step()
print("\n=== ONE EPOCH WITH GUARD ===")
print("optimizer steps taken : %d" % steps)
print("steps skipped (guard) : %d  (%.1f%%)" % (skipped, 100.0 * skipped / max(1, steps + skipped)))
print("mean loss (taken)     : %.4f" % (tot / max(1, steps)))
print("elapsed               : %.0fs" % (time.time() - t0))
print("offending layers:")
for n, c in sorted(bad_layers.items(), key=lambda x: -x[1]):
    print("   %-58s %d times" % (n, c))
print("\nVERDICT: %s" % ("guard fires rarely -> safe to run full training"
                        if skipped <= (steps + skipped) * 0.10
                        else "guard fires often -> LR/regime needs rethinking, not just a guard"))
