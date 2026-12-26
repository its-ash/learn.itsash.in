---
title: "Cloud placement and edge compute"
description: "Move latency-sensitive work closer to users."
section: "Infrastructure"
tags: ["infrastructure", "browser", "edge function", "regional api", "home database"]
---

# Cloud placement and edge compute

A global catalog spends most response time crossing oceans for small public lookups.

::request-flow{notes="Measure where the user starts the request.|Serve reusable content near the viewer.|Combine remote lookups into a single regional request.|Keep authoritative updates close to the data owner." actions="Request,Forward,Query,Hit" fork="2" branch="Local response" reason="Serve a cached object" steps="Browser/Edge function/Regional API/Home database"}
::

## Design decision

Serve immutable data at the edge and keep authoritative updates near the database. Replicate versioned configuration. Avoid moving a handler that still performs many serial calls to a distant region.

**Worked estimate** · Three serial 90 ms round trips cost 270 ms. One batched regional call can remove two crossings.

## 💡 Tips & Tricks

**Field check** · Trace the complete dependency chain and price inter-region egress. Observe configuration propagation lag.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can moving code closer to the browser slow a request?

<details>
<summary>Check your reasoning</summary>

Yes. The dominant distance may be from the new compute location to the data owner.

</details>
