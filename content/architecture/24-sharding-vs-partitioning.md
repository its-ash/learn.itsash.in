---
title: "Sharding vs partitioning"
description: "Divide ownership without creating hot spots."
section: "Database architecture"
tags: ["database architecture", "tenant key", "routing map", "shard", "local partition"]
---

# Sharding vs partitioning

💡 **In plain English**: Partitioning splits one big table inside one database engine into sub-tables (great for TTL drops and index cache locality). Sharding splits data *across independent database servers* (great for scaling write IOPS and blast radius). Sharding the wrong key gives you 60% of traffic on one shard — the whale tenant. Use compound routing keys so no single hot tenant can dominate a physical shard.

Imagine running a multi-tenant logistics and fleet-tracking platform. After two years of explosive growth, two crises hit in the same week: first, your 14 TB `gps_events` table takes 19 hours to delete expired 90-day-old records, choking NVMe IOPS with vacuum dead-tuple churn; second, your largest enterprise customer—a national parcel carrier generating **60% of all platform traffic**—launches peak holiday scanning at 40,000 writes/s, saturating your single Primary PostgreSQL node's CPU and WAL disk!

A junior engineer pitches "Let's shard by `tenant_id` across 64 shards!"—only to discover after three months of migration pain that all 60% of that mega-customer's writes still land on **Shard #17**, melting it just as fast as before while the other 63 shards sit at 2% CPU! A Principal Architect distinguishes **local table partitioning** (splitting one large logical table into smaller physical sub-tables *inside the same database engine* for lifecycle retention and index cache locality) from **horizontal sharding** (splitting data ownership *across independent database servers* to scale write IOPS, CPU, and failure blast radius)—and designs compound routing keys that immunize the cluster against whale tenants and celebrity hot spots.

::request-flow{notes="Identify the owner of each record before routing.|Resolve the key against the current placement version.|Select the independent database responsible for that range.|Narrow the query again by time or another local key." actions="Lookup,Route,Locate,Route,Locate" fork="2" branch="Shard B" reason="Route a different key" steps="Tenant key/Routing map/Shard/Local partition"}
::

::scale-bars{title="Whale-tenant write heat on physical shards" bars="Whale on naive tenant hash,100,60% of 40000 writes-s lands on one shard (bottleneck)|Whale on 16 compound buckets,6,each bucket takes 1/16 of the whale|Balanced ring one-of-8 clusters,13,128 of 1024 vshards per cluster|Idle shards during the outage,2,63 shards sat at 2% CPU"}
::

<details>
<summary>Check your reasoning: Quick thought experiment before diving in</summary>

**Scenario**: You shard an `orders` database across 16 independent PostgreSQL clusters by `hash(user_id) % 16`. Now Product asks for an internal Operations page showing *"The 50 most recent orders placed across the entire platform, sorted by `created_at DESC`."* What did sharding just do to that simple query?

**Answer**: It turned a 0.2-millisecond single-index seek into a **16-way scatter-gather fan-out**! The router must query **all 16 shards in parallel** (`LIMIT 50` on each), wait for the *slowest* of all 16 shards (tail latency amplification!), merge-sort 800 candidate rows in coordinator memory, and if **any single shard** is unreachable, the page either errors out or silently omits orders. Cross-shard queries and cross-shard joins are the steep permanent tax of sharding—which is why you squeeze vertical hardware, index tuning, read replicas, and local partitioning dry *before* sharding!

</details>

## Trace the deployment

In this interactive lab, NGINX sits between the client and two stateless application servers, picking a healthy server per request. The application resolves the target database shard deterministically by order ID, while each shard independently replicates its own slice of data to its follower replica. Write two orders that hash to different paths and trace where each piece of state lives.

::network-lab
::

## Production Topology & Component Wiring

A well-architected sharded and locally partitioned storage tier combines **directory + consistent-hash shard routing** outside the database with **declarative time partitioning** inside each shard:

