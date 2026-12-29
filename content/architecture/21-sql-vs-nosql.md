---
title: "SQL vs NoSQL"
description: "Select storage from access and consistency requirements."
section: "Database architecture"
tags: ["database architecture", "request", "access pattern", "data model", "storage"]
---

# SQL vs NoSQL

💡 **In plain English**: Don't pick a database by ideology; pick by (1) atomicity boundary (multi-row ACID? → SQL), (2) predictable partition-key access at huge velocity? → NoSQL LSM, (3) flexible ad-hoc queries? → SQL, (4) self-contained document aggregates? → SQL with JSONB, (5) hot single-key contention? → Redis or hot-row sub-buckets. The Transactional Outbox (CDC via Debezium) is how you keep SQL and NoSQL synchronized without dual-write corruption.

Imagine launching an IoT fleet management platform that also bills enterprise customers per active sensor. On one screen, an operations engineer opens a live dashboard showing the latest telemetry heartbeat for 200 factory devices. On the next screen, the billing engine deducts prepaid credits, generates a numbered invoice, and updates three ledger balances atomically.

A naive team picks a single database for both workloads—either forcing 500,000 sensor heartbeats per second through a rigid relational primary until lock contention and write-ahead log (WAL) bloat stall checkout transactions, or stuffing financial ledgers into an eventually consistent key-value store where a mid-flight worker crash leaves an invoice paid without deducting the customer's balance. A Principal Architect never treats "SQL vs NoSQL" as an ideology war. Storage selection is strictly a function of **access path predictability**, **atomicity boundaries**, and **write amplification** under disk physics.

::request-flow{notes="Start from a specific question the product must answer.|Write down its lookup keys and atomicity requirements.|Choose relationships or documents to fit that access pattern.|Check how the chosen engine handles the hardest cross-record query." actions="Analyze,Choose,Map,Group,Map" fork="2" branch="Document model" reason="Group data read together" steps="Request/Access pattern/Data model/Storage"}
::

::mask-matrix{title="Workload vs storage engine fit" columns="PostgreSQL primary, Standby or replicas, Wide-column LSM, Document store" rows="Sensor telemetry 500k writes-s,bad;WAL + autovacuum bloat stall billing,idle;not the write owner,good;LSM absorbs telemetry appends,warn;wrong engine for time-series|Billing ledger debit,good;atomic multi-row commit,idle;not the write owner,bad;no multi-row ACID (LWW),bad;no cross-document transaction|Catalog aggregate page,good;join reads stay local,warn;reports tolerate 50-200 ms lag,good;single JSON read hits,warn;must fit the 16 MB ceiling|Webhook logs 80k writes-s,bad;B-tree + WAL saturate NVMe,idle;not the write owner,good;partition-key time-series feed,good;id-keyed appends only"}
::

<details>
<summary>Check your reasoning: Quick thought experiment before diving in</summary>

**Scenario**: Your application stores user profiles, billing subscriptions, and 90 days of raw webhook delivery logs (80,000 inserts per second, queried only by `webhook_id` or `(tenant_id, timestamp)`). Should all three live in your primary PostgreSQL cluster?

**Answer**: No. User profiles and billing subscriptions belong in PostgreSQL because they have low write volume, strict foreign-key invariants, and multi-row ACID state transitions. Raw webhook logs at 80,000 writes/s belong in an LSM-tree wide-column store (such as ScyllaDB or Cassandra) or partitioned object-backed log store, because B-tree page splits, WAL replication, and `autovacuum` overhead in PostgreSQL would saturate NVMe IOPS and starve billing transactions.

</details>

## Production Topology & Component Wiring

In a mature production environment, relational and non-relational engines sit behind distinct connection topologies tailored to their internal storage engines (B-tree vs Log-Structured Merge-tree):

