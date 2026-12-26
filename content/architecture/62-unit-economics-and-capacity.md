---
title: "Unit economics and capacity"
description: "Compare designs at the same service level."
section: "Cost and evolution"
tags: ["cost and evolution", "usage", "resource totals", "allocated cost", "business unit"]
---

# Unit economics and capacity

A smaller fleet looks cheaper until rising retries reduce completed orders.

::request-flow{notes="Count unique successful outcomes separately from attempts.|Measure storage, compute and network consumption.|Assign direct and shared costs consistently.|Divide total cost by the outcomes delivered." actions="Measure,Price,Divide,Allocate,Divide" fork="2" branch="Shared costs" reason="Allocate overhead" steps="Usage/Resource totals/Allocated cost/Business unit"}
::

## Design decision

Divide total operating cost by successful business outcomes. Include idle capacity, data transfer, storage and on-call effort. Track marginal cost separately from fixed commitments. Compare candidates at equivalent availability and latency.

**Worked estimate** · A monthly cost of 12,000 for 600,000 successful orders is 0.02 per order. At 400,000 orders the same bill costs 0.03 each.

## 💡 Tips & Tricks

**Field check** · Report cost per tenant and per workload class. Heavy users can hide behind fleet averages.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a lower cost per request always improve economics?

<details>
<summary>Check your reasoning</summary>

Retries inflate request counts. Count unique successful outcomes instead.

</details>