1. **Edge & Stateless App Tier**: Traffic terminates at Envoy/NGINX and reaches stateless API pods. Every request carries an explicit routing context (`tenant_id` and, for high-volume sub-entities, `device_id` or `order_id`).
2. **Shard Routing Layer (Smart Coordinator / Vitess `VTGate` / Citus / App Routing Map)**:
   - **Never use naive `hash(key) % N` against physical hostnames!** Instead, map keys into **1,024 fixed logical virtual shards (vshards / hash slots)** (`crc32(shard_key) % 1024`), and map ranges of virtual shards onto **8 physical database clusters** (`Shard_01` owns vshards `0..127`, `Shard_02` owns `128..255`, etc.) via a versioned routing map cached in every pod (backed by etcd and refreshed on version mismatch).
   - **Whale-Tenant Compound Bucketing ("Virtual Tenants")**: Normal tenants map `tenant_id → 1 virtual bucket` (`bucket_count = 1`, preserving 100% single-shard multi-table ACID transactions for 99.9% of customers!). Oversized whale tenants flagged in the routing directory (`bucket_count = 16`) route via `hash(tenant_id + ":" + (hash(device_id) % 16))`—spreading one giant customer evenly across 16 physical shards while bounding scatter-gather reads for that customer to at most 16 known buckets rather than all 128 shards!
3. **Shard-Local Connection Multiplexing**: Each physical shard (`Shard_01` .. `Shard_N`) runs its own dedicated **PgBouncer pool + Primary + Quorum Sync Standby + Async Read Replica** (an independent cell whose failure affects only `1 / N` of tenants).
4. **Inside Each Physical Shard (Declarative Local Partitioning)**:
   - Inside `Shard_01`, high-growth append tables (`gps_events`) use native declarative range partitioning (`PARTITION BY RANGE (recorded_at)` with daily or weekly child tables managed automatically by `pg_partman` 7 days ahead).
   - Dropping 90-day-old data becomes an instant `DROP TABLE gps_events_2026_08_15` (a millisecond filesystem `unlink()` releasing 100% of gigabytes immediately with **zero `DELETE` WAL storm and zero `autovacuum` dead tuples**!), while today's active B-tree index fits entirely inside each shard's `shared_buffers` RAM!

## Technology Choices & Critical Parameters

Match your partitioning and sharding topology to whether you need lifecycle pruning, single-tenant transactional locality, or global linear write scaling:

| Strategy & Stack | Scope of Split | Best Workload Fit | Critical Parameters & Limits | What Breaks When Misapplied |
| :--- | :--- | :--- | :--- | :--- |
| **Local Declarative Range Partitioning** (PostgreSQL `PARTITION BY RANGE` + `pg_partman`) | Single database server (1 Primary) | Time-series logs, invoices, audit events needing instant TTL drops & hot working-set B-trees | `enable_partition_pruning = on`, keep active child count **< 100–300 partitions** per table | Creating 10,000 tiny daily/tenant partitions on one PG server explodes query planning latency and `LockManager` shared-memory slots (`max_locks_per_transaction`)! |
| **Middleware MySQL/PG Sharding** (**Vitess** / **Citus**) | Multi-server horizontal cluster behind SQL proxy (`VTGate` / Coordinator) | SaaS B2B platforms & giant OLTP marketplaces outgrowing a single Primary (> 30k–50k writes/s or > 5–10 TB hot OLTP) | Vindex / Distribution column (`tenant_id`), virtual keyspace slots (`1024+`), scatter query timeout (`vtgate_query_timeout = 3s`) | Queries missing the `Vindex` / shard key trigger full-cluster scatter-gather queries across every shard, collapsing cluster QPS. |
| **Consistent-Hash Ring Sharding** (ScyllaDB, Cassandra, Redis Cluster) | Automatic multi-node token ring (`16,384` slots in Redis; `256` vnodes in Cassandra) | High-throughput point/partition lookups with zero cross-shard transactions | Compound partition key `((tenant_id, day_bucket), event_ts)`, vnodes/tokens, streaming bandwidth cap during rebalance (`stream_io_throughput_mb_per_sec`) | Unthrottled node addition triggers aggressive background SSTable streaming across the ring, stealing 50% of disk/network I/O from live traffic. |
| **Dynamic Range-Split Distributed SQL** (CockroachDB, TiDB, Spanner) | Auto-splitting 64–512 MB lexicographical key ranges across Raft groups | Elastic global OLTP needing multi-shard ACID transactions without manual resharding | Range size (`64MB–512MB`), **never use monotonic `SERIAL` / `AUTO_INCREMENT` PKs** (use UUIDv4 or hash-sharded indexes!) | Sequential integer primary keys append 100% of new writes to the **single highest lexicographical range** on 1 node—creating a fatal single-range write bottleneck! |