1. **Client & Edge Layer**: Browser or IoT gateway traffic hits Cloudflare DNS and terminates TLS at an L7 Envoy or NGINX reverse proxy (`worker_connections 16384`, upstream HTTP/2 or TCP keepalive pools enabled).
2. **Stateless API Pool**: Horizontally scaled application pods (for example, 40 pods) parse the request and classify the workload into either **transactional state mutation** or **high-throughput key/partition access**.
3. **Relational Path (B-Tree ACID Path)**:
   - App pods **never** open direct, unpooled connections to PostgreSQL. Instead, each pod maintains a small local pool pointing to a **PgBouncer** deployment running in `pool_mode = transaction`.
   - PgBouncer multiplexes thousands of transient app requests onto 150 persistent server connections to **Primary PostgreSQL** (`max_connections = 200`), which writes synchronously to local NVMe WAL and streams changes to **Synchronous Standby** (for zero-data-loss failover) plus **Async Read Replicas** (for reporting queries that tolerate 50–200 ms lag).
4. **NoSQL Wide-Column / Key-Value Path (LSM / Hash Path)**:
   - For high-velocity device telemetry or session lookups, app pods use a **token-aware smart driver** (for ScyllaDB/Cassandra or DynamoDB endpoints) that hashes the partition key (`device_id`) locally in the client and routes the TCP request directly to the exact storage replica owning that token range—zero central proxy bottleneck, zero coordinator hop penalty.
5. **Cross-Store Synchronization (Transactional Outbox)**:
   - When a relational transaction must trigger downstream NoSQL projections or search updates, the app writes both the business change and an `outbox_events` row inside the **same PostgreSQL ACID transaction**. Debezium tails the PostgreSQL WAL slot, publishes to **Kafka** (`acks=all`, `min.insync.replicas=2`), and idempotent consumers update the NoSQL read projection.

## Technology Choices & Critical Parameters

Choosing between relational B-trees, document stores, wide-column LSM trees, and in-memory key-value stores means choosing which operations pay the disk I/O tax:

| Engine & Archetype | Internal Data Structure | Sweet Spot Workload | Critical Tuning Parameters | What Breaks at the Limit |
| :--- | :--- | :--- | :--- | :--- |
| **PostgreSQL 17** (Relational SQL) | 8 KB Heap Pages + B-Tree Indexes + WAL | Multi-row ACID ledgers, ad-hoc joins, strict constraints, < 25k sustained writes/s per primary | `shared_buffers` (25% RAM), `max_connections` (200–300 behind PgBouncer), `synchronous_commit`, `lock_timeout = 2s`, `autovacuum_vacuum_scale_factor = 0.02` | High-churn updates create dead tuples faster than `autovacuum` reclaims them, causing table bloat, buffer cache thrashing, and transaction ID wraparound risk. |
| **ScyllaDB / Cassandra** (Wide-Column NoSQL) | Memtable + Append-Only CommitLog + Immutable SSTables (LSM) | 100k–1M+ writes/s, predictable partition-key + clustering-key time-series or inbox feeds | `replication_factor = 3`, client consistency `LOCAL_QUORUM`, `compaction` (`TimeWindowCompactionStrategy` for TTL time-series), partition size cap (< 100 MB) | Unbounded partitions or scatter-gather queries (`ALLOW FILTERING`) read every node in the ring, spiking p99 latency from 3 ms to multi-second timeouts. |
| **MongoDB** (Document NoSQL) | WiredTiger B-Tree + Document-Level Concurrency + Oplog | Self-contained aggregates (catalog items, CMS pages) read and updated as single JSON/BSON units | `wiredTigerCacheSizeGB` (~50% RAM), `writeConcern: majority`, `readConcern: majority`, 16 MB max BSON document limit | Embedding unbounded arrays (e.g., all comments inside a post document) forces frequent document relocation on disk and hits the hard 16 MB BSON ceiling. |
| **DynamoDB** (Managed Key-Value / Document) | Distributed B-Tree Partitions behind Stateless Request Routers | Serverless single-digit-ms key-value or single-table hierarchical lookups at elastic scale | Partition throughput cap (**1,000 WCU / 3,000 RCU per physical partition**), item size cap (400 KB), GSIs (async eventual consistency) | A single celebrity or hot tenant key exceeding 1,000 1-KB writes/s throttles with `ProvisionedThroughputExceededException` regardless of total table capacity. |

