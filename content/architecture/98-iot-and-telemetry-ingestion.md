---
title: "IoT and telemetry ingestion"
description: "Survive reconnect storms without corrupting measurements."
section: "Design challenges"
tags: ["design challenges", "device buffer", "ingest gateway", "stream", "time-series store"]
---

# IoT and telemetry ingestion

Design an industrial dashboard where sensors buffer readings during outages. Reconnecting devices must not displace live alerts.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Store the original sampling time and device sequence.|Pace reconnect uploads to protect live traffic.|Partition by device and separate backfill from current alerts.|Recompute affected time windows after late events." actions="Buffer,Ingest,Store,Alert" fork="2" branch="Alert queue" reason="Prioritize urgent data" steps="Device buffer/Ingest gateway/Stream/Time-series store"}
::

Use device identity, boot generation and sequence for deduplication. Carry observed and received timestamps. Prioritize fresh alerts, pace historical uploads and correct closed aggregates when delayed records arrive.

**Worked estimate** · 50,000 devices sending once per minute create about 833 readings/s. One hour of disconnection queues three million readings. Draining in ten minutes adds 5,000/s.

</details>

## 💡 Tips & Tricks

**Field check** · Simulate devices resetting their sequence counters. Monitor backlog age separately from live alert delay.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can arrival order stand in for observation time?

<details>
<summary>Check your reasoning</summary>

Buffered readings arrive late and out of order. Preserve source time and flag suspicious clock jumps.

</details>

**Related lesson** · [API gateways](/architecture/59-api-gateways)
