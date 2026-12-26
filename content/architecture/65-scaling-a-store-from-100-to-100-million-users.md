---
title: "Scaling a store from 100 to 100 million users"
description: "Evolve only when a measured constraint changes."
section: "Cost and evolution"
tags: ["cost and evolution", "storefront", "order authority", "fulfillment", "reporting"]
---

# Scaling a store from 100 to 100 million users

A store grows through seven demand stages. Registered users give context, while active sessions and work per session determine capacity.

::request-flow{notes="Cache public browsing independently from checkout.|Keep reservation decisions under one authority.|Move slow delivery work behind durable jobs.|Build summaries separately from the critical purchase path." actions="Submit,Confirm,Report,Publish,Project" fork="2" branch="Order events" reason="Update the read model" steps="Storefront/Order authority/Fulfillment/Reporting"}
::

## Design decision

At 100 users start with one application and transactional store. At 1,000 inspect slow queries. At 10,000 cache public reads. At 100,000 replicate stateless workers and queue exports. At one million isolate checkout. At ten million partition hot data if necessary. At 100 million test regional evacuation and independent failure domains.

**Worked estimate** · If 1% of 100 million users arrive over 600 seconds and generate 12 calls each, the average is 20,000 RPS during that interval. A threefold peak means 60,000 RPS.

## Capacity lab

Set the measured rate per host, then remove one host from service. Find the smallest fleet that can still serve the peak. This model assumes even routing, steady arrival rates, a queue with room to grow and no shared bottleneck. At exact equality there is no margin to drain existing work.

::capacity-lab
::

## 💡 Tips & Tricks

**Field check** · Keep a decision record for each move. Capture the measured bottleneck, rejected alternatives and a rollback trigger.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Must a million-user store use microservices?

<details>
<summary>Check your reasoning</summary>

No. A low-frequency workload can fit a modular monolith. Measure peak work, ownership pressure and failure impact first.

</details>
