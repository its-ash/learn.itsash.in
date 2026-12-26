---
title: "Build vs buy"
description: "Include maintenance and exit costs in a platform decision."
section: "Cost and evolution"
tags: ["cost and evolution", "requirements", "pilot", "cost model", "exit test"]
---

# Build vs buy

A team must choose between a managed queue and operating its own cluster.

::request-flow{notes="Specify the capabilities and recovery time you require.|Test representative workloads on both candidates.|Include operator time, support and upgrades.|Export sample data and measure the cost of migration." actions="Gather,Measure,Compare,Export" fork="2" branch="Exit rehearsal" reason="Validate portability" steps="Requirements/Pilot/Cost model/Exit test"}
::

## Design decision

Compare engineering time, upgrades, incident ownership, data portability and support guarantees. Model a three-year horizon and test exporting representative data. Self-host when required control or scale justifies operating responsibility.

**Worked estimate** · A service costing 2,000/month costs 72,000 over 36 months. A 30,000 build plus 1,500/month costs 84,000 before any migration.

## 💡 Tips & Tricks

**Field check** · Test recovery and export during a pilot. Document which proprietary features create switching costs.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a lower infrastructure invoice prove self-hosting wins?

<details>
<summary>Check your reasoning</summary>

Include the staffing and interruption cost of running a reliable service.

</details>
