---
title: "Metrics and service objectives"
description: "Detect user pain before infrastructure alarms."
section: "Observability"
tags: ["observability", "request", "histogram", "window", "alert"]
---

# Metrics and service objectives

The fleet looks healthy while a small market experiences many checkout errors.

::request-flow{notes="Classify one operation against the service objective.|Place latency in a compatible distribution bucket.|Aggregate observations for a defined period.|Notify operators when budget consumption is unsustainable." actions="Measure,Group,Signal,Count" fork="2" branch="Error counter" reason="Track bad outcomes" steps="Request/Histogram/Window/Alert"}
::

## Design decision

Count eligible requests and good outcomes. Use bounded labels such as route and region. Combine histogram buckets before deriving percentiles. Compare recent failure rate with the fraction your objective permits.

**Worked estimate** · For a 99.9% target, a 1% failure rate burns budget ten times faster than the target allowance.

## 💡 Tips & Tricks

**Field check** · Use a short window to detect abrupt failures and a longer one for confirmation.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can averaging instance p99 values recover the fleet p99?

<details>
<summary>Check your reasoning</summary>

No. Percentiles lose the underlying distribution. Merge compatible histograms instead.

</details>
