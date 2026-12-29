---
title: "Storage and bandwidth"
description: "Size a data pipeline in bytes."
section: "Foundations"
tags: ["foundations", "producer", "ingest", "storage", "archive"]
---

# Storage and bandwidth

💡 **In plain English**: A pipeline has four distinct costs, and beginners usually only think about one of them. (1) Bandwidth on the wire (events per second × bytes per event × replication factor + consumer fan-out). (2) Disk storage (daily volume × retention). (3) Object storage charges (number of PUT requests, not bytes!). (4) Restore time (the backup you'd need to read if a volume dies). This chapter sizes all four explicitly.

A compliance engineer sketches a new audit-logging pipeline on a whiteboard: *"It's only 2,000 small JSON events per second—barely anything!"*

Six weeks after launch, the on-call pager screams at 2:15 AM:
- All three Apache Kafka brokers hit **100% NVMe disk full** and halted writes across production.
- ClickHouse background merges failed with `No space left on device` because nobody left scratch space for LSM compaction.
- Finance flagged an unexpected **$14,000 monthly cloud charge** solely from intra-region cross-Availability-Zone data transfer!

The row count *was* modest. What sank the system was forgetting that networks move **bits per second** across billed failure-zone boundaries, while disks store **replicated, indexed, write-amplified bytes** accumulated over millions of seconds—and restoring backups is ultimately a network-and-disk **bandwidth problem**.

A Principal Architect never sizes a data pipeline in "rows." You trace encoded bytes from the producer's NIC through broker replication, consumer fan-out, index/compaction multipliers, tiered cold object storage, and disaster-recovery restore links.

### Quick Prediction: Where Does Compression Actually Save Bandwidth?

Test a classic pipeline misconception first: **If your team enables `zstd` compression on the nightly S3 archive job (achieving a 5:1 compression ratio), how much does that reduce your ingestion broker NIC traffic and cross-AZ replication bill?**

<details>
<summary>Check your reasoning</summary>

**Zero percent (`0%`)!** Compressing at the downstream archive stage only shrinks cold S3 gigabytes at the very end of the pipeline. Every producer-to-broker byte, every cross-AZ follower-replication byte, and every live stream-consumer read still traverses the network at **100% uncompressed size**.

To cut *both* network bandwidth and broker disk IOPS across every downstream hop, you must enable **producer-side batch compression** (`compression.type = zstd` or `lz4` on micro-batches before bytes leave the producer pod's NIC), so brokers replicate and consumers fetch pre-compressed frames end to end!

</details>

::request-flow{notes="Measure events per second at the source.|Measure encoded bytes before estimating network load.|Multiply by retention and the number of live copies.|Price restores and backups separately from the active dataset." actions="Send,Store,Retain,Stream" fork="2" branch="Live analytics" reason="Send a second stream" steps="Producer/Ingest/Storage/Archive"}
::

::scale-bars{title="Physical wire traffic: 1 MB-s producer rate" bars="Leader ingress,33,1 MB-s|Cross-AZ follower replication,67,2 MB-s|Total physical wire bytes,100,3 MB-s"}

## Production Topology & Component Wiring

A production event and storage pipeline moves bytes across four distinct throughput, durability, and cost tiers:

1. **Application Producers → Ingestion Commit Log (Apache Kafka / Redpanda)**
   Stateless API pods buffer outgoing events in memory for `10–20 ms` (`linger.ms`), serialize records using binary schemas (**Protobuf** or **Avro** via Schema Registry) instead of repetitive JSON field names, compress the batch with **`zstd`**, and stream over persistent TCP sockets to the Kafka partition leader.
2. **Partition Leader → Cross-AZ In-Sync Replicas (`us-east-1a` → `1b`, `1c`)**
   To survive losing an entire Availability Zone with zero data loss (`replication.factor = 3`, `min.insync.replicas = 2`, `acks = all`), the leader broker immediately streams every incoming `1 MB` batch across inter-AZ fiber to **two follower brokers**. Thus, `1 MB/s` of logical producer data generates **`1 MB/s` leader ingress + `2 MB/s` cross-AZ replication egress = `3 MB/s` of physical wire traffic** before a single reader touches it.
3. **Kafka Brokers → Independent Consumer Groups & Hot Stores (Flink / ClickHouse / PostgreSQL)**
   Live fraud scoring, operational search (ClickHouse / OpenSearch), and S3 sink connectors each read the stream independently. Configuring **rack-aware follower fetching (`client.rack`)** lets consumers read from the Kafka replica in their *own* Availability Zone—keeping consumer reads free on intra-AZ links instead of paying cloud cross-AZ tolls!
4. **Hot NVMe Tier → Tiered Cold Object Archive (Amazon S3 / GCS Parquet + Iceberg)**
   Fast local NVMe SSDs hold recent queryable history (for example, 3–7 days on Kafka brokers and 30 days in ClickHouse/PostgreSQL), while automated tiering compacts older immutable data into **`256 MB` Zstandard-compressed Parquet files** in S3 Standard-IA or Glacier Instant Retrieval for 1-to-7-year audit retention at `< 15%` of NVMe block-storage cost.

## Technology Choices & Critical Parameters

Every byte multiplier in your network and disk budget is governed by concrete serialization, replication, compaction, and tiering knobs:

| Pipeline Stage & Engine | Storage / Wire Mechanism | Critical Operational Parameters | What Happens When Misconfigured |
|---|---|---|---|
| **Producer Serialization** | Protobuf / Avro + micro-batch `zstd` vs raw JSON | `batch.size = 65536`, `linger.ms = 15`, `compression.type = zstd` | Per-message compression (`batch.size = 0`) achieves terrible ratios (<1.3:1); batching 64 KB unlocks dictionary sharing (**4:1 to 7:1** savings!). |
| **Kafka / Redpanda Log** | Append-only segmented log across 3 AZs | `replication.factor = 3`, `retention.ms`, **`retention.bytes`**, `remote.storage.enable = true`, `client.rack` | Setting `retention.ms = 30d` *without* `retention.bytes` causes a weekend traffic spike or logging bug to hit 100% disk full and crash brokers. |
| **PostgreSQL 17 (B-Tree)** | Heap `8 KB` pages + WAL + MVCC + B-tree indexes | `wal_compression = zstd`, `autovacuum_vacuum_scale_factor = 0.02`, monthly/weekly range partitioning | 5 secondary B-tree indexes + `23 B` row headers + dead MVCC tuples turn `1 TB` of logical payload into **`2.8–3.8 TB` on disk** + heavy IOPS amplification. |
| **ScyllaDB / RocksDB / ClickHouse** | Append-only LSM SSTables / MergeTree parts + background compaction | ClickHouse `CODEC(ZSTD(3))`; Incremental Compaction (`ICS`) vs Size-Tiered (`STCS`) | Legacy `STCS` merges require **up to 50% free disk headroom** temporarily to rewrite the largest SSTable; running at 82% full deadlocks compaction! |
| **Amazon S3 / GCS Archive** | Immutable columnar Parquet / Apache Iceberg | Target object size **`128–512 MB`**; S3 Lifecycle (`30d → Standard-IA`, `180d → Glacier IR`) | Writing `2,000` individual `500 B` files/sec to S3 generates `5.18 billion PUTs/month` (**$25,920/month in PUT fees alone** for just 2.6 TB of data!). |

### Storage Medium Hierarchy: Matching Latency, IOPS & Dollar Cost

Choosing the right storage tier requires knowing the physical throughput, latency, and cost ratios across modern cloud hardware:

| Storage Medium | Typical Read Latency | Sustained Throughput / IOPS | Relative $/GB/Month | Ideal Production Workload |
|---|---|---|---|---|
| **Process RAM / Redis (`DDR5`)** | `0.0001 ms` (`100 ns` local) / `0.5 ms` over LAN | `50+ GB/s` RAM; `150k+ ops/s` per Redis core | **`100×`** (`~$6–$12/GB`) | Hot sessions, rate-limit counters, top-5% catalog cache, ephemeral leader leases. |
| **Local Instance NVMe SSD** | `0.05–0.20 ms` | `2–7 GB/s`; `300,000–1,000,000+ IOPS` | **`8×`** (`~$0.15–$0.30/GB`) | ScyllaDB, ClickHouse hot parts, Kafka hot 24h brokers, high-IOPS OLTP scratch. |
| **Network Block SSD (`AWS gp3 / io2`)** | `0.50–1.50 ms` | `250–1,000 MB/s`; `3,000–64,000 IOPS` | **`4×`** (`~$0.08–$0.14/GB` + IOPS) | Primary PostgreSQL / MySQL volumes needing independent compute/storage detach. |
| **Hot Object Store (`S3 Standard`)** | `15–60 ms` Time-to-First-Byte | Virtually unlimited aggregate `GB/s` across prefixes | **`1×`** (`~$0.023/GB`) | Parquet data lakehouse (Iceberg/Delta), Kafka tiered segments, user media assets, DB WAL backups. |
| **Cold Archive (`S3 Glacier IR / Deep`)** | `20 ms` (Instant) to `3–12 hours` (Deep) | Bulk sequential restore | **`0.04×–0.17×`** (`~$0.001–$0.004/GB`) | 1-to-7-year regulatory compliance logs, immutable financial audit trails. |

## Capacity & Sizing Math

### 1. Golden Unit Rules (Avoid the Classic 8× & 1.024³ Traps)

- **Network links are measured in decimal bits per second (`Mbps` / `Gbps`)**, where `1 Byte = 8 bits`—plus ~6–8% Ethernet/IP/TCP/TLS framing overhead. A **`1 Gbps` NIC** carries at most **`~115 MB/s`** of application payload (never `1,000 MB/s`!).
- **Time constants every architect memorizes**:
  - `1 day = 86,400 seconds` (`≈ 8.64 × 10^4 s`) → **`1 MB/s` sustained = `86.4 GB / day`**.
  - `30 days = 2,592,000 seconds` (`≈ 2.592 × 10^6 s`) → **`1 MB/s` sustained = `2.592 TB / 30 days`**.
  - `1 year = 31,536,000 seconds` (`≈ 3.15 × 10^7 s`) → **`1 MB/s` sustained = `31.54 TB / year`**.

### 2. Worked Pipeline Sizing: 2,000 Events/s Baseline (10,000 Events/s Peak Burst)

Let us size an audit pipeline ingesting **2,000 events/s average** (`5×` daytime peak = **10,000 events/s**), with **500-byte raw JSON records**, **3-way replication across 3 AZs**, **3 live consumer groups**, **30 days hot queryable storage**, and **1 year S3 archive**—comparing **Naive Raw JSON** against **Principal-Grade Batch `zstd` (`4:1` = `125 B` wire size)**:

| Sizing Dimension | Exact Formula | Naive Uncompressed JSON (`500 B`) | Batch `zstd` Compressed (`125 B`) |
|---|---|---|---|
| **1. Average Logical Ingest** | `2,000 ev/s × record_bytes` | `1.00 MB/s` (`8.0 Mbps`) | `0.25 MB/s` (`2.0 Mbps`) |
| **2. Peak (5×) Logical Ingest** | `10,000 ev/s × record_bytes` | `5.00 MB/s` (`40.0 Mbps`) | `1.25 MB/s` (`10.0 Mbps`) |
| **3. Peak Cluster Network Egress** | `(2 followers + 3 consumer groups) × peak_ingest` | `25.0 MB/s` (`200 Mbps` + framing) | `6.25 MB/s` (`50 Mbps` + framing) |
| **4. Monthly Cross-AZ Cloud Transfer** | `(2 followers + 2 remote-AZ reads without rack-awareness) × 2.592 TB` | `10.37 TB/mo` (`~$207/mo` at 2k/s; **`$10,370/mo` at 100k/s!**) | **`1.30 TB/mo`** with `zstd` + `client.rack` (0 cross-AZ consumer reads!) |
| **5. 30-Day Logical Dataset** | `avg_MB/s × 2,592,000 s` | `2.592 TB` | `648.0 GB` |
| **6. 3-Way Replicated Raw Bytes** | `30d_logical × 3 replicas` | `7.776 TB` | `1.944 TB` |
| **7. Provisioned NVMe Cluster Disk** | `replicated × 1.15 (index/meta) ÷ 0.70 (30% compaction headroom)` | **`12.78 TB`** (e.g., `6 × 2.5 TB` NVMe) | **`3.20 TB`** (e.g., `3 × 1.2 TB` NVMe) |
| **8. 1-Year Cold S3 Parquet Archive** | `365 days × daily_logical ÷ 6 (columnar Parquet ratio)` | `~5.26 TB` (`~$120/mo` S3 Standard; **`~$21/mo` Glacier IR**) | `~5.26 TB` in S3 Parquet |
| **9. Full Restore Transfer Time (RTO)** | Stream `30d_logical` backup across `1 Gbps` (`110 MB/s`) restore pipe | **`6.55 hours` minimum wire time!** (plus index rebuild) | **`1.64 hours` wire time** (`16 min` over `10 Gbps`!) |

### 3. Don't Forget Memory Metadata Overhead (Redis & In-Memory Indexes)

Storage multipliers strike RAM even harder than disk when payloads are small. Every key-value entry in **Redis (64-bit `jemalloc`)** adds **`~65 to 90 bytes`** of internal pointer, `dictEntry`, `redisObject`, TTL entry, and SDS string-header overhead *on top of your key and value bytes*:
- **Raw Payload Illusion**: Storing **50 million user feature-flag rows** (`24 B` key + `16 B` value = `40 B` useful data) looks like `50M × 40 B = 2.0 GB`.
- **Actual Memory Reality**: `40 B payload + 80 B overhead = 120 B/key` → **`6.0 GB` raw × `1.3` allocator fragmentation × `1.5` `BGSAVE` Copy-on-Write fork headroom = `11.7 GB` RAM per replica** (requiring **16 GB instances**, **8×** the `2.0 GB` raw payload!).
- **Architect's Structural Fix**: Packing `500` users into Redis Hash buckets (`HSET flag:bucket:100000 offset val`) under `hash-max-listpack-entries 512` amortizes the `dictEntry` header across 500 items and shrinks that 16 GB node back down to **3 GB**!

### 4. End-to-End Ingestion & Storage IOPS Budget

Bandwidth (`MB/s`) is only half of storage sizing—you must also verify **physical random vs sequential IOPS**:
- **Sequential Append Engines (Kafka / Redpanda / WAL)**: Group hundreds of events into contiguous `64 KB – 1 MB` sequential OS page-cache flushes (`~15–30 IOPS` for `10,000 events/s`), making even commodity SSDs feel effortless.
- **Random B-Tree Index Maintenance (PostgreSQL / MySQL)**: Inserting `10,000 rows/s` into a table with **4 random UUID B-tree indexes** whose working set exceeds RAM forces `4 index leaf reads + 4 dirty page writes = ~8 random IOPS/row` → **`80,000 IOPS`**, saturating standard cloud `gp3` (`16,000 IOPS` max) volumes 5× over! Switching from random `UUIDv4` primary keys to **time-ordered `UUIDv7`** restores right-leaning sequential B-tree leaf locality and cuts random disk IOPS by **80–90%**.

## Failure Modes: What Happens When You Skip This

1. **LSM / Database Compaction Deadlock at 85% Disk Usage**
   - **Trigger**: Ops sets disk-space PagerDuty alerts at `92%` capacity on a 4 TB ScyllaDB, Cassandra, or ClickHouse volume.
   - **Exact Cascade**: Background compaction attempts to merge three `400 GB` immutable data segments into a fresh `1.2 TB` segment *before* unlinking the old files. With only `500 GB` free (`87.5%` used), compaction crashes mid-write with `ENOSPC`. Because compaction can no longer run, deleted/expired tombstones never get reclaimed, small segment count explodes, read latency degrades 20×, and within hours the disk hits `100.0%`—requiring an offline volume expansion or risky manual segment deletion.
   - **Architectural Fix**: Alert at **65% warning / 75% critical** disk utilization, prefer **Incremental / Leveled Compaction** over monolithic Size-Tiered Compaction (`STCS` needs 50% free space; `ICS`/`LCS` needs ~15–25%), and partition relational/columnar tables by date so expired partitions drop instantaneously via `DROP TABLE / DETACH PARTITION`.

2. **The S3 Small-File Explosion (Bankruptcy by `PUT` Requests)**
   - **Trigger**: A naive serverless worker writes every incoming audit event directly to Amazon S3 as `s3://audit-logs/2026/12/27/<uuid>.json` (`2,000 PUTs/second` of `500-byte` objects).
   - **Exact Cascade**: Storing `2.59 TB` per month costs a tiny **$60/month** in S3 gigabytes—yet `2,000 PUTs/s × 2,592,000 s = 5.184 billion S3 PUT requests`, costing **`$25,920/month` in request charges** (`432×` the storage cost!). Worse, when an auditor runs an Athena/Trino SQL query over 30 days, listing and opening 5 billion tiny objects takes **14 hours** and times out.
   - **Architectural Fix**: Buffer streams in Kafka / Kinesis Firehose / Vector for `60–300 seconds` (or `128–256 MB`) and flush consolidated **columnar Parquet files**—cutting `5.18 billion PUTs` down to **`~20,000 PUTs/month` (`$0.10`!)** and speeding up analytical scans by **1,000×**.

3. **Replica Rebuild & Backup Saturation Starving Live Traffic**
   - **Trigger**: A primary NVMe node crashes during business hours. Automated healing boots a fresh node and streams `2 TB` of shard state from surviving replicas at unthrottled disk speed (`550 MB/s = 4.4 Gbps`) on VMs capped at `5 Gbps` network bandwidth.
   - **Exact Cascade**: Backfill packets consume 90%+ of surviving nodes' NIC queues and disk read IOPS. Live customer API calls suffer TCP packet loss, `200 ms` retransmission timers, and read timeouts—turning a single-node background heal into a full cluster brownout.
   - **Architectural Fix**: Configure explicit **streaming/repair bandwidth throttles** (`max_streaming_bandwidth` / `replication.throttled.rate`) to `≤ 25%` of baseline NIC and disk IOPS capacity during peak hours, and verify cloud instance **baseline** (not 30-minute burst!) network Gbps limits (`c7g.xlarge` vs `c7g.4xlarge`).

4. **Write Amplification Exhausting Cloud Block IOPS Credits**
   - **Trigger**: A team sees `2 MB/s` of logical SQL `INSERT`/`UPDATE` payloads and attaches a budget cloud disk provisioned for `3,000 IOPS` and `125 MB/s`, overlooking 7 secondary B-tree indexes and PostgreSQL `8 KB` page writes.
   - **Exact Cascade**: Updating one `500 B` row across 7 uncached B-tree leaf pages reads and rewrites `8 × 8 KB = 64 KB` plus `8 KB` full-page WAL images (**>140× byte write amplification** and **16 random IOPS per row**!). At `500 writes/s`, demand hits **`8,000 IOPS`**, draining burst balances to zero and spiking `COMMIT` fsync latency from `1 ms` to `65 ms`.
   - **Architectural Fix**: Audit `pg_stat_user_indexes` to drop unused secondary indexes (`idx_scan = 0`), batch sequential inserts, use **BRIN indexes** (`1,000×` smaller than B-tree!) on naturally time-ordered append-only timestamp columns, and provision dedicated sustained `gp3`/`io2` IOPS or local NVMe.

## 💡 Tips & Tricks

- **Cost**: Enable **Kafka Tiered Storage (KIP-405)** or Redpanda Cloud Tiering for long-retention streams: keep only **12–24 hours** of hot data on expensive 3-way replicated local NVMe SSDs and stream older segments seamlessly to S3—slashing broker cluster disk footprints and rebalance times by **85–95%**.
- **Latency**: Never pass multi-megabyte uploads (PDFs, images, audio, CSV imports) through your API gateway, application pods, or Kafka brokers! Have the API return a **short-lived S3 Pre-Signed `PUT` URL** so browsers upload binary bytes directly to S3 edge endpoints, passing only a `64-byte` S3 key reference through your API and database.
- **Sizing**: Calculate **RTO (Recovery Time Objective) backward from physical restore bandwidth**: if business rules mandate a `< 30 minute` disaster recovery and full index/snapshot hydration runs at `150 MB/s`, no single unsharded database volume can safely exceed `150 MB/s × 1,800 s ≈ 270 GB` unless you use instant copy-on-write storage clones (Aurora / ZFS / EBS Fast Snapshot Restore).
- **Operations**: Partition high-volume relational audit/event tables by day or week (`PARTITION BY RANGE (created_at)`); expiring 30-day-old data via `DROP TABLE events_2026_11_27` frees gigabytes in **`5 milliseconds`** with zero vacuum bloat, whereas `DELETE FROM events WHERE created_at < ...` generates massive WAL traffic and leaves fragmented dead tuples behind!
- **Memory**: When storing tens of millions of small attributes in Redis, pack related fields into **Redis Hashes (`listpack` encoding under `hash-max-listpack-entries 512`)** instead of top-level keys—eliminating the `~80-byte` per-key `dictEntry` overhead and cutting RAM requirements by **60–80%**.

## ⚠️ Edge Cases & Gotchas

- **Cloud VM "Up to 10 Gbps" Burst Marketing**: Small AWS/GCP instances advertised as *"Up to 10 Gbps network"* often have a **sustained baseline limit of only `0.75–1.25 Gbps` (`90–150 MB/s`)** after their 30-minute network burst bucket empties! Never run sustained high-throughput Kafka or cache brokers on burstable-NIC instance sizes.
- **Redis `BGSAVE` Copy-on-Write (`fork()`) OOM Crash**: When a `24 GB` Redis node running on a `32 GB` VM triggers an RDB snapshot or replica full resync, Linux `fork()` shares memory pages via Copy-on-Write—under heavy write traffic (`50,000 writes/s`), dirtying 50%+ of memory pages duplicates **`12+ GB` of extra RAM in seconds**, pushing total usage past `32 GB` and triggering the Linux OOM killer! Never allocate `maxmemory` above **50–60% of host RAM** on write-heavy Redis nodes.
- **Base64 JSON Encoding Tax**: Base64-encoding binary data inside JSON inflates wire and storage bytes by **33.3%** (`4 characters per 3 raw bytes`) and forces large contiguous heap allocations during JSON parsing that spike GC memory 3–4× the payload size.
- **PostgreSQL Transaction ID Wraparound & Dead Tuple Bloat**: On heavy `UPDATE` workloads (note: in Postgres MVCC, every `UPDATE` writes a brand-new row tuple!), falling behind on `autovacuum` doubles or triples table size on disk within days even when total logical row count stays flat!
- **Compression CPU vs Wire Trade-off**: `gzip` level 9 burns 5–10× more producer CPU than **`zstd` level 1–3** or **`lz4`** for marginal extra space savings; stick to `lz4` when CPU-bound / ultra-low-latency and `zstd` (level 1–3) when network- or storage-bound.

## 🧠 Spot the Architecture Flaw

An IoT platform ingests telemetry from **500,000 connected delivery vans**, emitting **50,000 JSON messages/second** steady state (peaking at **125,000 messages/second** during morning rush hour). Each uncompressed JSON message is **800 bytes**, and producer compression is left at default `none`.

The pipeline writes to a **3-broker Apache Kafka cluster** across 3 Availability Zones (`replication.factor = 3`, **14-day local retention**). Two separate real-time microservices (**Geofence Alerter** and **ETA Engine**) each consume 100% of the topic without rack-aware follower fetching.

Each of the 3 Kafka brokers is an instance equipped with:
- **1 Gbps sustained baseline NIC** (`~115 MB/s` usable payload ceiling in each direction)
- **10 TB NVMe SSD**

Walk through the exact byte math. **What breaks during the very first morning rush hour, and what breaks on Day 2 even if traffic never bursts?**

<details>
<summary>Check your reasoning</summary>

1. **Morning Rush Hour Day 1 — Broker Network Egress Saturates Completely**:
   - **Steady-state logical ingest**: `50,000 msg/s × 800 B = 40 MB/s` (`320 Mbps` cluster-wide, `13.3 MB/s` leader ingress per broker).
   - **Broker Egress Multiplier (`4×` logical ingest!)**: Every message landing on a partition leader is transmitted out to **2 cross-AZ follower replicas** (`2×`) **plus 2 full-topic consumer groups** (`2×`) = **`4×` egress amplification**!
     - Steady-state cluster egress: `40 MB/s × 4 = 160 MB/s` (`53.3 MB/s` per broker—already 46% of the `115 MB/s` NIC ceiling!).
     - **Morning 2.5× Rush (`125,000 msg/s` = `100 MB/s` logical ingest)**: Cluster egress hits `100 MB/s × 4 = 400 MB/s` → **`133.3 MB/s` (`1.07 Gbps+`) per broker**, smashing past the **`115 MB/s` (`1 Gbps`) physical NIC ceiling**! Follower replication lags out of the In-Sync Replica (`ISR`) set, producer `acks=all` latencies spike into multi-second timeouts, and Geofence alerts fall behind in real time.

2. **End of Day 2 — Total NVMe Disk Exhaustion**:
   - Daily logical bytes (even without counting rush bursts!): `40 MB/s × 86,400 s = 3,456 GB/day = 3.456 TB/day`.
   - With `replication.factor = 3`, total cluster bytes written per day = `3.456 TB × 3 = 10.368 TB/day` across the 3 brokers—meaning **every single broker writes `3.456 TB/day` (`~3.8 TB/day` with index/log overhead)**!
   - A 14-day retention requires `3.456 TB × 14 = 48.38 TB` raw (**`~65 TB` provisioned with headroom**) **per broker**!
   - Equipped with only **10 TB NVMe per broker**, all three brokers hit **100% disk full in `10 TB ÷ 3.8 TB/day ≈ 2.6 days`** (`62 hours` after launch)!

**The Principal Architect Fix**:
1. Switch from raw `800 B` JSON to **Protobuf + producer-side `zstd` micro-batch compression** (`linger.ms = 15`, `batch.size = 65536`), shrinking wire size ~6× to **`~130 B/msg`**. Peak broker egress drops from `133 MB/s` down to **`21.6 MB/s`** (`6×` reduction!), and 14-day per-broker raw storage drops from `48.4 TB` down to **`7.86 TB`**.
2. Enable **Kafka Tiered Storage to S3** (keeping only 24 hours = `~560 GB/broker` on fast local NVMe while retaining 14+ days seamlessly in S3), upgrade broker instances to **`10 Gbps` sustained baseline NICs**, and enable **`client.rack` follower fetching** so consumers read locally inside their own AZ at zero cross-AZ transfer cost.

</details>