### Shard Key Selection Scorecard

Choosing a shard key is the hardest irreversible decision in database architecture—evaluate candidate keys across four axes before writing a line of migration code:

| Candidate Shard Key | Cardinality & Evenness | Single-Tenant Query Locality | Whale / Celebrity Hotspot Immunity | Resharding Flexibility |
| :--- | :--- | :--- | :--- | :--- |
| **`created_at` (Time Range)** | High cardinality, **0% write distribution** | Poor (1 tenant spans all shards) | **Fails**: 100% of live writes hit 1 "today" shard! | Good for local partitions; **terrible for horizontal shards** |
| **`tenant_id` (Pure Hash)** | Medium-High (`5k–500k` tenants) | **100% single-shard joins & ACID!** | **Fails on Whale Tenants**: 1 tenant with 60% load melts 1 shard | Requires virtual-shard directory (`1,024` vshards) |
| **`device_id` / `order_id` (Entity Hash)** | Ultra-High (`100M+` entities), near-perfect balance | **Poor**: listing 1 tenant's recent 20 orders scatters across *every* shard! | Excellent (unless 1 single viral order/SKU gets 50k writes/s) | Easy via virtual hash slots |
| **`(tenant_id, sub_bucket)` Adaptive Compound Key** | Ultra-High & uniform | **Optimal**: `bucket_count = 1` for 99.9% of tenants (1-shard ACID!); `16` buckets only for whales! | **Excellent**: caps any single whale shard slice to `Total_Whale_Load / K` | **Gold Standard** for B2B multi-tenant SaaS |

### Zero-Downtime Live Shard-Split Protocol (6 Phases)

How do you split an overloaded physical `Shard_04` (owning virtual shards `384..511`) into `Shard_04` (`384..447`) and `Shard_17` (`448..511`) at 2:00 PM with zero dropped customer traffic?

1. **Provision & Configure Target**: Stand up `Shard_17` (Primary + Sync Standby + PgBouncer) with identical schema and time partitions.
2. **Consistent Snapshot + Logical CDC Stream**: Start a logical replication slot (`pgoutput` / Vitess `VReplication`) on `Shard_04` filtered strictly to `vshard_id BETWEEN 448 AND 511`, copying the historical snapshot throttled at `200 MB/s` while buffering ongoing WAL mutations.
3. **Continuous Catch-Up & Live Checksum (`VDiff`)**: Replay buffered WAL until replication lag drops below `5 ms`, then run an online row-by-row cryptographic hash comparison verifying `100%` data parity between `Shard_04` and `Shard_17` for `vshards 448..511`.
4. **Sub-Second Write Fence & Drain (`< 400 ms`)**: Pause incoming writes to `vshards 448..511` inside the routing proxy (`VTGate` / PgBouncer pause queue—clients simply see `+250 ms` latency, zero errors!), wait `~5 ms` for the final WAL LSN on `Shard_04` to apply on `Shard_17`.
5. **Atomic Routing Map Version Bump**: Publish routing map `version = 43` in etcd assigning `vshards 448..511 → Shard_17` (and immediately establish **reverse CDC replication** `Shard_17 → Shard_04` for those vshards!), then unpause writes.
6. **24-Hour Soak & Cleanup**: If any anomaly appears on `Shard_17`, flip etcd back to `version = 42` in `< 1 second` with zero data loss thanks to reverse replication! After 48 clean hours, drop reverse replication and delete the inactive `vshards 448..511` rows from `Shard_04`.