### Isolation & Consistency Knobs You Must Know

- **PostgreSQL `READ COMMITTED` (Default)**: Prevents dirty reads, but two reads in the same transaction can see different committed rows, and concurrent read-modify-write balance updates suffer lost updates unless guarded by `SELECT ... FOR UPDATE` or `REPEATABLE READ` / `SERIALIZABLE`.
- **NoSQL Tunable Quorum (`R + W > N`)**: With `N = 3` replicas, writing with `LOCAL_QUORUM` (`W = 2`) and reading with `LOCAL_QUORUM` (`R = 2`) guarantees every read overlaps with at least one replica holding the latest acknowledged write—without blocking when 1 of 3 nodes reboots. Note that quorum alone is **last-write-wins (LWW)** by wall-clock timestamp, *not* multi-key ACID isolation; conditional mutations require lightweight Paxos/Raft transactions (`IF NOT EXISTS`), which quadruple round-trip latency.

### Storage Engine Physics: B-Tree vs LSM-Tree Disk Trade-Offs

| Dimension | B-Tree Storage Engine (PostgreSQL, MySQL InnoDB) | LSM-Tree Storage Engine (ScyllaDB, Cassandra, RocksDB) |
| :--- | :--- | :--- |
| **Write Path** | Sequential WAL append + in-place random 8 KB page mutation (flushed via background checkpointer) | Sequential CommitLog append + in-memory Memtable insert → sequential immutable SSTable flush |
| **Write Amplification** | **High (5–15×)** — editing a 40-byte column dirties and flushes an entire 8 KB page (+ `full_page_writes` after checkpoint) | **Low-to-Moderate (2–8× depending on compaction)** — tiered/time-window compaction merges sequential blocks cleanly |
| **Point & Range Read Path** | **Predictable (`O(log N)`)** — exact single leaf page lookup; 3–4 pages total regardless of update history | **Read Amplification Risk** — checks Memtable + Bloom filters across multiple immutable SSTable levels if updates fragmented a key |
| **Space Amplification** | Moderate (`15–30%` B-tree fillfactor slack + dead MVCC tuples awaiting `autovacuum`) | `10%` (`LeveledCompactionStrategy`) up to `50%` transient peak (`SizeTieredCompactionStrategy` during major compaction) |

## Capacity & Sizing Math

Let us size our hybrid IoT + Enterprise Billing platform step by step to prove why splitting workloads across the right storage engines saves hardware and prevents outages.

| Workload Stream | Peak Rate | Payload + Metadata | Retention | Target Storage Engine |
| :--- | :--- | :--- | :--- | :--- |
| **IoT Sensor Heartbeats** | `200k/s` sustained (`350k/s` peak) | `320 B` payload + `80 B` clustering = `400 B` | `30 days` hot | ScyllaDB (`RF = 3`, `TWCS`) |
| **Fleet Batch Status Reads** | `1,500 req/s × 200 devices` (`300k point reads/s`) | `400 B` latest reading per sensor | Real-time | ScyllaDB token-aware parallel reads |
| **Enterprise Billing & Ledgers** | `400 ACID tx/s` (`~1,600 row writes/s`) | `4` relational tables + `6` B-tree indexes | `7 years` | PostgreSQL 17 Primary + Sync Standby |

### Step-by-Step Sizing Calculation

1. **Telemetry Ingestion Bandwidth & 30-Day Storage (ScyllaDB LSM Cluster)**:
   - Sustained write bandwidth = `200,000 writes/s × 400 bytes` = **80 MB/s** arriving at the cluster.
   - With `replication_factor = 3`, cluster-wide raw ingestion = **240 MB/s**.
   - 30-day logical dataset = `80 MB/s × 86,400 s/day × 30 days` = **207.36 TB** logical (`622 TB` replicated raw, compressed ~2.5× via LZ4 to **~249 TB** on disk).
   - LSM compaction headroom (`TimeWindowCompactionStrategy`) requires **1.25× free disk** so expired SSTable windows drop cleanly without full rewrites: `249 TB × 1.25` = **~312 TB total NVMe across the ring**.
   - **Node count**: 12 bare-metal or `i4i.8xlarge`-class NVMe nodes (30 TB NVMe + 256 GB RAM each = 360 TB raw NVMe). Each node handles `350,000 × 3 / 12 ≈ 87,500 replica writes/s` sequentially into CommitLog + Memtable—comfortably under ScyllaDB's 250k+ shard-per-core capacity.
