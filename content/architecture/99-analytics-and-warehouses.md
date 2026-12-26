---
title: "Analytics and warehouses"
description: "Recompute trustworthy reports from changing source data."
section: "Design challenges"
tags: ["design challenges", "change capture", "raw files", "transform", "warehouse"]
---

# Analytics and warehouses

Design daily order revenue reports with late refunds and corrected exchange rates. Analysts need reproducible historical totals.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Capture source changes with their original versions.|Keep a replayable input independent of reporting tables.|Aggregate child records to the intended grain before joining.|Reconcile published totals against the source." actions="Capture,Process,Load,Retain" fork="2" branch="Replay store" reason="Retain raw input" steps="Change capture/Raw files/Transform/Warehouse"}
::

Retain immutable source events with ingestion versions. Define the grain of each fact table. Join one record per intended dimension version, build incremental partitions and publish after reconciling totals. Version the metric definition.

**Worked estimate** · Ten million orders joined directly to three items and two payment attempts each produce 60 million rows. Summing order totals after this join can overstate them sixfold.

</details>

## 💡 Tips & Tricks

**Field check** · Aggregate each child table to order grain before joining. Compare row counts and totals at each transformation.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Will summing distinct order amounts fix duplication?

<details>
<summary>Check your reasoning</summary>

Different orders can share the same amount. Deduplicate by business identity before aggregation.

</details>

**Related lesson** · [Batching and concurrency](/architecture/48-batching-and-concurrency)
