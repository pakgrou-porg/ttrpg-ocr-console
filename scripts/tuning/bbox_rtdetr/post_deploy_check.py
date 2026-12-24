#!/usr/bin/env python3
"""Post-deploy sanity for kodex-vision-bbox-detector (epoch_06 @ thr 0.65).

Checks across several real pages:
  - HTTP 200 / finish=stop
  - region count per page (GT density is ~8-11/page average; a wrong threshold
    shows up as hundreds)
  - MIN confidence across all regions. With thr=0.65 the floor should be ~65+.
    If we see regions at 8-20% confidence, the old 0.08 threshold is still live.
"""
import base64, glob, json, urllib.request, statistics

pages = sorted(glob.glob("/home/karlm/kodex/398/pages/*.png"))[:6]
if not pages:
    pages = sorted(glob.glob("/home/karlm/kodex/345/pages/*.png"))[:6]
if not pages:
    raise SystemExit("no page images found")

all_counts, all_confs, types = [], [], {}
fails = 0
for p in pages:
    b64 = base64.b64encode(open(p, "rb").read()).decode()
    mime = "image/png" if p.endswith(".png") else "image/jpeg"
    payload = {
        "model": "kodex-vision-bbox-detector",
        "messages": [{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": "data:%s;base64,%s" % (mime, b64)}},
            {"type": "text", "text": "Detect content regions."},
        ]}],
        "max_tokens": 2048,
    }
    req = urllib.request.Request("http://127.0.0.1:8765/v1/chat/completions",
                                data=json.dumps(payload).encode(),
                                headers={"Content-Type": "application/json"})
    try:
        r = urllib.request.urlopen(req, timeout=180)
        body = json.loads(r.read().decode())
        content = body["choices"][0]["message"]["content"]
        finish = body["choices"][0].get("finish_reason")
        data = json.loads(content)
        regs = data.get("regions", [])
        confs = [x.get("confidence", 0) for x in regs]
        for x in regs:
            types[x.get("type")] = types.get(x.get("type"), 0) + 1
        all_counts.append(len(regs))
        all_confs.extend(confs)
        print("  %-28s finish=%-5s regions=%3d  conf min=%s max=%s"
              % (p.split("/")[-1], finish, len(regs),
                 min(confs) if confs else "-", max(confs) if confs else "-"))
    except Exception as e:
        fails += 1
        print("  %-28s FAILED: %r" % (p.split("/")[-1], e))

print("\n=== SUMMARY over %d pages (%d failures) ===" % (len(pages), fails))
if all_counts:
    print("  regions/page : min=%d  median=%.1f  max=%d  mean=%.1f"
          % (min(all_counts), statistics.median(all_counts), max(all_counts),
             statistics.mean(all_counts)))
if all_confs:
    print("  confidence   : min=%s  median=%.1f  max=%s"
          % (min(all_confs), statistics.median(all_confs), max(all_confs)))
    print("  regions below 65%% confidence: %d  (expect ~0 if thr=0.65 is live)"
          % sum(1 for c in all_confs if c < 65))
print("  types seen   : %s" % ", ".join("%s=%d" % kv for kv in sorted(types.items(), key=lambda x: -x[1])))
print("\nVERDICT: %s" % ("PASS" if fails == 0 and all_counts and max(all_counts) < 60
                        and all_confs and min(all_confs) >= 60
                        else "REVIEW -- check threshold/resolution"))