2. **Dashboard Read Latency Math (Serial Trap vs Token-Aware Batch)**:
   - If an app pod queries 200 devices serially at 2.5 ms per network round trip: `200 × 2.5 ms` = **500 ms** minimum wall-clock time (at 5 ms, a full **1.0 second**!).
   - Firing 200 concurrent non-blocking partition lookups grouped by token replica over persistent connections completes in **~8–12 ms p99**, generating `1,500 × 200 = 300,000 point reads/s` (`25,000 reads/s` per node, served mostly from row cache + Bloom filters).
3. **Billing Relational Sizing (PostgreSQL Primary + Standby)**:
   - 400 ACID transactions/s × 4 rows written + 2 B-tree index updates each ≈ **2,400 random 8 KB page modifications/s** + synchronous WAL flushes (`fdatasync`).
   - Active working set (accounts + open invoices + hot indexes) = **48 GB**.
   - Provisioning two **128 GB RAM, 16-vCPU, 2 TB 30,000-IOPS NVMe** PostgreSQL instances (`shared_buffers = 32 GB`, OS page cache ~80 GB) keeps 100% of hot B-tree internal and leaf pages in RAM, delivering **3–6 ms commit latency** without telemetry writes ever polluting the buffer pool.

### Access Pattern Decision Matrix

When evaluating a new microservice domain, verify these four gates in order:

1. **Atomicity Scope**: Do writes mutate balances, inventory, or foreign-key hierarchies across *multiple distinct entity records* that must succeed or roll back together?
   - If **Yes** → **Relational SQL** (PostgreSQL / MySQL) or **Distributed NewSQL** (CockroachDB / Spanner) if single-primary write IOPS (`~25,000 writes/s`) are genuinely exceeded.
2. **Query Flexibility**: Do product managers, enterprise customers, or financial auditors filter and join across arbitrary attribute combinations not known six months in advance?
   - If **Yes** → **Relational SQL** for OLTP (< 1 TB hot working set) paired with a columnar analytical replica (**ClickHouse** / **DuckDB** / **BigQuery**) via CDC for multi-terabyte OLAP aggregations.
3. **Predictable Single-Key Access at Extreme Velocity**: Are 99% of reads and writes scoped to a known partition key (`device_id`, `chat_channel_id`, `session_token`) at `> 50,000 ops/s` with bounded item sizes?
   - If **Yes** → **Wide-Column LSM** (ScyllaDB / Cassandra) or **Key-Value** (DynamoDB / Redis) with pre-computed denormalized views per UI screen.
4. **Self-Contained Hierarchical Aggregates**: Is an entire entity tree (e.g., a customizable product specification with 80 category-specific attributes) always loaded and saved as one unit under 200 KB?
   - If **Yes** → **PostgreSQL relational core + indexed `JSONB` extension column** (simplest operational footprint!) or **MongoDB** if horizontal shard auto-balancing of pure document collections dominates.

### How the Transactional Outbox Keeps SQL and NoSQL Synchronized

Whenever your architecture splits authoritative transactions (PostgreSQL) from high-throughput read projections (ScyllaDB, DynamoDB, or OpenSearch), trace the exact 5-step delivery guarantee that prevents dual-write drift:

1. **Single Local ACID Commit**: Inside one PostgreSQL transaction (`3 ms`), the API updates `invoices` and inserts an immutable event payload (`event_id = uuidv7()`, `aggregate_id`, `version = 12`, `payload_json`) into `outbox_events`. Either *both* rows commit to WAL or *neither* commits.
2. **Low-Overhead Logical WAL Streaming**: Debezium reads PostgreSQL's `pgoutput` logical replication slot directly from WAL memory/disk without polling `SELECT * FROM outbox_events`, publishing events ordered by `aggregate_id` partition key to **Kafka** (`acks=all`, `min.insync.replicas=2`).
3. **At-Least-Once Idempotent Projection**: Stateless consumer workers read the Kafka partition and upsert into ScyllaDB/DynamoDB conditioned on `version > last_applied_version` (or natural deterministic timestamp/key).
4. **Replay & Rebuild Immunity**: If a bug corrupts a NoSQL projection view six months later, you simply spin up a new NoSQL table, replay historical PostgreSQL snapshots + CDC stream, verify parity, and flip reads—because relational SQL remains the uncorrupted system of record.

## Failure Modes: What Happens When You Skip This

1. **Forcing High-Velocity Time-Series Updates into Relational B-Trees**:
   - **Trigger**: Storing a `devices` row in PostgreSQL and running `UPDATE devices SET last_seen = NOW(), temp = $1 WHERE id = $2` 200,000 times per second.
   - **Exact Cascade**: In PostgreSQL MVCC, every `UPDATE` is physically a soft-delete of the old 8 KB heap tuple plus a brand-new tuple insertion and index pointer updates unless Heap-Only Tuple (HOT) optimization applies. `autovacuum` workers fall behind within minutes; dead tuples swell a 2 GB table to 180 GB; `shared_buffers` fill with garbage versions; checkpoint I/O spikes to 100% NVMe utilization; billing `COMMIT` calls stall behind WAL lock contention and time out after `proxy_read_timeout` (30s).
   - **Architectural Fix**: Move append-heavy telemetry and overwrite-heavy heartbeats to an LSM wide-column store or Redis hash buffer, flushing only coarse aggregates or state transitions to PostgreSQL.
2. **Emulating Multi-Row Joins in Application Loops Over NoSQL ("N+1 Network Storm")**:
   - **Trigger**: Storing normalized `orders`, `line_items`, and `customers` in separate DynamoDB or Cassandra tables without denormalizing for the primary screen query.
   - **Exact Cascade**: Rendering a 50-order admin page executes 1 query + 50 customer lookups + 50 line-item queries = **101 network calls**. At p99 tail latency (15 ms on a single slow replica), the composite request suffers **tail latency amplification** (`1 - (0.99)^101 = 63.8%` chance of hitting at least one p99 slow hop!) and saturates ephemeral sockets.
   - **Architectural Fix**: Either model the workload in SQL where local shared-memory hash/nested-loop joins run in microseconds inside one process, or pre-join data at write time into a single NoSQL partition/item matching the exact UI view.
3. **Dual-Write Inconsistency Across SQL and NoSQL Without an Outbox**:
   - **Trigger**: An API handler commits an order to PostgreSQL and then makes a direct network call to write the order summary into DynamoDB or Elasticsearch.
   - **Exact Cascade**: If the pod crashes, hits an OOM kill, or drops a packet after the PostgreSQL `COMMIT` succeeds but before the NoSQL write completes, the two stores permanently diverge—customers are billed for an order that never appears in their order history screen.
   - **Architectural Fix**: Never dual-write over the network from request threads. Commit an `outbox` row atomically inside PostgreSQL and stream it asynchronously via CDC (Debezium + Kafka) with idempotent upsert keys on the NoSQL consumer.
4. **Treating Schemaless JSON Documents as "Zero-Migration Storage"**:
   - **Trigger**: Renaming `price_usd` (float) to `price_minor_units` (integer cents) in MongoDB or PostgreSQL `JSONB` without dual-reading or backfilling old documents.
   - **Exact Cascade**: Newly deployed pods crash with null-pointer or type-coercion errors the moment a user loads a 6-month-old document, causing corrupt checkout totals on legacy carts.
   - **Architectural Fix**: "Schema-on-read" shifts schema enforcement from the database engine into your application code. Version every document (`schema_v: 2`), deploy code that reads both `v1` and `v2`, run a throttled background backfill job, and only remove `v1` fallback logic once zero `v1` documents remain.

