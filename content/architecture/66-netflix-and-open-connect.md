---
title: "Netflix and Open Connect"
description: "Reduce long-distance traffic for popular video."
section: "Case studies"
tags: ["case studies", "playback request", "edge selection", "local appliance", "video player"]
---

# Netflix and Open Connect

## Published engineering account

Netflix describes Open Connect appliances deployed with internet providers to deliver video near viewers. Storage-oriented hardware and delivery capacity address different constraints.

[Read the engineering source](https://openconnect.netflix.com/en/appliances)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Start with an authorized playback session and its available renditions.|Choose a nearby location with the required segments and spare bandwidth.|Serve the bytes locally when possible. A miss moves load upstream.|Observe startup delay and stalls as the player changes quality." actions="Play,Select,Stream,Fail over,Stream" fork="2" branch="Alternate edge" reason="Local appliance unavailable" steps="Playback request/Edge selection/Local appliance/Video player"}
::

## Design decision

For a regional launch, separate playback authorization from segment delivery. Place popular renditions near demand before release and keep an alternate delivery path. A local miss increases upstream demand precisely when a title becomes popular.

**Worked estimate** · 100,000 viewers averaging 5 Mb/s consume 500 Gb/s. Serving 90% of bytes locally leaves 50 Gb/s upstream. A fall to 70% triples that to 150 Gb/s.

## 💡 Tips & Tricks

**Field check** · Measure bytes served locally, time to first frame and rebuffering. Simulate losing the busiest appliance before the premiere.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Why can a high request hit rate hide expensive misses?

<details>
<summary>Check your reasoning</summary>

Small manifest requests can hit while large video segments miss. Use byte-weighted hit rate to plan bandwidth and playback metrics to judge viewer experience.

</details>

**Related lesson** · [Browser caches and CDNs](/architecture/29-browser-caches-and-cdns)
