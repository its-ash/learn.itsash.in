---
title: "LinkedIn and event streams"
description: "Share changes across independent consumers."
section: "Case studies"
tags: ["case studies", "product event", "partitioned log", "consumer group", "derived view"]
---

# LinkedIn and event streams

Before Apache Kafka was created at LinkedIn, propagating data changes and activity events across a rapidly growing social network looked like a tangled web of fragile point-to-point pipes. Whenever a member updated their job title from `"Senior Engineer"` to `"Principal Architect"`, the Profile service needed to notify People Search, `"People You May Know"` graph inference, Recruiter saved-search alerts, feed ranking, `"Who's Viewed My Profile"`, security fraud scoring, and the offline analytics data warehouse.

Wiring 15 core microservices directly to 25 downstream systems via synchronous HTTP/RPC fan-out or custom point-to-point queues created hundreds of brittle integrations:
- One slow nightly warehouse batch load or paused search deployment backed up broker RAM and triggered cascading backpressure onto live user-facing APIs.
- Polling `WHERE updated_at > last_sync` against primary OLTP databases hammered B-Tree indexes with range scans, missed hard row deletions completely, and skipped uncommitted long-running transactions whose timestamps fell behind the high-water mark.
- Traditional destructive message brokers (`AMQP` or `Redis Lists`) deleted each message the millisecond a worker acknowledged it—making it impossible to launch a brand-new vector-search index on Wednesday and replay the past seven days of profile mutations without disturbing the live production search consumer.

A Principal Architect decouples enterprise state propagation around a **durable, partitioned, replicated append-only commit log**. Every entity mutation and user interaction becomes an immutable, schema-validated record keyed by entity ID, ordered strictly within its assigned partition, retained on NVMe and tiered object storage by time and compaction policy rather than consumer acknowledgement, and read independently by dozens of consumer groups advancing their own lightweight offset cursors at completely independent speeds.

