"""bbox v15 (epoch_06) deploy -- runs INSIDE kodex-train as root.

Handles the three things a naive copy gets wrong:
  1. preprocessor_config.json pins 640x640 (incumbent); epoch_06 was trained
     AND evaluated at 960x960 -> must be rewritten to 960x960.
  2. training_manifest.json best_score_threshold must go 0.08 -> 0.65.
  3. Rollback backup must be taken first and verified.

Idempotent-ish: refuses to run if the target already has the new sha.
"""
import hashlib
import json
import os
import shutil

LORAS = "/home/karlm/kodex/models/loras"
SERVE = os.path.join(LORAS, "kodex-vision-bbox-detector")
BAK = os.path.join(LORAS, ".bak-incumbent-kodex-vision-bbox-detector")
SRC = "/home/karlm/kodex/tuning/bbox_v15_ckpt_archive/epoch_06"

INCUMBENT_SHA = "d11175afc03d27b72e610cbecc71b27d94930d840efc725f0dcdce774d37e6f7"
NEW_SHA = "ea461035032dbae560593173e6378948d0ed1100a43079ae902ef9e265bd3c9c"
NEW_SIZE_BYTES = 171658996
NEW_RES = {"height": 960, "width": 960}
NEW_THRESHOLD = 0.65


def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as fh:
        for c in iter(lambda: fh.read(1 << 20), b""):
            h.update(c)
    return h.hexdigest()


def log(m):
    print(m, flush=True)


cur = sha(os.path.join(SERVE, "model.safetensors"))
log("current serving sha : %s" % cur)
if cur == NEW_SHA:
    log("already deployed epoch_06 -- aborting to avoid a pointless double-swap.")
    raise SystemExit(1)
if cur != INCUMBENT_SHA:
    log("UNEXPECTED: serving sha is neither incumbent nor new. Aborting.")
    raise SystemExit(1)

# ---- 1. rollback backup -------------------------------------------------
if os.path.exists(BAK):
    log("backup already exists at %s -- leaving it untouched" % BAK)
else:
    shutil.copytree(SERVE, BAK)
    log("backup written    : %s" % BAK)
bs = sha(os.path.join(BAK, "model.safetensors"))
assert bs == INCUMBENT_SHA, "backup sha mismatch: %s" % bs
log("backup sha verified: %s" % bs)

# ---- 2. swap weights + model config ------------------------------------
shutil.copy2(os.path.join(SRC, "model.safetensors"), os.path.join(SERVE, "model.safetensors"))
shutil.copy2(os.path.join(SRC, "config.json"), os.path.join(SERVE, "config.json"))
got = sha(os.path.join(SERVE, "model.safetensors"))
assert got == NEW_SHA, "deployed sha mismatch: %s != %s" % (got, NEW_SHA)
assert os.path.getsize(os.path.join(SERVE, "model.safetensors")) == NEW_SIZE_BYTES
log("deployed sha verified: %s" % got)

# ---- 3. preprocessor: 640 -> 960, everything else preserved ------------
pp_path = os.path.join(SERVE, "preprocessor_config.json")
with open(pp_path) as fh:
    pp = json.load(fh)
log("preprocessor size was: %sx%s" % (pp["size"]["height"], pp["size"]["width"]))
pp["size"] = dict(NEW_RES)
with open(pp_path, "w") as fh:
    json.dump(pp, fh, indent=2)
    fh.write("\n")
log("preprocessor size now: %sx%s" % (pp["size"]["height"], pp["size"]["width"]))

# ---- 4. manifest: threshold 0.08 -> 0.65, resolution 960 --------------
mf_path = os.path.join(SERVE, "training_manifest.json")
old_mf = {}
if os.path.exists(mf_path):
    with open(mf_path) as fh:
        old_mf = json.load(fh)
mf = {
    "timestamp_utc": "20261224T191500Z",
    "experiment_id": "bbox_v15_rtdetrv2_r50vd_warmstart_epoch06",
    "stage": "bbox_detection",
    "adapter_name": "kodex-vision-bbox-detector",
    "architecture": "RTDetrV2ForObjectDetection (warm-start fine-tune of the "
                    "served d11175af soup, 7 epochs, native HF loss)",
    "base_model": "PekingU/rtdetr_v2_r50vd",
    "image_resolution": "960x960",
    "best_score_threshold": NEW_THRESHOLD,
    "best_val_composite": 0.8338,
    "best_val_recall": 0.7903,
    "best_val_mean_iou": 0.8499,
    "per_class_f1_at_best_threshold": {"stat_block": 0.9910, "table": 0.2609},
    "safetensors_file": "model.safetensors",
    "safetensors_size_bytes": NEW_SIZE_BYTES,
    "safetensors_sha256": NEW_SHA,
    "previous_artifact_sha256": INCUMBENT_SHA,
    "rollback_path": BAK,
    "notes": "Threshold MUST stay 0.65. At 0.08 this model emits ~13x the regions "
             "and floods the bbox stage. Evaluated at own best-F1 threshold on "
             "128-page VAL; see docs/bbox-v15-finetune.md",
}
with open(mf_path, "w") as fh:
    json.dump(mf, fh, indent=2)
    fh.write("\n")
log("manifest threshold  : %s -> %s" % (old_mf.get("best_score_threshold"), NEW_THRESHOLD))
log("manifest resolution : %s -> %s" % (old_mf.get("image_resolution"), "960x960"))

# ---- final listing ------------------------------------------------------
log("\nfinal serving dir:")
for f in sorted(os.listdir(SERVE)):
    log("   %-28s %10d B" % (f, os.path.getsize(os.path.join(SERVE, f))))
log("\nDEPLOY WRITTEN. Worker restart is a separate, explicit step.")
