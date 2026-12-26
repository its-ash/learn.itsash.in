---
title: "Trading and market data"
description: "Separate high-rate quotes from durable order decisions."
section: "Design challenges"
tags: ["design challenges", "market feed", "sequence check", "order engine", "execution log"]
---

# Trading and market data

Design a simulated exchange feed for 2,000 instruments. Quotes can be superseded while every accepted order needs an auditable outcome.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Separate replaceable quotes from durable execution reports.|Pause dependent processing when a sequence gap appears.|Process each instrument in order with coordinated reservations.|Persist every execution before updating downstream positions." actions="Check,Process,Append,Recover" fork="2" branch="Gap recovery" reason="Request missing reports" steps="Market feed/Sequence check/Order engine/Execution log"}
::

Partition ordered processing by instrument. Keep account-level reservations coordinated across instruments. Use stable order IDs, durable acceptance records and sequenced executions. Resume feeds from a verified snapshot after a gap.

**Worked estimate** · 2,000 instruments × 50 updates/s × 120 bytes = 12 MB/s before subscriber fan-out. Ten full subscribers consume 120 MB/s outbound.

</details>

## 💡 Tips & Tricks

**Field check** · Test duplicate execution reports and a lost cancel response. Track unresolved orders separately from rejected ones.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · May a newer quote replace a missing execution report?

<details>
<summary>Check your reasoning</summary>

No. A quote describes current market state. Recover execution history before finalizing balances or positions.

</details>

**Related lesson** · [Google Spanner and global writes](/architecture/72-google-spanner-and-global-writes)
