---
title: "Live and on-demand video"
description: "Choose segment size under a playback delay budget."
section: "Design challenges"
tags: ["design challenges", "encoder", "packager", "cdn", "adaptive player"]
---

# Live and on-demand video

Design a concert stream with replay. Viewers have different connections and a short venue uplink interruption should not destroy the recording.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Generate quality variants sharing keyframe boundaries.|Publish each completed segment before advertising it.|Share segment bytes across viewers close to demand.|Adapt quality using measured delivery speed and buffer depth." actions="Encode,Publish,Stream,Record" fork="2" branch="Replay archive" reason="Keep segments for later" steps="Encoder/Packager/CDN/Adaptive player"}
::

Encode aligned quality levels. Publish segments and manifests through an edge cache. Keep a local source recording for replay repairs. Shorter segments reduce potential buffering delay but increase request overhead.

**Worked estimate** · For 120,000 viewers pulling two-second segments, expect about 60,000 segment requests/s before playlist refreshes. Halving duration doubles that request rate.

</details>

## 💡 Tips & Tricks

**Field check** · Measure startup time and rebuffering by network cohort. Test delayed manifests and missing quality variants.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Will reducing segment duration alone guarantee low latency?

<details>
<summary>Check your reasoning</summary>

Encoder buffering, publication delay, cache freshness and player buffering all contribute. Budget the full path.

</details>

**Related lesson** · [Stateless sessions](/architecture/18-stateless-sessions)
