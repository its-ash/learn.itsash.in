---
title: "Storage and bandwidth"
description: "Size a data pipeline in bytes."
section: "Foundations"
tags: ["foundations", "producer", "ingest", "storage", "archive"]
---

# Storage and bandwidth

An audit stream looks small when measured in rows. Retaining copies across zones changes both space and network demand.

::request-flow{notes="Measure events per second at the source.|Measure encoded bytes before estimating network load.|Multiply by retention and the number of live copies.|Price restores and backups separately from the active dataset." actions="Send,Store,Retain,Stream" fork="2" branch="Live analytics" reason="Send a second stream" steps="Producer/Ingest/Storage/Archive"}
::

## Design decision

Use decimal units here. Estimate bytes per record after encoding. Multiply by rate and retention, then replication. Budget indexes, backups and temporary compaction space separately.

**Worked estimate** · 2,000 events/s × 500 bytes = 1 MB/s. Thirty days require 2.592 TB before replication or 7.776 TB with three copies.

## 💡 Tips & Tricks

**Field check** · Sample high-volume sources separately. A few unusually large payloads can dominate bytes.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does compressing the archive halve ingestion traffic?

<details>
<summary>Check your reasoning</summary>

Only compression before transmission changes that link. Archive compression saves space downstream.

</details>