## Capacity & Sizing Math

Let us run the exact sizing math on our fleet telemetry & order platform to prove why naive tenant sharding fails, how compound bucketing balances the cluster, and how zero-downtime shard splitting budgets bandwidth.

| Design Approach | Hotttest Shard Write Load | Coldest Shard Write Load | Online Storage (`14d` Hot + `76d` Tiered) | Outcome Under Holiday Peak |
| :--- | :--- | :--- | :--- | :--- |
| **1 Unsharded Primary (`12k` ceiling)** | `80,000 writes/s` (`667%` load) | N/A | `435 TB` (`3,950%` over `11 TB` limit) | Immediate total cluster collapse |
| **16 Shards by Naive `hash(tenant_id)`** | **`50,133 writes/s`** on `Shard_07` (`418%` load!) | `2,000 writes/s` (`17%` load) | `40.6 TB` hot on `Shard_07` | `"MegaParcel"` melts `Shard_07`; 15 shards sit idle |
| **16 Shards by Adaptive `(tenant_id, bucket)` + 14d Local Partitions** | **`~5,000 writes/s`** on every shard (`42%` load!) | **`~5,000 writes/s`** (`42%` load) | **`4.2 TB` hot NVMe/shard** + S3 Parquet archive | **Linear scaling, `2.4×` headroom on every shard!** |

### Workload Assumptions
- **Total cluster write rate**: **80,000 telemetry + status writes/s** (`500 bytes` per row + 2 local indexes).
- **Traffic skew (Pareto / Whale Effect)**: Customer `"MegaParcel"` generates **48,000 writes/s (60%)** across 1.2 million delivery scanners; 4,999 other tenants generate the remaining **32,000 writes/s (40%)**.
- **Retention**: **90 days** online hot queryable (`80,000 × 500B × 86,400s × 90d` = **311 TB** raw logical data; **~435 TB** with B-tree indexes & page slack).
- **Single Shard Safe Ceiling**: One 32-vCPU, 256 GB RAM, 16 TB NVMe PostgreSQL Primary safely sustains **12,000 writes/s** (at < 60% CPU/IOPS headroom) and **11 TB** usable data (leaving 30% free NVMe + filesystem slack).

### Step-by-Step Sizing Calculation

1. **Minimum Shard Count (Compute Bound vs Storage Bound)**:
   - By **write throughput**: `80,000 writes/s / 12,000 writes/s per shard` = `6.67` → at least **8 shards** (better: **16 shards** at `5,000 writes/s` each = 42% normal load!).
   - By **storage footprint**: `435 TB / 11 TB usable per shard` = `39.5` → **Storage-bound!** We must either provision **40 PostgreSQL shards** OR compress/tier older weekly partitions (`> 14 days`) to columnar/object storage while keeping **14 days hot** (`435 TB × 14/90 = 67.6 TB / 11 TB` → **8 to 16 shards**!). Tiering cold partitions past day 14 cuts shard count from **40 clusters down to 16 clusters** (saving 24 Primary + 48 Standby/Replica VMs!).
2. **Proving the Whale-Tenant Skew Math**:
   - **Naive `hash(tenant_id)` across 16 shards**: `"MegaParcel"` maps to 1 shard (`Shard_07`), slamming it with **48,000 writes/s** (`400%` of its 12,000 writes/s ceiling → instant WAL/CPU meltdown!), while the other 15 shards average only `2,133 writes/s` (`18%` load).
   - **Compound Bucketing (`bucket_count = 16` for `"MegaParcel"`)**: Routing `"MegaParcel"` by `(tenant_id, crc32(scanner_id) % 16)` distributes its `48,000 writes/s` evenly across all 16 shards (`3,000 writes/s` per shard). Combined with the other 4,999 tenants (`~2,000 writes/s` per shard), **every single shard sits smoothly at ~`5,000 writes/s` (42% capacity)**!
