---
title: "Kafka vs RabbitMQ"
description: "Choose replayable history or work distribution."
section: "Communication"
tags: ["communication", "publisher", "broker", "consumer", "checkpoint"]
---

# Kafka vs RabbitMQ

Your fintech platform processes **8,000 card transactions per second** (`24,000/s` peak) and relies on asynchronous messaging for two very different engineering jobs:
1. **A Domain Event Backbone**: Every transaction must feed **six independent teams**—Real-Time Fraud Scoring, General Ledger Archival, Cashback Rewards, Push Notifications, Merchant Analytics, and an ML Feature Pipeline whose data scientists deploy new fraud models twice a month and need to **replay the entire last 7 days of raw transactions** from offset zero without impacting live production traffic.
2. **A Background Document & Payout Worker Grid**: Merchants upload bulk payroll files spawning **500,000 discrete PDF-generation and bank-wire tasks**—where 90% finish in `50 milliseconds`, 10% stall for `12 seconds` waiting on a legacy partner bank API, urgent VIP payrolls need priority jumping, and poison payloads must dead-letter individually after 5 retries while 80 worker pods steal work dynamically.

### Forcing each tool cross-purpose

Try forcing the 7-day multi-team event history into classic RabbitMQ queues and you must duplicate every message across six separate queues—where acknowledged messages are permanently deleted (zero replay for tomorrow's new ML consumer!) and leaving 3 TB unacknowledged crashes broker memory alarms.

Conversely, try forcing uneven `50 ms`–`12 s` task items into a 12-partition Apache Kafka topic: one `12-second` bank stall blocks every fast `50 ms` job sitting behind it on that partition (**head-of-line blocking**), and autoscaling your worker deployment from **12 pods to 80 pods leaves 68 pods completely idle at 0% CPU**!

A Principal Architect selects messaging infrastructure by distinguishing two fundamentally different abstractions:
- **Partitioned Append-Only Distributed Log (Apache Kafka / Redpanda)**: Brokers append immutable records sequentially to partitioned disk logs; consumers pull sequentially by tracking a numeric **offset**; reading does **not** delete data, enabling massive throughput, strict per-key entity ordering, independent multi-group fan-out, and multi-day time-travel replay.
- **Smart-Routing Acknowledged Work Queue (RabbitMQ Quorum Queues)**: Exchanges route messages flexibly by headers/wildcards into Raft-replicated queues; brokers push bounded `prefetch` windows to competing workers and track **per-message `ACK` / `NACK`**—deleting completed tasks immediately, routing around slow individual workers with zero head-of-line blocking, and isolating poison messages natively via Dead-Letter Exchanges (`DLX`). *(Modern RabbitMQ also includes an optional **Streams** log engine, and Kafka 4.0+ introduces **Share Groups (KIP-932)** for competing queue semantics—proving that the **log vs work-queue model** is the core architectural choice.)*

Quick thought experiment: a Kafka topic `payments.authorized` is created with **12 partitions**. During a Black Friday surge, consumer lag climbs on your 12-pod `fraud-scorer` Consumer Group, so an on-call engineer scales the Kubernetes Deployment from **12 pods to 36 pods**. How much extra throughput do those 24 new pods add?

<details>
<summary>Check your reasoning</summary>

**Zero—all 24 newly added pods sit completely idle with 0 assigned partitions!** In a standard Kafka Consumer Group, a partition is the unit of exclusive assignment so per-partition causal ordering stays intact (`1 partition → at most 1 consumer pod within the same group`). Once `active_pods == partition_count` (`12 == 12`), pods 13 through 36 receive nothing. To process faster, you must either optimize per-pod throughput (batching / internal worker pool with contiguous watermark offset commits) or provision the topic upfront with more partitions (note: expanding partitions live changes `murmur2(key) % N` key routing!).

</details>

::request-flow{notes="Pick a key that preserves required ordering.|Choose a retained log or acknowledged work queue.|Apply the business change once despite repeat delivery.|Advance progress only after making the effect durable." actions="Append,Read,Commit,Read" fork="2" branch="Second group" reason="Independent subscription" steps="Publisher/Broker/Consumer/Checkpoint"}
::

::scale-bars{title="Pods actually fed by partition assignment" bars="12 pods on 120 partitions. 100. every pod streams partitions|36 pods after the surge scaling. 33. 24 pods idle at 0% CPU|80 workers on RabbitMQ prefetch. 100. all 80 steal work at prefetch = 15"}
::

## Production Topology & Component Wiring

Large production architectures frequently deploy **both** patterns side by side—streaming immutable facts through Kafka (as pioneered in the [LinkedIn and event streams case study](/architecture/78-linkedin-and-event-streams)) while dispatching variable-duration commands through RabbitMQ Quorum Queues:

### 1. Path A — Event Streaming Log (Transactional Outbox → 6-Broker Kafka Cluster → 6 Consumer Groups)
- **Keyed Producer Discipline**: Payment pods relay committed [outbox](/architecture/40-outbox-and-consumer-inbox) events using **`key = account_id`**, ensuring `AccountCreated`, `CardCharged`, and `RefundIssued` for `acct_8821` always hash (`murmur2(key) % 120`) to the **exact same partition** in strict causal order.
- Producers configure **`acks=all`**, **`enable.idempotence=true`** (assigning a broker-tracked Producer ID + monotonic per-partition sequence number so network retries never append duplicate log entries), `linger.ms=5`, and `compression.type=lz4`.
- **3-AZ KRaft Storage Quorum**: Six brokers (2 per Availability Zone, running ZooKeeper-less **KRaft** Raft metadata consensus) store `120` partitions with **`replication.factor=3`** and **`min.insync.replicas=2`** (`broker.rack` configured for AZ-spread replica placement). Writes append sequentially to NVMe segments and replicate to at least 1 remote-AZ follower before acknowledging.
- **Page-Cache Fan-Out & Time Travel**: All 6 live consumer groups (`fraud`, `ledger`, `rewards`, `push`, `analytics`, `ml`) tail the latest offsets directly out of Linux **kernel RAM page cache** via zero-copy `sendfile` (**zero physical disk read IOPS**!).
- When the ML team deploys `group.id = ml-model-v3` reset to `7 days ago` (or streams older segments seamlessly from **Tiered Storage on S3** via KIP-405), only that backfill reader touches cold storage without slowing down live Fraud reads.

### 2. Path B — Competing Work Distribution (Publisher Confirms → 3-Node RabbitMQ Quorum Cluster → 80 Worker Pods)
- **Exchange Routing & Raft Quorum**: Bulk payout splitters publish discrete job commands (`GenerateReceiptPDF`, `ExecuteWireTransfer`) with **AMQP Publisher Confirms** to a Topic Exchange.
- Binding rules route `payout.vip.*` and `payout.standard.*` into separate **Quorum Queues** (`x-queue-type: quorum`, Raft majority `2 of 3` nodes fsynced across 3 AZs), ensuring VIP jobs never wait behind a 500,000-item bulk upload.
- **Per-Message `Prefetch` & Non-Blocking Work Stealing**: Eighty worker pods maintain 1 long-lived AMQP publish connection and 1 consume connection per pod with **`basic.qos(prefetch_count=15)`**.
- Because RabbitMQ tracks **individual message delivery tags** rather than a single linear partition offset, when Pod 12 hits a 12-second bank API stall on Job #41, RabbitMQ seamlessly dispatches Jobs #42–#5,000 across the other 79 pods with **zero head-of-line blocking**.
- When a poison job fails 5 times (`x-delivery-limit: 5`), RabbitMQ automatically routes it through a **Dead-Letter Exchange (`DLX`)** into `payout.dlq` for engineer inspection and one-click replay.

## Technology Choices & Critical Parameters

| Dimension / Tuning Knob | Apache Kafka (3.8+ / 4.0 KRaft) | RabbitMQ (3.13+ / 4.0 Quorum Queues) | Exact Production Failure When Misconfigured |
|---|---|---|---|
| **Data Lifecycle & Retention** | Retained on disk by time/size (`retention.ms=604800000` 7d, or `cleanup.policy=compact`); reading never deletes records | Deleted from Raft log **the instant the consumer sends `basic.ack`**; optimized for **empty/short queues** | Stuffing 80 million unacknowledged backlog messages into RabbitMQ Quorum Queues bloats Raft metadata RAM and triggers cluster-wide publisher flow-control blocks! |
| **Ordering Scope** | Strict FIFO **per partition** (guaranteed per entity when `key = entity_id`) | Unordered across competing workers (`prefetch > 1` or `NACK` redeliveries reorder freely) | Publishing lifecycle events to Kafka with `key = null` round-robins `OrderCreated` and `OrderCancelled` to different partitions—applying cancellation *before* creation! |
| **Durability Quorum** | `acks=all` + `replication.factor=3` + **`min.insync.replicas=2`** + `unclean.leader.election.enable=false` | **Quorum Queue** (`3` or `5` Raft voters across AZs) + **Publisher Confirms** | Setting Kafka **`min.insync.replicas=3` on `RF=3`** turns 1 routine broker reboot into a **100% cluster write outage (`NotEnoughReplicasException`)**! Always use `RF=3, min.insync=2`. |
| **Consumer Flow Control** | `max.poll.records=100`, `max.poll.interval.ms=300000` (5m), `enable.auto.commit=false`, `CooperativeStickyAssignor` | `basic.qos(prefetch_count=10..50)`, `consumer_timeout=1800000` (30m), `x-delivery-limit=5` | Leaving RabbitMQ **`prefetch_count=0` (unlimited default in old clients!)** dumps 200,000 messages into Worker #1's heap—OOM-killing it while Workers #2–#80 sit empty! |
| **Poison-Message Isolation** | Application-managed **Non-Blocking Retry Topics** (`orders.retry.1m` → `orders.dlq`) so main partition offset advances | Native broker **`NACK(requeue=false)` → `DLX` → TTL delay queue / `DLQ`** (`x-delivery-limit`) | Calling **`NACK(requeue=true)`** on a deterministic JSON/schema bug puts the poison message back at queue head—creating a **15,000/s infinite crash loop** across all workers! |

### Decision Guide: Log vs Work Queue vs Cloud Managed Equivalents

When architects debate Kafka versus RabbitMQ (or cloud equivalents like AWS Kinesis / SQS+SNS, NATS JetStream, or Redpanda), check these four structural requirements:

1. **Do new consumers next week need to replay last week's events—or do ≥ 3 independent teams consume the same stream?**
   - **Yes → Partitioned Log (Kafka / Redpanda / RabbitMQ Streams)**. Adding Consumer Group #7 costs zero extra broker disk writes and reads hot bytes straight from Linux page cache. In classic queues (RabbitMQ Quorum / AWS SNS→SQS), you only capture events *after* creating and binding a new queue!
2. **Do individual jobs vary wildly in duration (`20 ms` vs `15 seconds`) and need fine-grained per-item retries without stalling neighbors?**
   - **Yes → Competing Work Queue (RabbitMQ Quorum Queues / AWS SQS)**. Per-message acknowledgments let 79 healthy workers drain thousands of fast tasks while 1 worker waits on a slow third-party HTTP timeout.
3. **Do you need Log Compaction (`cleanup.policy=compact`) to materialize latest entity state?**
   - **Yes → Kafka / Redpanda**. Compacted topics retain the **latest record per key** forever (discarding older superseded updates for `product:882`), letting new microservice replicas bootstrap an entire local read-model cache from Kafka without querying the primary database!
4. **Do you need complex header/wildcard routing (`billing.eu.*.failed`), per-message priority queues, or delayed scheduling?**
   - **Yes → RabbitMQ Exchanges + Quorum Queues**. Kafka intentionally pushes all filtering and routing intelligence out of the broker and into consumer applications (keeping broker throughput extreme via dumb zero-copy byte transfers).

### Non-Blocking Retry Topics Pattern in Kafka

Because advancing a Kafka partition offset acknowledges **every offset ≤ N**, how do you retry one transiently failed message at Offset `504` without blocking Offsets `505..9000`?
- **Never sleep for 60 seconds inside your main Kafka consumer loop!**
- Instead, when Offset `504` hits a transient downstream `503` after 1 fast local retry (`100 ms`), the consumer publishes that record (preserving original headers + `retry_attempt=1` + `next_attempt_at`) to a dedicated **`payments.retry.1m`** topic and **immediately commits Offset `504`** on the main topic!
- A separate low-concurrency retry consumer reads `payments.retry.1m`, sleeps until `next_attempt_at`, and on repeated failures escalates to `payments.retry.10m` → **`payments.dlq`**—keeping the main `payments` highway running at full 24,000 msg/s speed! *(Note: only do this when downstream operations tolerate out-of-order completion for that single delayed entity, or track `entity_blocked` state in Redis/DB until the retry resolves!)*

## Capacity & Sizing Math

Let us run the complete disk, bandwidth, partition-count, and worker concurrency calculations for both pipelines in our fintech platform:

### 1. Kafka 7-Day Event Backbone (`8,000 msg/s` average, `24,000 msg/s` peak, `1.5 KB` raw JSON, `6` live consumer groups)
1. **Compressed Write Throughput (`lz4` compression ratio `~0.55`)**:
   - Average compressed ingress: `8,000 msg/s × 1,500 B × 0.55 =` **`6.60 MB/s`** (`19.80 MB/s` peak burst).
2. **7-Day NVMe Storage Sizing (`RF = 3` + Segment Indexes + `75%` Max Disk Watermark)**:
   - Unique 7-day log volume: `6.60 MB/s × 86,400 s/day × 7 days =` **`3,991.7 GB (~3.90 TB)`**.
   - Replicated `3×` across AZs: `3.90 TB × 3 =` **`11.70 TB`**.
   - Add `+10%` `.index`/`.timeindex` overhead and divide by **`0.75` max safe disk utilization** (never fill Kafka disks past 75%, or log-cleaner compaction and segment rolls fail!): `(11.70 TB × 1.10) / 0.75 =` **`17.16 TB` required** → deploy **6 brokers × 4 TB local NVMe (`24 TB` raw cluster NVMe, `4 TB/broker`)**.
3. **Network Egress & Partition Count Math**:
   - Peak broker outbound traffic (`2` inter-broker replication streams + `6` live consumer groups + `1` ML 7-day backfill stream = `9×` ingress): `19.80 MB/s × 9 = 178.2 MB/s =` **`1.43 Gbps` total** → **`~238 Mbps` per broker** (trivial on 10 Gbps NICs).
   - **Partition Count**: Heaviest consumer (`fraud-ml`) takes `4 ms` per event single-threaded (`250 msg/s` capacity per pod). To clear `24,000 msg/s` peak with `1.25×` headroom: `(24,000 / 250) × 1.25 =` **`120 partitions`** (`20` leader partitions per broker, scaling smoothly up to `120` fraud pods).

### 2. RabbitMQ Bulk Payout Work Queue (`500,000 jobs` burst, `250 ms` average service time, `2 KB` payload, **drain SLA `<= 3 minutes`**)
1. **Required Drain Rate**: `500,000 jobs / 180 s =` **`2,778 jobs/s`**.
2. **Worker Concurrency via Little's Law (`L = λ × W`)**: `2,778 jobs/s × 0.250 s =` **`695 concurrent worker slots`** → deploy **70 worker pods × 10 async slots/pod** (`700` active slots) with `prefetch_count = 20` (`1,400` buffered in-flight deliveries keeping network pipes 100% fed).
3. **Peak Broker Disk/RAM Footprint**: Even if all 500,000 jobs land in the exact same second: `500,000 × 2.2 KB × 3 Raft nodes =` **`3.30 GB` transient disk** across the 3-node Quorum cluster—draining back to **`~0 MB`** 180 seconds later!

| Sizing Metric | Kafka Event Stream Backbone (6 Brokers) | RabbitMQ Work Queue Cluster (3 Quorum Nodes) |
|---|---|---|
| **Peak Message Rate** | `24,000 events/s` (`6×` read fan-out = `144,000 reads/s`) | `2,778 jobs/s` (`500k` burst drained in `180s`) |
| **Provisioned Cluster Storage** | `24 TB` local NVMe (`17.16 TB` used for 7d × `RF=3`) | `3 × 100 GB` GP3/NVMe (`3.3 GB` peak burst usage, `~0 MB` steady) |
| **Max Active Consumer Parallelism** | **120 pods per group** (hard-capped by `120` partitions) | **Unlimited competing worker pods** (`70 pods × 10 slots` active) |
| **Per-Broker Network Egress** | `~238 Mbps` (served 99% from Linux RAM page cache) | `~45 Mbps` AMQP push + Raft replication |

## Failure Modes: What Happens When You Skip This

### 1. Kafka Consumer Rebalance Death Spiral (`max.poll.interval.ms` Breach)
- **Trigger**: A consumer group leaves `max.poll.records = 500` (the default) while calling an external enrichment service that slows during peak load from `30 ms` to `700 ms` per record (`500 × 700 ms = 350 seconds`), breaching `max.poll.interval.ms = 300000` (`300 seconds`).
- **Exact Cascade**: At second `300`, the Kafka Group Coordinator assumes the pod hung, **evicts it from the group, rejects its offset commit at second `350`, and triggers a partition rebalance**! Another pod inherits that exact same 500-record batch from the uncommitted offset, spends 350 seconds **re-executing the exact same side effects**, gets evicted at 300 seconds too, and locks the entire consumer group into **zero forward progress while lag explodes into millions**!
- **Architectural Fix**: Size `max.poll.records` conservatively (`50–100`) so worst-case p99 batch execution (`50 × 700 ms = 35s`) stays below **20% of `max.poll.interval.ms`**, enable **`CooperativeStickyAssignor`** (eliminating stop-the-world global partition revocations during rolling deploys), and pause/resume partitions (`consumer.pause()`) if offloading work to a bounded internal thread pool.

### 2. Hot-Partition Skew Pinning 1 Pod at 100% While 119 Pods Idle
- **Trigger**: An engineer keys a 120-partition B2B webhook/telemetry topic by `merchant_id`, and one giant enterprise merchant (`merchant:amazon_scale`) generates **60% of total platform traffic** (`14,400 msg/s`).
- **Exact Cascade**: Because `murmur2("merchant:amazon_scale") % 120` always maps to **Partition 83**, **1 single broker disk and 1 single consumer pod** (max capacity `250 msg/s`!) drown under `14,400 msg/s`—falling hours behind—while the other 119 partitions and 119 pods sit at `8%` utilization!
- **Architectural Fix**: Partition by the **smallest independent entity that truly requires causal ordering**—almost always `order_id`, `card_id`, or `shipment_id`, *not* `merchant_id` or `region`! If an aggregate counter truly keys by merchant, pre-aggregate in short 1-second windows or append a bounded shard salt (`merchant_id + ":" + (hash(order_id) % 16)`).

### 3. RabbitMQ Cluster-Wide Memory/Disk Alarm Freezing Unrelated Publishers
- **Trigger**: Email-rendering consumers crash on Friday night while producers keep publishing `3,000 jobs/s` into an unbounded RabbitMQ queue on a shared cluster that also hosts critical checkout queues.
- **Exact Cascade**: Once queued messages push broker RAM above **`vm_memory_high_watermark` (`0.4` = 40% RAM default)** or disk below `disk_free_limit`, RabbitMQ activates a **global cluster resource alarm that blocks TCP sockets on ALL publishing connections across EVERY exchange and queue on that cluster**! Synchronous HTTP endpoints waiting on publisher confirms freeze across your entire company within seconds.
- **Architectural Fix**: Physically separate Tier-0 transactional brokers from high-volume bulk/analytics brokers, enforce per-queue caps (`x-max-length-bytes` with `x-overflow: reject-publish` so runaway queues return fast publisher `NACK`s rather than wedging the whole broker), alert when queue drain time exceeds 5 minutes, and decouple HTTP threads from broker availability via a database [outbox](/architecture/40-outbox-and-consumer-inbox).

### 4. Duplicate Financial Execution on Consumer Crash Before `ACK` / Offset Commit
- **Trigger**: Worker Pod 9 consumes `ExecutePayout($5,000)`, calls the banking API (which transfers `$5,000`), and suffers a Kubernetes node spot-eviction or network drop **3 milliseconds before** `basic.ack()` (RabbitMQ) or `commitSync()` (Kafka) reaches the broker.
- **Exact Cascade**: RabbitMQ immediately marks the unacknowledged delivery ready and pushes it to Worker Pod 14; Kafka assigns the uncommitted offset to Pod 14 on rebalance. Pod 14 calls the banking API a second time—**wiring `$10,000` instead of `$5,000`**!
- **Architectural Fix**: Treat **every** message broker across network boundaries as **at-least-once delivery**! Make consumers strictly **idempotent** (see [Idempotency and retries](/architecture/39-idempotency-and-retries)): pass a deterministic `Idempotency-Key: <event_id>` to external payment/bank APIs, and record processed `event_id`s in an `inbox_dedup` table inside the **same local ACID database transaction** as any internal state update.

### 5. Unhandled Poison Pill Halting a Kafka Partition Forever
- **Trigger**: One producer deploys a buggy schema serialization emitting a single corrupted payload at Partition 14 Offset `9,482,110`, and the Kafka consumer catches the parse exception by logging an error and retrying the same offset in an infinite `while` loop (without committing).
- **Exact Cascade**: Unlike RabbitMQ (which dead-letters that single message and keeps draining the queue), a Kafka partition advances **strictly sequentially by offset**—so **1 single poison message freezes 100% of subsequent healthy customers hashed to Partition 14 forever**!
- **Architectural Fix**: Distinguish **transient errors** (DB timeout → bounded backoff retry in place) from **deterministic poison errors** (schema/validation failure → immediately publish original bytes + stack trace headers to `orders.dlq`, alert on-call, and commit Offset `9,482,110` so Partition 14 continues flowing!).

## 💡 Tips & Tricks

- **Partition Discipline**: Resist creating 10,000 partitions per topic "just in case"; every partition adds leader/follower memory buffers, open segment FDs, and metadata failover latency. **30 to 200 partitions per high-throughput topic** (keeping ~2,000–4,000 partition replicas per broker and ~10–40 MB/s per partition) balances parallelism and sub-second failover cleanly.
- **Batching**: Configure Kafka producers with **`linger.ms=5`**, **`batch.size=65536` (`64 KB`)**, and **`compression.type=lz4` (or `zstd`)**; waiting up to 5 ms batches dozens of 1.5 KB events together, **boosting throughput 5× and cutting NVMe + cross-AZ replication bandwidth by ~45–60%**.
- **Cross-AZ Follower Fetching (KIP-392)**: Enable **Rack-Aware Follower Fetching** (`client.rack` matching `broker.rack` AZ) in multi-AZ cloud Kafka clusters so consumers read from the **local-AZ replica** instead of pulling across AZ boundaries—slashing AWS/GCP cross-AZ data transfer bills on read-heavy topics by **66%**!
- **Alerting**: Measure Kafka and RabbitMQ backlog in **Estimated Drain Seconds (`lag_messages / current_consume_rate_per_sec`)** rather than raw message counts; 100,000 queued messages is a `2-second` blip on a 50k/s clickstream topic and a `3-hour` SEV-1 outage on a 10/s bank-settlement queue!
- **Large Blobs**: Never bump Kafka `message.max.bytes` or RabbitMQ frame sizes to pass 25 MB PDFs or images through brokers (causes memory spikes, head-of-line replication stalls, and consumer timeouts). Use the **Claim-Check Pattern**: stream the 25 MB blob straight to S3/GCS first and publish a `220-byte` JSON pointer (`{ s3_key, sha256, byte_size }`).
- **Modern RabbitMQ**: Always explicitly declare **`x-queue-type: quorum`** for durable work queues (and `x-queue-type: stream` when you want an append-only log inside an existing RabbitMQ stack); legacy Classic Mirrored Queues had severe stop-the-world synchronization pauses and were removed in RabbitMQ 4.0.

## ⚠️ Edge Cases & Gotchas

- **Live Partition Expansion Breaks Entity Key Routing**: Altering a live Kafka topic from `24` partitions to `48` partitions changes `murmur2(key) % N` immediately! New events for `acct_8821` route to Partition `39` while older unconsumed events for `acct_8821` still sit in Partition `15`—destroying per-account causal ordering during drain and permanently breaking compacted-topic / Kafka Streams co-partitioned joins! Over-provision partitions modestly upfront (`2–3×` current peak need), or migrate cleanly via a new topic `payments.v2`.
- **AMQP Connection-per-Message Anti-Pattern**: Opening a new TCP + TLS + AMQP connection for every `basic.publish` caps RabbitMQ at **~150 msg/s** and pegs broker CPU at 100% on handshakes! Open **1 persistent AMQP TCP connection per OS process** (separate connections for publish vs consume so publisher TCP backpressure never starves consumer `ACK` frames!) and multiplex lightweight thread-local **Channels**.
- **RabbitMQ `ack_timeout` Killing Long ML / Video Jobs**: Modern RabbitMQ enforces a default **`consumer_timeout = 1800000` (30 minutes)** on unacknowledged deliveries; if a worker runs a 35-minute video transcode before calling `basic.ack`, RabbitMQ force-closes the channel with `PRECONDITION_FAILED - delivery acknowledgement on channel 1 timed out` and redelivers the 35-minute job all over again! Break multi-minute workflows into checkpointed stages or use a durable execution engine (Temporal) rather than holding unacked AMQP deliveries for half an hour.
- **Kafka `enable.auto.commit=true` Silent Data Loss**: With `enable.auto.commit=true` (`5s` timer), calling `poll()` tells the client library that *every record returned by the previous `poll()` is completely finished*—even if your code handed those records to an async coroutine/goroutine pool that is still running when the pod crashes! Always set **`enable.auto.commit=false`** and commit only contiguous completed offsets.
- **Log Compaction Tombstone Expiration Race (`delete.retention.ms`)**: On compacted Kafka topics (`cleanup.policy=compact`), deleting an entity requires publishing a message with `key = entity_id` and **`value = null` (a tombstone)**. Offline consumers that reconnect *after* `delete.retention.ms` (default 24 hours) has garbage-collected the tombstone will **never learn the entity was deleted** and retain zombie rows in their local materialized cache! Keep `delete.retention.ms` longer than your maximum offline consumer recovery SLA (e.g., 7 days).
- **Kafka `acks=1` Leader-Crash Data Truncation**: Never downgrade financial or core domain producers to `acks=1`; if the partition leader writes to its local page cache, replies `OK`, and suffers a kernel panic 5 ms later before followers replicate that offset, the newly elected leader truncates the lost offset permanently. Always pair `acks=all` with `min.insync.replicas=2` across `RF=3`.

### Key Takeaways for Production Reviews
1. Pick **Kafka / Redpanda** when you need an **immutable, entity-ordered, multi-consumer event history with multi-day replay**; pick **RabbitMQ Quorum Queues** when you need **flexible exchange routing and per-message competing-worker task execution** without head-of-line partition stalls.
2. Always pair **`RF = 3` with `min.insync.replicas = 2` and `acks = all`**, key events by the **finest ordering entity (`order_id`, `account_id`)**, and bound consumer batches (`max.poll.records = 50..100` / `prefetch_count = 10..50`).
3. Assume **at-least-once delivery everywhere**: guard every external side effect and database mutation with an **idempotent consumer inbox or idempotency key**, and isolate deterministic poison pills to a **DLQ** without blocking healthy traffic.
4. Keep **broker payloads compact (`< 64 KB`)** by offloading multi-megabyte documents and media to object storage via the **Claim-Check Pattern**, and enable **Rack-Aware Follower Fetching** on multi-AZ Kafka clusters to avoid cross-AZ egress waste.
5. Separate **Tier-0 transactional brokers** from high-volume batch or analytics workloads so a crashed downstream reporting worker can never trip a global memory alarm on checkout publishers.

### Quick Operational Cheat Sheet
- **Multi-Team Domain Events + ML Time-Travel Replay**: Kafka / Redpanda (`acks=all`, `RF=3`, `min.insync=2`, `key=entity_id`).
- **Variable-Latency Background Worker Pool + Priority + Per-Task Retry**: RabbitMQ Quorum Queues (`prefetch=15`, `x-delivery-limit=5`, `DLX`).
- **Hybrid Bridge Pattern**: Stream durable domain facts into **Kafka**, and run a thin bridge consumer group that fans slow third-party HTTP/PDF tasks into a **RabbitMQ Quorum Queue** for non-blocking parallel worker execution!

## 🧠 Spot the Architecture Flaw

An e-commerce fulfillment team deploys a **3-broker Kafka cluster** (1 broker in `us-east-1a`, `1b`, and `1c`) for its core `orders.fulfillment` topic configured as follows:
1. Topic settings: `partitions = 8`, `replication.factor = 3`, and **`min.insync.replicas = 3`** (*"so all three Availability Zones always hold every order"*).
2. Order API pods publish `OrderPlaced`, `OrderPaid`, and `OrderCancelled` events with `acks = all` and **`key = null`** (*"to guarantee perfectly uniform round-robin balance across all 8 partitions"*).
3. A **24-pod Warehouse Consumer Group** (`group.id = warehouse-sync`, `max.poll.records = 500`, `max.poll.interval.ms = 60000`, `enable.auto.commit = false`) calls an external 3PL shipping API taking **`180 ms` per order** synchronously (`500 × 180 ms = 90 seconds` per poll batch).

Identify **four fatal flaws** in this setup—explaining both why fulfillment is **already broken right now** under normal load and what happens the instant AWS reboots Broker 3 for a 30-second kernel patch.

<details>
<summary>Check your reasoning</summary>

1. **100% Order-Placement Outage When Any 1 Broker Reboots (`RF = 3` + `min.insync.replicas = 3`)**: Requiring all `3` out of `3` replicas in-sync eliminates high availability! The moment Broker 3 restarts for a 30-second OS patch (leaving `2` in-sync replicas < `3`), **100% of `acks=all` order publishes fail immediately with `NotEnoughReplicasException`**. **Fix**: Set **`min.insync.replicas = 2`** with `RF = 3` (survives losing an entire AZ while still guaranteeing every committed write sits on ≥ 2 AZ disks).
2. **Out-of-Order State Corruption (`key = null`)**: Round-robining lifecycle events without a key lands `OrderPlaced` on Partition 2, `OrderPaid` on Partition 3, and `OrderCancelled` on Partition 4—processed concurrently by different pods! `OrderCancelled` executes *before* `OrderPlaced` exists, leaving cancelled orders active and shipped! **Fix**: Set **`key = order_id`**.
3. **16 Completely Idle Kubernetes Pods (`24 pods` > `8 partitions`)**: A Kafka consumer group assigns each partition to at most 1 pod in the group; **8 pods do 100% of the work while 16 pods sit at 0% CPU**.
4. **Infinite Rebalance Loop — Zero Offsets Ever Commit (`90s` Batch > `60s` `max.poll.interval.ms`)**: Even on the 8 active pods, processing `500 orders × 180 ms = 90,000 ms` breaches `max.poll.interval.ms = 60,000 ms` on **every single batch**! At second 60, Kafka kicks all 8 pods out of the group, rejects their offset commits at second 90, reassigns the exact same 500 orders to another 8 pods, and loops forever sending duplicate 3PL shipment requests! **Fix**: Lower `max.poll.records = 50` (`50 × 180 ms = 9s << 60s`), enforce idempotency keys on the 3PL call, increase partitions to `24–32` (or bridge independent slow 3PL HTTP tasks into a **RabbitMQ Quorum Queue** where 24+ workers steal individual jobs without partition head-of-line blocking).

</details>