## 💡 Tips & Tricks

- **Modeling**: List your top 5 highest-RPS reads and highest-RPS writes before choosing a database. In SQL, you model **entities first** (3rd Normal Form) and optimize queries later; in NoSQL, you must model **exact queries first** because changing an access pattern later means rewriting every TB of data into a new partition key.
- **Sizing**: Factor index and metadata amplification into RAM budgets—a PostgreSQL row carries a **23-byte tuple header** plus item pointers and 15–30% B-tree fillfactor slack, while each secondary index adds another full B-tree on disk and in `shared_buffers`.
- **Operations**: When starting a greenfield product with uncertain query patterns and < 10,000 writes/s, default to **PostgreSQL** (using `JSONB` columns strictly for variable extension attributes, never for core foreign keys). Prematurely adopting NoSQL before access paths stabilize forces painful application-side join rewrites.
- **Latency**: Use Bloom filters and `TimeWindowCompactionStrategy` (TWCS) on NoSQL time-series tables so point lookups and recent-window reads inspect 1 SSTable instead of merging tombstone-riddled fragments across 30 SSTables.
- **Polyglot Boundaries**: Keep each microservice owning at most **one authoritative primary store** and treat secondary NoSQL/search engines strictly as asynchronous **derived views** fed by CDC—never allow two services or two databases to share mutable source-of-truth ownership of the same entity field.
- **Cost**: Separate hot operational state from cold audit history early—streaming > 30-day NoSQL records to S3 Parquet files cuts storage bills by **85–90%** compared to provisioned NVMe replicas.

### Pre-Production Storage Architecture Sign-Off Checklist

Before locking in SQL, NoSQL, or a hybrid outbox pipeline in an Architecture Decision Record (ADR), verify every answer:

- **Peak Write IOPS vs Single-Primary Ceiling**: Have you multiplied peak mutations/s by `(1 + secondary_index_count)` and verified whether a single 32-vCPU NVMe PostgreSQL Primary (`~25,000 writes/s`) already covers 3 years of projected growth without distributed complexity?
- **Hardest Cross-Entity Query**: Can your chosen engine execute the business's #1 multi-entity filter/sort/join inside `< 15 ms` p99 *without* doing 100+ application-layer network round trips?
- **Consistency & Audit Invariants**: If a node crashes mid-request or two requests arrive 1 millisecond apart for the same account, does the storage engine natively prevent lost updates and partial multi-record mutations?
- **Compaction & Vacuum Headroom**: Have you budgeted at least `30%` free NVMe space and `40%` IOPS headroom for background PostgreSQL `autovacuum` checkpoints or ScyllaDB/Cassandra SSTable compaction?
- **Backup & Point-in-Time Recovery (PITR) Speed**: Have you timed how fast you can restore an accidental `DROP` or bad application deploy across your SQL WAL archive vs multi-node NoSQL snapshot ring (`sstableloader`)?
- **Operational Team Readiness**: Does your on-call SRE rotation actually know how to diagnose LSM compaction stalls, tombstone storms, or MVCC `xmin` wraparound at 3:00 AM?

## ⚠️ Edge Cases & Gotchas