[Read the published LinkedIn engineering account](https://engineering.linkedin.com/teams/data/data-infrastructure/streams-streams-processing)

### Quick Thought Experiment

Suppose `member-profile-events` has 192 partitions and a 14-day retention window. Does appending events to this Kafka topic give downstream applications a single global chronological sequence across all members on LinkedIn?

<details>
<summary>Check your reasoning</summary>

No. A partitioned log guarantees **strict FIFO ordering only within a single partition**, never across partitions. Partition 12 might sit at offset `9,400,110` while Partition 85 sits at `9,102,440` on a different broker host with slight clock drift. Causal consistency works because all mutations for `member_id = 482910` hash deterministically to the **exact same partition** (`murmur2(member_id) % 192`), and downstream projections reconcile cross-entity relationships using explicit upstream commit version numbers (Log Sequence Numbers).

</details>

::request-flow{notes="Emit a profile update keyed by member ID.|Retain ordered records within each partition.|Maintain a separate read position for each application.|Rebuild search without advancing the live consumer." actions="Append,Consume,Project,Consume" fork="2" branch="Analytics group" reason="Consume independently" steps="Product event/Partitioned log/Consumer group/Derived view"}
::

::scale-bars{title="Ch78 broker egress headroom" bars="Broker egress during live groups,67.2,33.6 MB-s|Extra load if an AZ fails over,4,33.6 MB-s|Shadow backfill while it replays,4.1,403 MB-s of 10 Gbps"}
::

## Production Topology & Component Wiring

### 1. Authoritative Database Commit & WAL Change Capture
**Path**: Profile API → Espresso / PostgreSQL Primary → Brooklin / Debezium CDC Connector.

- When a member updates their headline or work history, the application **never** performs an uncoordinated dual-write in handler memory (saving to the database and then calling a Kafka producer—which silently loses the Kafka event if the container crashes 2 milliseconds after the database commit).
- Instead, the Profile API commits atomically to the primary OLTP store (or writes a business event into a co-located transactional `outbox` table inside the same ACID transaction).
- A dedicated streaming Change Data Capture (CDC) connector tails the database write-ahead log (WAL or binlog), validates the serialized payload against an Avro or Protobuf **Schema Registry** ID, stamps the record with the database's monotonic Log Sequence Number (`source_lsn`), and publishes it keyed by `member_id`.

### 2. Partitioned Replicated Commit Log Cluster
**Path**: CDC Producer → Apache Kafka Broker Leaders + In-Sync Follower Replicas (KRaft Quorum).

- The producer routes each record to partition `murmur2(member_id) % 192` so every career update for a single member appends sequentially to one partition leader.
- The partition leader writes the `lz4`-compressed record batch sequentially to its active log segment in Linux OS page cache and local NVMe storage.
- Two follower brokers placed in separate Availability Zones (`replication.factor = 3`) continuously fetch batches from the leader; once at least `min.insync.replicas = 2` replicas confirm durability, the leader advances the partition **High Watermark** (exposing those offsets to consumers) and acknowledges `acks = all` back to the producer.

### 3. Independent Real-Time Derived View Consumers
**Path**: Kafka Partition Leaders / AZ-Local Replicas → Search Indexer, Social Graph & Recruiter Consumer Groups.

- The `people-search-live` consumer group runs stateless worker pods assigned exclusive partition slices via Kafka's incremental `CooperativeStickyAssignor`.
- Brokers stream compressed log batches directly from Linux OS page cache to NIC buffers via zero-copy `sendfile()` kernel calls without copying bytes into JVM heap space.
- Each consumer transforms the Avro payload into an inverted-index document, executes an idempotent conditional upsert (`WHERE incoming_lsn > stored_lsn`), and commits its partition read cursor periodically to Kafka's internal `__consumer_offsets` topic.

### 4. Non-Intrusive Shadow Backfills & Lakehouse Sinks
**Path**: Compacted Bootstrap Topic + 14-Day Delta Log → `people-search-v2-rebuild` Group & Apache Iceberg Sink.

- When the Search team introduces dense vector embeddings requiring a full index rebuild, engineers deploy a new consumer group `people-search-v2-rebuild` reading from a **log-compacted snapshot topic** followed by the live 14-day delta topic.
- Because reading a Kafka log never locks or deletes records, the shadow rebuild group streams historical mutations at `3×` real-time throughput into the new search cluster while `people-search-live` remains pinned to the hot page-cache tail with sub-200 ms freshness.

### 5. Multi-Datacenter Replication & Disaster Recovery Mirroring
**Path**: Regional Active Kafka Cluster → Brooklin / MirrorMaker 2 Cross-Region Replicator → Remote Region Derived Views.

- Global member reads cannot afford 150 ms cross-ocean search round-trips, so Brooklin streams committed regional partition batches asynchronously across dedicated backbone links into secondary regional aggregate clusters.
- Consumer groups in remote regions track translated high-watermark checkpoints independently rather than sharing raw physical partition offsets (since compacted or retried batches can assign slightly shifted numerical offsets across independent regional clusters).
- Because every record carries its authoritative origin `source_lsn` and region epoch, cross-region search and social-graph replicas converge deterministically without requiring fragile multi-region synchronous distributed locks.

## Technology Choices & Critical Parameters

| Subsystem / Role | Production Technology | Alternatives Considered | Critical Operational Parameters & Limits |
| :--- | :--- | :--- | :--- |
| **Distributed Commit Log** | **Apache Kafka (KRaft Metadata Mode + Tiered Object Storage)** | RabbitMQ Classic Queues, AWS SNS/SQS, Redis Streams | `replication.factor = 3`, `min.insync.replicas = 2`, `unclean.leader.election.enable = false` (prevents out-of-sync broker promotion from silently truncating acknowledged writes). |
| **Producer & CDC Delivery** | **Brooklin / Debezium + Idempotent Kafka Producer** | App-level dual-writes, scheduled SQL timestamp polling | `acks = all`, `enable.idempotence = true`, `max.in.flight.requests.per.connection = 5` (broker deduplicates sequence numbers and preserves strict per-partition ordering across TCP retries), `linger.ms = 5`, `compression.type = lz4`. |
| **Bootstrap & Retention** | **Compacted Snapshot Topic + 14-Day Time-Retained Delta Log** | Infinite hot-NVMe retention, raw OLTP database dumps | `cleanup.policy = compact` (`min.cleanable.dirty.ratio = 0.5`, `delete.retention.ms = 604800000` [7-day tombstone survival]) lets new consumers bootstrap current member state without replaying 10 years of intermediate edits. |
| **Schema Governance** | **Schema Registry (Avro / Protobuf, `BACKWARD_TRANSITIVE`)** | Schemaless raw JSON payloads | Blocks any producer CI deploy that drops or retypes a field before every schema version sitting inside the 14-day log remains backward-readable by upgraded consumers. |
| **Consumer Group Coordination** | **`CooperativeStickyAssignor` + Bounded Poll Loops** | Eager `RangeAssignor` (global "stop-the-world" rebalance) | `max.poll.records = 500`, `max.poll.interval.ms = 300000`, `session.timeout.ms = 45000`; rolling pod deploys migrate only 1 pod's partitions instead of freezing all 192 partitions globally. |

## Capacity & Sizing Math

Let's size a core Kafka event backbone handling **10,000 profile/entity mutation events/s** alongside **150,000 member activity and impression events/s** (**160,000 events/s combined peak**, `0.65×` daily average-to-peak ratio, **600 bytes** average serialized Avro event):

| Capacity Dimension | Worked Formula | Raw / Baseline Result | Production Fleet & Headroom Target |
| :--- | :--- | :--- | :--- |
| **Leader Write Ingress** | `160,000/s × 600 B × 0.42 lz4 ratio` | `96.0 MB/s` raw → `40.3 MB/s` compressed | `~3.36 MB/s` leader disk writes per broker across **12 brokers** |
| **Cluster Network Egress** | `(2 followers + 5 live groups) × 40.3 + 120.9 backfill` | `403.0 MB/s` (`3.22 Gbps`) | **`10 Gbps` NICs per broker** (`33.6 MB/s` per host, `< 3.5%` NIC load) |
| **14-Day NVMe Retention** | `2.26 TB/day × 14 days × 3 replicas × 1.25 slack` | `94.92 TB` live → `118.65 TB` budgeted | **12 brokers × `12 TB` NVMe (`144 TB`)** + S3 Tiered Storage > 24h |
| **OS Page-Cache RAM** | `2,700 s (45m) × 40.3 MB/s × 3 replicas` | `326.4 GB` cluster hot tail | **`64 GB RAM` per broker** (`648 GB` cluster page cache = `0` tail disk reads) |
| **Topic Partition Count** | `(160,000/s × 1.5 catch-up) / 1,500/s per worker` | `160` parallel workers min | **192 Partitions** (`16` leader partitions per broker) |

1. **Raw vs. Compressed Leader Write Throughput**
   - Profile mutations alone (`10,000 events/s × 600 B`) generate `6.0 MB/s` (`518.4 GB/day` raw).
   - Combined peak stream (`160,000 events/s × 600 B`) generates **`96.0 MB/s` raw ingress** (`8.29 TB/day` at continuous peak, or `5.39 TB/day` raw at `0.65×` daily average).
   - Batch `lz4` compression on structured Avro records achieves a **`0.42×`** size ratio, dropping physical partition-leader disk writes to **`40.3 MB/s` peak** (`2.26 TB/day` compressed).

2. **Inter-Broker Replication & Multi-Consumer Network Fan-Out**
   - With `replication.factor = 3`, leaders transmit `40.3 MB/s` to **2 ISR followers** (`80.6 MB/s` replication egress).
   - Serving **5 live consumer groups** (Search, Graph, Feed, Notifications, Iceberg Lakehouse = `5 × 40.3 = 201.5 MB/s`) plus **1 active shadow backfill group** reading at `3×` real-time speed (`120.9 MB/s`) produces **`80.6 + 201.5 + 120.9 = 403.0 MB/s` (`3.22 Gbps`)** aggregate cluster egress.
   - Across **12 Kafka brokers** (`10 Gbps` NICs across 3 AZs), per-broker egress is a gentle **`33.6 MB/s`** (`< 3%` NIC capacity), leaving massive headroom if an entire AZ fails over.

3. **14-Day Replicated NVMe Storage Footprint**
   - Live compressed volume across 14 days and 3 replicas: `2.26 TB/day × 14 days × 3 replicas = 94.92 TB`.
   - Multiplying by **`1.25×`** for log-compaction scratch segments and filesystem slack requires **`118.65 TB`**.
   - Provisioning **12 brokers × `12 TB` local NVMe SSD (`144 TB` raw)** keeps steady-state disk occupancy safely below `83%` (or drops local disk requirements by 80% when offloading segments older than 24 hours to S3 Tiered Storage).

4. **OS Page-Cache RAM & Partition Count Sizing**
   - Caching the hottest **45 minutes** of replicated tail data (`2,700 s × 40.3 MB/s × 3 ≈ 326 GB` cluster-wide) in Linux page cache guarantees **zero physical disk reads** for follower replication and all 5 live consumer groups. Giving each of the 12 brokers **`64 GB RAM`** (`6 GB` JVM heap + `54+ GB` OS page cache = `648 GB` cluster page cache) provides nearly 90 minutes of pure RAM tail buffering.
   - If one downstream search-indexing worker thread processes `1,500 events/s` (including remote bulk index round-trips), sustaining `160,000 events/s` with `1.5×` post-outage catch-up speed requires `(160,000 × 1.5) / 1,500 = 160` parallel workers—so **192 partitions** (`16` leader partitions per broker) distributes load evenly.

## Failure Modes: What Happens When You Skip This

### 1. Cold-Disk Backfill Thrashing the Hot Tail Page Cache
- **Trigger**: Live consumers read the last 200 ms of events from Linux OS page cache with zero disk IOPS, and a data science team launches an unthrottled backfill consumer reading 11-day-old segments across all 192 partitions simultaneously from local NVMe disks.
- **Exact Cascade**: Unbounded historical reads flood NVMe queues and evict active tail segments from the Linux page cache. Follower replication threads and live search indexers suddenly block on physical disk reads, spiking producer `acks = all` p99 latency from `4 ms` to `750 ms`.
- **Architectural Fix**: Enforce broker-level client byte-rate quotas (`consumer_byte_rate` caps per `client.id`) on backfill groups, and enable **Kafka Tiered Storage** so historical reads older than 24 hours stream directly from S3/GCS without touching broker disks or page caches.

### 2. Application Dual-Write Ghost Divergence
- **Trigger**: Instead of WAL CDC or a transactional outbox, an engineer writes `db.commit(profile)` followed by `kafkaProducer.send(event)` inside the HTTP controller.
- **Exact Cascade**: Whenever a pod hits an OOM kill, deploy `SIGTERM`, or 2-second network blip right between those two calls, the relational database commits the member's new employer while Kafka never receives the event. Derived search and recruiter indexes stay permanently stale with zero error trail until the member edits their profile months later.
- **Architectural Fix**: Treat the primary database transaction log (or co-located ACID `outbox` table) as the single atomic commit point, streaming committed records into Kafka via Debezium/Brooklin paired with downstream `source_lsn` idempotency guards.

### 3. In-Place Partition Count Expansion Breaking Causal Ordering
- **Trigger**: Traffic doubles, and an operator expands `member-profile-mutations` in place from `64` partitions to `128` partitions.
- **Exact Cascade**: `murmur2(member_id) % 128` immediately remaps half of all members to partitions `64..127`. While a lagging worker is still draining a 3-minute backlog on Partition 10 (holding Alice's old title), an idle worker immediately consumes Partition 74 (holding Alice's brand-new edit)—overwriting the search index backward! Worse, compacted-topic delete tombstones land on Partition 74 while old values remain immortal on Partition 10.
- **Architectural Fix**: Over-provision partition counts upfront for a 2–3 year horizon (`192` or `256`), and when re-partitioning is mandatory, stand up a versioned topic (`member-profile-mutations-v2`), dual-stream via a migration bridge, drain v1 to zero lag, and cut consumers over cleanly.

### 4. Poison-Pill Deserialization Crash-Rebalance Loop
- **Trigger**: One malformed message or unhandled null edge case lands at offset `44,910,202` of Partition 19, throwing an uncaught runtime exception inside the consumer before committing offsets.
- **Exact Cascade**: Kubernetes restarts the crashing pod, triggering a group rebalance; a healthy sibling pod inherits Partition 19, immediately crashes on offset `44,910,202`, triggers *another* rebalance, and stalls partition consumption across the entire group while lag approaches retention expiry.
- **Architectural Fix**: Separate transient downstream errors (retry in-place with exponential backoff while keeping heartbeats alive) from deterministic payload/schema errors, routing deterministic poison pills after 3 bounded attempts to a `<topic>.dlq` Dead Letter Queue (preserving original partition, offset, key, and error metadata) so the cursor advances safely.

## 💡 Tips & Tricks

- **Operations**: Alert on **consumer lag measured in wall-clock seconds (`now - record_timestamp`)**, never raw offset count alone. `80,000` unconsumed records during peak Monday morning traffic equals `0.5 seconds` of normal micro-batching, whereas `80,000` unconsumed records at 03:00 AM masks a **45-minute** broken pipeline.
- **Idempotency**: Embed the upstream database commit sequence (`source_lsn` or monotonic entity `version`) inside every event envelope, and write every downstream Elasticsearch or SQL upsert conditionally (`WHERE incoming_lsn > stored_lsn`). That single rule makes every derived view immune to at-least-once duplicate deliveries and DLQ replays.
- **Sizing**: Set delta-log time retention (`retention.ms`) longer than your longest holiday weekend plus realistic incident repair time—**7 to 14 days minimum**. A 48-hour retention policy turns a Friday evening consumer bug over a 3-day holiday weekend into permanent offset expiry requiring an expensive multi-terabyte database snapshot re-seed.
- **Partitioning**: Key high-volume topics strictly by the **smallest causal entity ID** (`member_id`), never by broad attributes like `country_code = "US"`. Coarse keys pin 45% of global traffic onto one single broker NVMe disk and one single consumer CPU thread while 191 sibling partitions sit idle.
- **AZ-Aware Follower Fetching**: Configure `client.rack` on consumers matching `broker.rack` on Kafka hosts so consumers read sequentially from in-AZ follower replicas instead of crossing Availability Zone links to partition leaders.

### Producer-to-Consumer End-to-End Freshness Budget (`p99 < 250 ms`)

| Pipeline Hop | Typical p50 Latency | Bounded p99 Budget | Key Tuning Knob |
| :--- | :--- | :--- | :--- |
| **Primary DB Commit → WAL Flush** | `1.5 ms` | `6 ms` | Local NVMe WAL + group commit |
| **Debezium / Brooklin WAL Tail & Batch** | `8 ms` | `35 ms` | `linger.ms = 5`, `batch.size = 65536` |
| **Kafka `acks = all` (`ISR = 2`) Write** | `3 ms` | `14 ms` | Dedicated OS page cache (`64 GB RAM`) |
| **Consumer Fetch + Lucene Near-Real-Time Refresh** | `110 ms` | `190 ms` | `fetch.min.bytes = 16384`, 100–200ms segment refresh |
- **Backpressure**: Decouple Kafka poll threads from variable-latency HTTP/RPC downstream calls using bounded internal micro-batch buffers; never let a 2-second downstream spike stall broker heartbeats or trigger cascading consumer-group rebalances.

### Consumer Offset & Retention Playbook by Workload Tier

| Consumer Workload Tier | Offset Reset & Commit Strategy | Source Topic Pattern | Recovery Path After 48h Consumer Outage |
| :--- | :--- | :--- | :--- |
| **Live Search & Auth Cache** | Manual commit post-bulk-upsert + `source_lsn` conditional guard | 14-day delta topic (`acks = all`, `ISR ≥ 2`) | Resume directly from last committed offset in page cache / Tiered S3 |
| **Brand-New Microservice Index** | `earliest` on compacted snapshot → stitch at LSN watermark to delta log | Compacted snapshot + 14-day delta pair | Bootstrap full entity state at `300+ MB/s` with zero OLTP DB queries |
| **Lakehouse / Iceberg Sink** | Two-phase Iceberg manifest commit storing exact Kafka partition offsets | Tiered-storage delta topic (`consumer_byte_rate` capped) | Deterministic idempotent file commit from recorded Iceberg snapshot metadata |

## ⚠️ Edge Cases & Gotchas

- **Compacted-Topic Tombstone Expiry (`delete.retention.ms`)**: Erasing a deleted user (e.g., GDPR Right-to-Erasure) from a `cleanup.policy = compact` topic requires publishing `key = member_id` with a `null` payload (a **tombstone**). If a downstream consumer or DR mirror stays offline longer than `delete.retention.ms` (default `24 hours`), the broker deletes the tombstone itself during compaction—causing the reconnecting consumer to keep the deleted member's PII forever! Tune `delete.retention.ms` to `7–14 days`.
- **Multi-Megabyte Blobs Starving Broker Fetch Threads**: Kafka page-cache buffers and socket pools are tuned for `500 B – 64 KB` records (`message.max.bytes` default `1 MB`). Stuffing 15 MB PDF resumes or raw images directly into events blocks replication threads and triggers consumer `OutOfMemoryError` crashes when pulling 500-record batches (`7.5 GB`!). Upload blobs to S3 first and pass an immutable object URI + SHA-256 checksum inside the event.
- **Downstream Sink Latency Exceeding `max.poll.interval.ms`**: If Elasticsearch degrades and processing one 500-record poll batch takes `310 seconds` (`> 300s max.poll.interval.ms`), the Kafka coordinator declares your live worker dead, revokes its partitions, rejects its offset commit, and assigns the **exact same 500 records** to another pod—igniting a cluster-wide duplicate-processing storm. Lower `max.poll.records` or use `consumer.pause()` while draining slow batches.
- **Cross-Topic Causal Races (`member-created` vs. `photo-uploaded`)**: Splitting lifecycle events for the same member across two separate topics destroys ordering guarantees—the `photo-uploaded` consumer will routinely process an avatar `80 ms` before `member-created` inserts the base profile row! Consolidate causally ordered lifecycle events for an aggregate into **one single entity topic**, or design downstream views around order-independent partial merge documents.
- **Auto-Commit Data Loss (`enable.auto.commit = true`)**: Leaving background timer-based offset auto-commit enabled commits offsets every 5 seconds *as soon as `poll()` returns the batch into memory*—before your worker finishes writing to Elasticsearch! If the pod crashes 100 ms later, those 500 unindexed records are marked consumed and skipped forever. Always set `enable.auto.commit = false` and commit offsets explicitly *after* durable downstream sink acknowledgement.
- **Compaction Key Serialization Drift**: Log compaction matches keys byte-for-byte (`"member:42"` vs. JSON `{"id":42}` vs. `{"id": 42}` with a space!). Any subtle whitespace or integer-width change in key serialization produces distinct byte arrays, silently breaking compaction deduplication and tombstones forever. Enforce canonical primitive or fixed-schema binary keys.

## 🧠 Spot the Architecture Flaw

A B2B security platform runs a 6-broker Apache Kafka cluster (`replication.factor = 3`, `min.insync.replicas = 1`) streaming enterprise permission-revocation events (`25,000 events/s`, `48 partitions`). Producers publish with `acks = 1` to shave 2 milliseconds off p99 publish latency.

Every Tuesday at `02:00 UTC`, an automated OS security-patching playbook reboots one broker at a time—waiting purely for the `kafka` systemd service on the rebooted host to report `active (running)` plus a 15-second sleep before immediately rebooting the next broker. On Wednesday morning, enterprise security admins report that 1,400 permission revocations saved between `02:01` and `02:04 UTC` completely vanished from both the live authorization cache and the audit warehouse. Trace the **two exact distributed systems flaws** that destroyed committed events.

<details>
<summary>Check your reasoning</summary>

**Two Compounding Replication & Operational Bugs**:
1. **`acks = 1` Truncates Acknowledged Writes on Leader Reboot**: With `acks = 1`, Partition Leader Broker 1 writes incoming revocation batches into its local OS page cache and immediately returns success to the producer **before** Follower Brokers 2 and 3 fetch those bytes over the network. When the patching script reboots Broker 1 milliseconds later (or on any crash), un-replicated tail offsets vanish permanently when Broker 2 promotes to leader!
2. **Rolling Reboot Without an `UnderReplicatedPartitions == 0` Health Gate**: `systemd` reporting `active (running)` only means the JVM process started—it does **not** mean Broker 1 finished loading multi-gigabyte log segment indexes and catching up millions of missed bytes to rejoin the In-Sync Replica (ISR) set! Rebooting Broker 2 fifteen seconds later while Broker 1 is still out-of-sync takes down 2 of the 3 replicas simultaneously, causing either partition unavailability or catastrophic log truncation if unclean leader election triggers.

**The Principal Fix**: Require producer `acks = all` (`enable.idempotence = true`) paired with broker/topic `min.insync.replicas = 2` and `unclean.leader.election.enable = false` so every acknowledged event is guaranteed durable across at least two AZ-isolated brokers. Gate every rolling broker maintenance script on JMX/Prometheus telemetry asserting `UnderReplicatedPartitions == 0` and `OfflinePartitionsCount == 0` continuously for 60 seconds before touching the next host.

</details>

**Related lesson** · [Polling vs webhooks](/architecture/33-polling-vs-webhooks)
