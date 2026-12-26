---
title: "Public API gateway"
description: "Protect one shared backend from uneven clients."
section: "Design challenges"
tags: ["design challenges", "public endpoint", "identity", "quota", "upstream"]
---

# Public API gateway

Design a gateway serving 400 partners. One export consumes the same database time as 50 status requests.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Classify the route and reject oversized requests.|Resolve the authenticated partner.|Charge cost units appropriate to this operation.|Forward a bounded deadline and verified context." actions="Verify,Check,Route,Reject" fork="3" branch="Backoff" reason="Reject excess traffic" steps="Public endpoint/Identity/Quota/Upstream"}
::

Assign weighted costs, limit per-tenant and global outstanding work and forward only verified context. Set route-specific deadlines. Put long exports behind durable job IDs. Enforce object permissions in the owning service.

**Worked estimate** · A 1,000-unit/s budget permits 20 exports/s or 1,000 status reads/s. Ten exports/s leave 500 units/s for reads.

</details>

## 💡 Tips & Tricks

**Field check** · Track accepted cost units alongside raw request count. Keep a last known good routing configuration.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can one request limit fairly handle all endpoints?

<details>
<summary>Check your reasoning</summary>

A cheap and an expensive request consume different resources. Weight by measured cost and isolate workloads with separate limits.

</details>

**Related lesson** · [API gateways](/architecture/59-api-gateways)