3. **Live Shard-Split Migration Time (Moving 64 Virtual Shards = `4 TB` Without Downtime)**:
   - Suppose `Shard_04` grows hot and we split half its virtual shards (`4 TB`) onto a new `Shard_17` via logical replication (`pgoutput` / Vitess `VDiff`):
   - Initial snapshot copy throttled to `200 MB/s` (so live NVMe read latency never spikes above 2 ms): `4,194,304 MB / 200 MB/s` = **20,971 seconds (~5.8 hours)**.
   - During those 5.8 hours, `Shard_04` accumulates `2,500 writes/s × 500B = 1.25 MB/s` of logical WAL changes (`~26 GB` delta), streamed continuously in real time until lag reaches `< 5 ms`.
   - Atomic routing-map cutover (`version 42 → 43` in etcd, fencing writes on moved vshards during final LSN drain): **< 400 milliseconds of paused writes, zero dropped requests**!

### Handling Cross-Shard Workflows Without Distributed Deadlocks

Once data lives across 16 physical shards, three recurring product requirements demand explicit architectural patterns:

1. **Global Unique Lookups (`email` → `tenant_id` / `user_id`)**: Maintain a lightweight **Directory / Lookup Table** sharded by `hash(LOWER(email))`. Writes claim uniqueness on the directory shard first, then write the entity on the primary `tenant_id` shard via an idempotent retryable workflow.
2. **Cross-Shard Transfers (`Tenant A` pays `Tenant B`)**: Model as a **Durable Saga** driven by an orchestrator or transactional outbox: Step 1 commits a local `DEBIT_PENDING` ledger entry on `Shard(Tenant A)` → emits Kafka event → Step 2 applies idempotent `CREDIT` on `Shard(Tenant B)` → Step 3 marks `DEBIT_COMPLETED` (or runs an idempotent `REFUND_COMPENSATION` credit on `Shard(Tenant A)` if `Tenant B`'s account is frozen/closed).
3. **Platform-Wide Analytics & Search ("All overdue invoices across all 5,000 tenants")**: Never scatter-gather complex analytical filters across 16 OLTP primaries! Stream CDC (`Debezium → Kafka`) from all 16 shards into a unified **ClickHouse / BigQuery** analytical warehouse or **OpenSearch** cluster purpose-built for cross-tenant aggregations.

## Failure Modes: What Happens When You Skip This

1. **Modulo Resharding Catastrophe (`hash(key) % N` → `hash(key) % (N + 1)`)**:
   - **Trigger**: An app routes directly via `crc32(user_id) % 8` to 8 physical shard hostnames. Traffic doubles, and the team adds a 9th shard (`% 9`).
   - **Exact Cascade**: Changing `% 8` to `% 9` remaps **`8/9` (`88.9%`) of every key in the entire database** to a different physical server simultaneously! Any attempt to deploy `% 9` without an offline multi-hour stop-the-world reshuffle causes 89% of user logins and orders to read empty shards (`404 Account Not Found`) and write split state across old and new shards.
   - **Architectural Fix**: Always decouple logical **virtual shards** (e.g., `1,024` or `4,096` immutable logical buckets) from physical database hosts via a lookup map, or use consistent hashing with virtual nodes so adding 1 node to 8 moves strictly `1/9` (`11.1%`) of buckets via background logical replication before flipping those specific bucket pointers.
2. **PostgreSQL `LockManager` Exhaustion From Over-Partitioning ("10,000 Child Tables")**:
   - **Trigger**: A team creates one declarative PostgreSQL partition *per tenant* (`8,000` tenants) × *12 monthly partitions* = **96,000 child partition tables** inside one PostgreSQL instance, and runs a query whose `WHERE` clause uses a runtime subquery or volatile function (`WHERE created_at > get_cutoff()`) that prevents compile-time partition pruning.
   - **Exact Cascade**: The executor acquires an `AccessShareLock` on **thousands of child tables and their indexes** in one query, blowing right past `max_locks_per_transaction * max_connections` shared memory (`out of shared memory — HINT: You might need to increase max_locks_per_transaction`) and stalling fast-path lock slots across all 16 `LWLock:LockManager` partitions! CPU hits 100% purely inside kernel spinlocks while actual query throughput drops to zero.
   - **Architectural Fix**: Keep declarative local partitions purely coarse-grained by **time** (weekly or monthly, keeping active child tables `< 100–200`), ensure query predicates allow static/execution-time partition pruning (`enable_partition_pruning = on`), and never create one physical table per SaaS tenant at scale.
3. **Global Secondary Index / Cross-Shard Unique Constraint Violation**:
   - **Trigger**: Users are sharded by `user_id`, while the system must enforce globally unique `email` addresses at signup (`INSERT INTO users ...`).
   - **Exact Cascade**: A PostgreSQL `UNIQUE (email)` index inside `Shard_03` only inspects rows living on `Shard_03`! Two concurrent signup requests for `alice@example.com` generating two different random `user_id` UUIDs route to `Shard_03` and `Shard_11`, both pass their local unique checks, and create **duplicate accounts for the same email**—breaking login lookup and password reset security!
   - **Architectural Fix**: Maintain a dedicated **Lookup Vindex / Global Directory Table** itself sharded deterministically by `hash(LOWER(email))`! Signup first atomically claims `(LOWER(email) → user_id)` on the email-keyed shard (`UNIQUE`), and only then creates the user profile on the `user_id` shard (wrapped in an idempotent Saga so failed profile creation retries cleanly).
4. **Distributed Two-Phase Commit (2PC) Blocking Convoy Across Shards**:
   - **Trigger**: Wrapping routine cross-shard checkout writes inside synchronous `PREPARE TRANSACTION` / `COMMIT PREPARED` (XA 2PC) across 3 shards from an application coordinator without HA recovery.
   - **Exact Cascade**: If the app pod crashes *after* `Shard_01` and `Shard_02` execute `PREPARE TRANSACTION` but before sending `COMMIT PREPARED`, those prepared transactions hold **exclusive row locks AND pin the global transaction horizon (`xmin`) indefinitely**! Not only do concurrent writes to those rows deadlock/timeout, `autovacuum` across the entire shard cannot reclaim *any* dead tuples anywhere in the database until an operator manually resolves `pg_prepared_xacts`!
   - **Architectural Fix**: Co-locate transactional entity trees under the same shard key (`tenant_id` or `order_id`), and handle rare cross-shard workflows via asynchronous **Saga orchestration + Transactional Outbox** with compensating actions—reserving consensus distributed transactions for native Raft/Paxos engines (CockroachDB/Spanner) built with non-blocking lock recovery.

## 💡 Tips & Tricks

- **Decision Ladder**: Climb the database scaling ladder **in strict order**: (1) Composite Index & Query Access-Path Fixing → (2) PgBouncer Pooling + Read Replicas + Redis Caching → (3) Vertical NVMe/RAM Scaling + Local Time Partitioning/Archiving → (4) Functional Service Splitting (move `audit_logs` out of `core_db`) → (5) **Horizontal Sharding** (last resort when single-domain OLTP writes exceed one big primary!).
- **ID Generation**: Never use shard-local `1, 2, 3...` `SERIAL` auto-increment integers in a sharded cluster—IDs will collide across shards! Generate **64-bit Snowflake IDs** (`41-bit timestamp + 10-bit shard/worker ID + 12-bit sequence`) or **128-bit UUIDv7** (time-ordered leading bits for B-tree page locality + cryptographic randomness), embedding the **virtual shard ID directly inside bits of the ID** so `GET /orders/ord_...` knows which shard to query **with zero lookup-table hop**!
- **Operations**: Always create a `DEFAULT` partition on PostgreSQL range-partitioned tables *and* monitor that its row count stays **strictly `0`**! Without a `DEFAULT` partition, if `pg_partman` cron fails on Dec 31, every write on Jan 1 crashes with `no partition of relation found for row`; *with* an unmonitored `DEFAULT` partition that silently swallows 50M rows, later trying to `ATTACH` a new partition takes an exclusive full-table validation scan lock!
- **Resharding Verification**: Before cutting traffic over to a newly split shard, run a continuous checksum comparator (like Vitess `VDiff`) comparing primary keys + row hashes between source and target virtual shards while dual-replaying CDC, and keep reverse replication running for 24 hours post-cutover so rollback takes < 1 second.
- **Schema Rollouts Across Shards**: Automate DDL deployments across all `N` shards in canary waves (1 canary shard → 25% → 100%) using non-blocking online schema tools (`gh-ost` / `Vitess Online DDL` / PG `CONCURRENTLY`), and enforce application tolerance for `(version N, version N+1)` mixed shard states during rollout windows.
- **Broadcast Reference Tables**: Replicate tiny, rarely mutated lookup tables (`currencies`, `countries`, `plan_tiers`, `< 50 MB`) asynchronously to **every shard** so local SQL `JOIN`s against reference metadata still execute inside a single shard with zero cross-network calls.

### Sharding & Partitioning Readiness Checklist

Before splitting any production monolith table across physical shards, confirm every item below:

- **Virtual-to-Physical Decoupling**: Do keys map to fixed logical virtual buckets (`>= 1,024` vshards) rather than `hash(key) % physical_host_count`?
- **Whale & Celebrity Escape Hatch**: If your #1 tenant grows to `50%` of total company traffic tomorrow, does your routing directory support splitting that tenant across `K` sub-buckets without changing external API contracts?
- **99% Single-Shard Query Enforcement**: Have you instrumented query middleware to reject (or alert loudly on) any OLTP request that omits the shard key and triggers a full-cluster scatter-gather scan?
- **Local Partition Count Discipline**: Inside each PostgreSQL shard, does every partitioned table stay below `~200` active child partitions with automated `pg_partman` pre-creation 7 days ahead and S3 archival/drop automation?

## ⚠️ Edge Cases & Gotchas

- **Single Hot Key Cannot Be Fixed by Adding More Shards**: If 50,000 users simultaneously increment a single live-stream `"like_count"` or buy the exact same flash-sale SKU `sku_iphone_black`, hashing `sku_id` across 1,000 shards still sends **100% of those 50,000 writes to 1 single shard**! Hot single keys must be split via **salted write sub-buckets** (`sku_iphone_black#0 .. #31`, summed on read) or coalesced in memory/stream batches before hitting storage.
- **Local Unique Indexes Require the Partition Key**: In PostgreSQL declarative partitioning, you **cannot** enforce `UNIQUE (order_id)` across all time partitions unless the partition column (`created_at`) is also part of the unique key (`UNIQUE (order_id, created_at)`)—because PostgreSQL does not maintain a single global B-tree spanning child tables.
- **Scatter-Gather Tail Latency Math**: When an unsharded query runs at `p99 = 12 ms`, fanning that query out across **32 shards** means the probability that *at least one* shard experiences a p99 hiccup on any single user request is `1 - (0.99)^32 = 27.5%`! Your cluster's `p73` instantly becomes the old single-node `p99`. Bound scatter queries tightly or maintain dedicated Elastic/ClickHouse search projections for global cross-tenant admin views.
- **Dual-Write Trap During Shard Split**: Never try to split a live shard by making application pods write to both Old Shard and New Shard simultaneously—network races out-of-order concurrent updates (`Update A` lands first on Old, `Update B` lands first on New), corrupting rows permanently. Always keep **one authoritative writer** per virtual shard and replicate changes shard-to-shard via ordered WAL/CDC log position.
- **Clock Drift Breaking Time-Partition Pruning**: If an IoT device with a dead CMOS battery sends `recorded_at = 1970-01-01` or `2099-05-01`, range partitioning by raw client timestamp either errors out or creates thousands of junk historical/future partitions. Partition by **server ingestion timestamp (`received_at`)** (or clamp client timestamps within `[NOW() - 7d, NOW() + 5m]`).

## 🧠 Spot the Architecture Flaw

A social gaming backend stores `player_scores` and `clan_memberships` across **12 MySQL shards** routed in application code via `shard_id = crc32(player_id) % 12`, using shard-local `AUTO_INCREMENT` primary keys (`id BIGINT AUTO_INCREMENT`).

Next quarter, traffic triples and the CTO asks the team to:
1. Scale from **12 shards to 20 shards** next Tuesday night with `< 1 minute` of maintenance downtime.
2. Launch a real-time **"Clan Leaderboard"** endpoint (`4,000 requests/s`) fetching the top 25 highest-scoring members of a 500-player `clan_id`.

Identify **three distinct architectural flaws** in their current design that will torpedo both requirements, and explain the exact Principal-level redesign.

<details>
<summary>Check your reasoning</summary>

1. **Flaw 1 — Physical Modulo `% 12 → % 20` Prevents Zero-Downtime Scaling**:
   - Changing `crc32(player_id) % 12` to `% 20` remaps **80% of all players** across all 12 shards simultaneously (`1 - gcd(12,20)/20` overlap shifts everywhere). Without virtual shard indirection (for example, `1,024` fixed virtual buckets mapped to physical clusters via a routing directory or Vitess keyspaces), they cannot pre-replicate specific buckets in the background and flip routing pointers atomically under 1 minute!
2. **Flaw 2 — Shard-Local `AUTO_INCREMENT` Collides During Any Shard Merge/Split**:
   - Shard 1 already has `id = 50,001` and Shard 2 *also* has a completely different row with `id = 50,001`! The moment you reshard or move rows from Shard 1 and Shard 2 onto Shard 13, primary keys **collide violently** (`Duplicate entry '50001' for key 'PRIMARY'`). Every sharded table must use globally unique IDs (64-bit Snowflake IDs encoding the virtual shard ID, or 16-byte binary UUIDv7).
3. **Flaw 3 — Co-Location Mismatch Causes `4,000 × 12 = 48,000 QPS` Scatter-Gather Storm**:
   - Because data is sharded by `player_id`, a 500-member clan has its players scattered across **all 12 (soon 20!) shards**! Serving `GET /clans/{clan_id}/leaderboard` at `4,000 requests/s` either executes `4,000 × 20 = 80,000 shard queries/s` (suffering 20-way tail latency amplification) or requires fetching 500 player IDs first and fanning out multi-GETs across every shard.
4. **The Principal Redesign**:
   - Replace `% 12` with **1,024 virtual shards** behind Vitess (or a versioned etcd routing map) and migrate IDs to **64-bit Snowflake IDs** (or `AUTO_INCREMENT` offset/increment `auto_increment_increment = 1024` as a legacy bridge during migration).
   - For the `4,000 QPS` Clan Leaderboard read path, maintain a **Redis Sorted Set (`ZADD clan:{clan_id}:lb score player_id`)** (or an async CDC-projected `clan_scores` table co-located/sharded by `clan_id`!) updated asynchronously via transactional outbox/CDC whenever a player's score changes—serving `ZREVRANGE clan:{clan_id}:lb 0 24 WITHSCORES` in **0.3 ms** from 1 single Redis shard with zero scatter-gather!

</details>
