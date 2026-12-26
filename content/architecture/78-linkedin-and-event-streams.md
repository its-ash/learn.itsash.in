---
title: "LinkedIn and event streams"
description: "Share changes across independent consumers."
section: "Case studies"
tags: ["case studies", "product event", "partitioned log", "consumer group", "derived view"]
---

# LinkedIn and event streams

## Published engineering account

LinkedIn’s engineering overview describes Kafka as a partitioned replicated log supporting ingestion, publishing and stream processing.

[Read the engineering source](https://engineering.linkedin.com/teams/data/data-infrastructure/streams-streams-processing)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Emit a profile update keyed by member ID.|Retain ordered records within each partition.|Maintain a separate read position for each application.|Rebuild search without advancing the live consumer." actions="Append,Consume,Project,Consume" fork="2" branch="Analytics group" reason="Consume independently" steps="Product event/Partitioned log/Consumer group/Derived view"}
::

## Design decision

Emit profile updates keyed by member ID. Let search and recommendation consumers maintain separate checkpoints. Rebuild an index using a new group without moving the live reader’s offset.

**Worked estimate** · At 10,000 events/s and 600 bytes per event, one day produces 518.4 GB before compression and replication.

## 💡 Tips & Tricks

**Field check** · Monitor lag in seconds as well as records. Keep retention longer than the slowest expected repair.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a partitioned log guarantee a global sequence?

<details>
<summary>Check your reasoning</summary>

Ordering applies within a partition. Related updates need a stable key or explicit version reconciliation.

</details>

**Related lesson** · [Polling vs webhooks](/architecture/33-polling-vs-webhooks)