- **Tombstone Landmines in LSM Engines**: Deleting 100,000 rows in Cassandra or ScyllaDB does **not** free disk immediately—it writes 100,000 deletion markers (*tombstones*). A range scan that sweeps across `tombstone_failure_threshold` (default `100,000`) aborts mid-query with a hard read failure! Prefer expiring whole time-bucketed partitions or `TWCS` TTLs over explicit `DELETE` storms.
- **DynamoDB Hot Partition Dilution Myth**: Provisioning 50,000 WCU on a DynamoDB table does **not** allow 50,000 writes/s to a single partition key (`tenant_id = "acme"`). Every individual physical partition enforces a hard ceiling of **1,000 WCU (1 KB writes/s)** and **3,000 RCU**. Hot keys require write-sharding suffixes (`acme#0` .. `acme#15`).
- **PostgreSQL `JSONB` Toast Overhead**: Storing > 2 KB JSON blobs inside frequently updated PostgreSQL rows triggers TOAST compression/out-of-line storage. Updating *any* field inside a large `JSONB` column rewrites the **entire** TOASTed JSON blob in WAL and heap, multiplying write amplification 10–50×.
- **Clock Skew in Last-Write-Wins NoSQL**: Standard quorum writes in Cassandra/ScyllaDB resolve concurrent updates using client or coordinator **wall-clock microsecond timestamps**. If one app pod's NTP daemon drifts 150 ms ahead, its stale write silently wins over subsequent writes from healthy pods for the next 150 ms! Enforce Chrony NTP bounds (`maxclockerror < 10ms`).
- **Connection Exhaustion on Direct SQL Pools**: Scaling 80 Kubernetes pods with a default ORM pool of `max = 20` opens **1,600 idle/active PostgreSQL backend processes**, consuming ~16 GB of process memory and thrashing CPU context switches before a single heavy query runs. Always interpose PgBouncer in transaction mode.

## 🧠 Spot the Architecture Flaw

A fintech team designs a payment wallet service handling **6,000 peer-to-peer transfers per second** at peak. Because they want "horizontal NoSQL scale," they store each user's wallet balance as an item in **Cassandra** (`replication_factor = 3`), reading the sender's balance at `LOCAL_QUORUM`, checking `balance >= amount` in their Node.js API pod, and issuing two `LOCAL_QUORUM` writes (`sender.balance = old - amount` and `recipient.balance = old + amount`).

Under a promotional spike, two concurrent API pods process two separate $100 transfers from the same user whose starting balance is $120. What exact financial bug occurs, why didn't `LOCAL_QUORUM` prevent it, and how would you redesign the storage architecture?

<details>
<summary>Check your reasoning</summary>

1. **The Exact Failure (Double-Spend / Lost Update + Non-Atomic Partial Transfer)**:
   - Both Pod A and Pod B read the sender's balance at `T = 0` via `LOCAL_QUORUM` and both receive `$120`.
   - Both pods validate `$120 >= $100` in application memory and pass!
   - Pod A writes `sender.balance = $20` (timestamp `T1`) and credits Recipient X `+$100`. One millisecond later, Pod B writes `sender.balance = $20` (timestamp `T2`) and credits Recipient Y `+$100`.
   - Because Cassandra `LOCAL_QUORUM` uses **Last-Write-Wins (LWW)** without read-write isolation locks, Pod B overwrites Pod A's deduction. The user spent **$200** from a **$120** wallet and still has **$20** left! Worse, if Pod A crashes after debiting the sender but before crediting the recipient, $100 vanishes because there is no multi-partition rollback.
2. **Why `LOCAL_QUORUM` Wasn't Enough**:
   - Quorum (`R + W > N`) only guarantees **single-register linearizable read visibility of completed writes**; it provides **zero isolation** across concurrent read-check-write cycles and **zero multi-row atomicity**.
3. **The Architectural Fix**:
   - Move wallet balances and double-entry ledger entries into **ACID Relational SQL** (sharded PostgreSQL with PgBouncer, or CockroachDB/Spanner if multi-node distributed SQL is required).
   - Execute each transfer inside a single database transaction that acquires deterministic row locks ordered by `account_id ASC` (`SELECT balance FROM wallets WHERE account_id IN ($low, $high) ORDER BY account_id FOR UPDATE`), verifies `sender_balance >= amount`, inserts two immutable double-entry `ledger_entries` rows (`-100` and `+100`) guarded by an `idempotency_key` unique constraint, updates both balances, and commits atomically. At 6,000 transfers/s (~18,000 row writes/s), two to four PostgreSQL shards partitioned by `account_id` (with cross-shard transfers coordinated via a durable Saga / TigerBeetle ledger engine) handle the load cleanly with zero lost updates.

</details>
