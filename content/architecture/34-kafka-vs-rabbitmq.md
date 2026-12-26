---
title: "Kafka vs RabbitMQ"
description: "Choose replayable history or work distribution."
section: "Communication"
tags: ["communication", "publisher", "broker", "consumer", "checkpoint"]
---

# Kafka vs RabbitMQ

Fraud analytics needs a week of replay. A report generator needs workers to divide pending jobs.

::request-flow{notes="Pick a key that preserves required ordering.|Choose a retained log or acknowledged work queue.|Apply the business change once despite repeat delivery.|Advance progress only after making the effect durable." actions="Append,Read,Commit,Read" fork="2" branch="Second group" reason="Independent subscription" steps="Publisher/Broker/Consumer/Checkpoint"}
::

## Design decision

Kafka partitions a retained log and tracks consumer offsets. Conventional RabbitMQ queues deliver messages with acknowledgments and flexible routing. RabbitMQ streams also support replay. Select the specific abstraction, ordering scope and recovery behavior.

**Worked estimate** · A log at 5 MB/s needs 3.024 TB for seven days before replication. A drained work queue has different storage needs.

## 💡 Tips & Tricks

**Field check** · Partition by entity when order matters. Bound redelivery and isolate repeatedly failing messages.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does adding consumers always increase Kafka group throughput?

<details>
<summary>Check your reasoning</summary>

With standard partition assignment, consumers beyond the partition count have no partition to process.

</details>
