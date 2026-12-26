---
title: "From users to requests"
description: "Estimate peak demand before picking infrastructure."
section: "Foundations"
tags: ["foundations", "visitor", "browser", "api", "database"]
---

# From users to requests

A store has 100,000 registered buyers. Only 5% arrive in the busiest ten minutes. Each loads six pages and each page sends four API requests.

::request-flow{notes="Count people active during the busiest window.|Multiply visits by pages and calls per page.|Separate cheap reads from expensive checkout requests.|Count actual queries per call before sizing the database." actions="Open,Request,Query,Hit" fork="2" branch="CDN" reason="Cached assets skip the API" steps="Visitor/Browser/API/Database"}
::

## Design decision

Start with the active cohort. Multiply visits by work per visit and divide by elapsed seconds. Count retries separately from useful operations.

**Worked estimate** · 5,000 × 6 × 4 / 600 = 200 requests per second (RPS). A fivefold burst needs 1,000 RPS.

## Capacity lab

Set the measured rate per host, then remove one host from service. Find the smallest fleet that can still serve the peak. This model assumes even routing, steady arrival rates, a queue with room to grow and no shared bottleneck. At exact equality there is no margin to drain existing work.

::capacity-lab
::

## 💡 Tips & Tricks

**Field check** · Count requests by endpoint. A checkout can cost more than a dozen image lookups.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does doubling registered accounts double peak load?

<details>
<summary>Check your reasoning</summary>

Only if the active fraction and timing stay fixed. A scheduled sale can concentrate unchanged demand into a shorter interval.

</details>
