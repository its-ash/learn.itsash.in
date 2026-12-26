---
title: "Batching and concurrency"
description: "Trade fewer round trips against additional wait."
section: "Performance"
tags: ["performance", "arrival", "batch window", "bulk operation", "per-item result"]
---

# Batching and concurrency

An ingestion worker issues one network call for every row. Most time goes to fixed request overhead.

::request-flow{notes="Measure the delay from the first queued item.|Flush when size or time reaches the configured limit.|Send many records through one round trip.|Retry only the items that remain unresolved." actions="Queue,Flush,Resolve,Timer,Resolve" fork="2" branch="Timer flush" reason="Partial batch expires" steps="Arrival/Batch window/Bulk operation/Per-item result"}
::

## Design decision

Flush on either a maximum batch size or a timer. Use bounded parallel batches. Return individual outcomes so one malformed record does not force every successful item through again.

**Worked estimate** · A 5 ms call overhead repeated 100 times costs 500 ms. One batch cuts the fixed part to 5 ms before processing and queueing.

## 💡 Tips & Tricks

**Field check** · Measure time from first arrival to acknowledgment. Lower the timer for interactive traffic.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Why does a full-batch-only policy stall overnight?

<details>
<summary>Check your reasoning</summary>

Low traffic may never fill the batch. A timer or shutdown flush bounds the delay.

</details>
