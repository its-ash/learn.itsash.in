---
title: "Event sourcing"
description: "Rebuild history from immutable business events."
section: "Architecture patterns"
tags: ["architecture patterns", "command", "version check", "event stream", "snapshot"]
---

# Event sourcing

Imagine running a billing platform for 2 million enterprise subscriptions. On Tuesday morning, a CFO opens a dispute: their invoice jumped by $14,200, yet your `subscriptions` database row only shows the current plan tier, seat count, and an `updated_at` timestamp from three days ago.

When you overwrite a single mutable database row on every upgrade, seat adjustment, coupon redemption, and proration credit, you destroy the exact sequence of business facts that produced the balance. Worse, bolting on an `audit_logs` table written alongside the main table without strict serialization invites silent drift whenever a background job updates one table and fails or races on the other.

A Principal Architect flips the storage model inside out: **immutable domain events become the primary source of truth, and current state becomes a derived cache**. Instead of mutating a subscription row in place, every state change is appended as an immutable fact—`SubscriptionCreated`, `SeatsAdded`, `CouponApplied`, `PlanUpgraded`—with a strictly monotonically increasing integer revision per stream. Current balance is simply the deterministic left-fold of those facts, accelerated by periodic snapshots and projected asynchronously into read models via [CQRS and read models](/architecture/13-cqrs-and-read-models).

<details>
<summary>Quick thought experiment: If a single enterprise account accumulates 18,000 seat-change events over three years, does every checkout API call have to replay all 18,000 events before validating a new upgrade?</summary>

No. Replaying 18,000 JSON events over the network on every write would burn 80–150 ms of serialization latency and saturate database disk IOPS. Production event stores write a periodic **rolling snapshot** (for example, every 100 events) into a separate snapshot table keyed by stream ID and revision. Loading revision 18,042 fetches snapshot revision 18,000 in one primary-key lookup plus at most 42 newer events from the event stream—bounding read cost to a tiny, predictable constant.

</details>

::request-flow{notes="Submit an intended change to one subscription.|Compare the expected stream revision to prevent lost edits.|Append the accepted fact without rewriting history.|Replay only events newer than the snapshot revision." actions="Submit,Append,Reduce,Replay" fork="3" branch="Audit view" reason="Replay into a second projection" steps="Command/Version check/Event stream/Snapshot"}
::

::scale-bars{title="Event stream folded per checkout (stream = 18042 events)" bars="Tail events after snapshot,0.2,42 of 18042 events,plus one snapshot row|Full replay without snapshot,100,18042 events,80-150 ms of serialization"}
::

## Production Topology & Component Wiring

A production event-sourced write and projection pipeline separates strict per-aggregate serialization on the write path from fan-out read projections:

1. **Client → L7 Envoy Proxy → Stateless Command API Pool**
   - The caller submits an explicit business intent (a Command such as `AddSeats`) carrying an `Idempotency-Key` header and the expected aggregate revision (`expected_version = 41`).
   - Envoy terminates TLS 1.3, enforces per-tenant rate limits, and applies a strict 3-second request timeout so stalled clients do not hold upstream resources.
2. **Stateless Command API → PgBouncer (Transaction Mode) → Primary PostgreSQL Event Store**
   - Each command worker opens a short transaction through PgBouncer (`pool_mode = transaction`).
   - It loads the latest snapshot for `stream_id` from `stream_snapshots`, fetches events from `stream_events` where `stream_id = X AND version > snapshot_version`, folds them in memory to reconstruct current state, validates business invariants (such as credit limits or seat caps), and appends the new event at `version = 42`.
3. **Unique Composite Constraint as Optimistic Concurrency Gate**
   - The `stream_events` table enforces a unique B-tree index on `(stream_id, version)` plus a unique index on `(stream_id, idempotency_key)`.
   - No distributed lock manager is required; PostgreSQL's index constraint atomically guarantees that two concurrent writers racing on `version = 42` result in **exactly one commit** and one immediate unique-violation rejection (`SQLSTATE 23505`).
4. **Asynchronous Snapshotter & Tail Relay (CDC / WAL Stream) → Kafka**
   - Rather than slowing down the write transaction to build UI tables or snapshots synchronously, Debezium reads PostgreSQL's Write-Ahead Log (WAL) via a logical replication slot and publishes committed events to Kafka partitioned by `stream_id`.
   - A lightweight background snapshot worker listens to the same stream and upserts a fresh row into `stream_snapshots` whenever `version % 100 == 0`.
5. **Independent Projection Workers → Read Stores (PostgreSQL Read Replicas / Elasticsearch / Redis)**
   - Downstream consumers fold the ordered Kafka partition into purpose-built read views: an instant Redis summary cache for billing quota checks, a relational invoice table for SQL reporting, and an immutable ledger view for financial auditors.
   - If product requirements change six months later, you deploy a new projection consumer group, rewind its offset to zero, and materialize a brand-new historical table without touching the write store.

### When to Use Event Sourcing vs Simpler Alternatives

| Requirement Profile | Recommended Pattern | Why |
|---|---|---|
| Simple CRUD user profiles, settings, CMS pages | Mutable rows + `updated_at` | Zero replay or upcasting complexity; past transitions carry no domain value. |
| Compliance trail needed, but business logic only checks current row | Mutable rows + transactional append-only `audit_log` table | Captures history inside the same ACID transaction without event-fold hydration or schema upcasters. |
| Financial ledgers, billing lifecycles, inventory reservations, undo/time-travel | Full Event Sourcing + Snapshots + CQRS | Every balance or state must be provably derived from ordered, immutable domain transitions. |
| Cross-entity invariants spanning dynamic sets of entities | Dynamic Consistency Boundaries (DCB) Event Store | Tags events across multiple entities and checks revision watermarks per query boundary rather than rigid single aggregates. |

## Technology Choices & Critical Parameters

When you deploy event sourcing, choose storage engines that guarantee atomic per-stream compare-and-append and tune their durability and pooling limits explicitly:

| Engine / Component | Best Fit | Critical Tuning Parameters | Limit Behavior & Failure Boundary |
|---|---|---|---|
| **PostgreSQL Event Store** | 90% of SaaS workloads (`<15,000` event appends/sec per shard) | Unique index on `(stream_id, version)`, hash partitioning by `stream_id` or monthly range partitioning, `synchronous_commit = on`, PgBouncer `pool_mode = transaction` (`default_pool_size = 60`), `lock_timeout = 500ms` | Exceeding ~20,000 writes/sec on a single primary saturates WAL `fsync` IOPS and B-tree index page splits; shard by `stream_id` before hitting 65% disk write utilization. |
| **KurrentDB (EventStoreDB)** | High-throughput native DDD aggregates & built-in stream subscriptions | 3-node or 5-node Raft cluster across AZs, `PrepareCount` / `CommitCount` quorum majority, scavenging schedule for truncated streams, projection checkpoint interval (`500` events) | Single-leader Raft appends pay 1 cross-AZ network RTT (`1–2 ms`) per commit; running heavy server-side JavaScript projections on leader nodes starves write throughput. |
| **Apache Kafka (Downstream Fan-Out)** | High-volume projection delivery—**not** a primary aggregate store | `acks = all`, `min.insync.replicas = 2`, `enable.idempotence = true`, `max.in.flight.requests.per.connection = 5`, tiered S3 storage | Kafka cannot atomically reject a write based on `expected_version = 41` per key! Using Kafka alone without a database concurrency check allows lost updates under concurrent commands. |
| **Debezium WAL Connector** | Zero-dual-write CDC from Postgres to Kafka | `slot.drop.on.stop = false`, `max_slot_wal_keep_size = 40GB` in `postgresql.conf`, `heartbeat.interval.ms = 10000` | If Debezium stalls and `max_slot_wal_keep_size` is unbounded, PostgreSQL retains WAL segments until **100% disk exhaustion crashes the primary database**! |
| **Snapshot Worker & Redis Cache** | Bounding aggregate hydration time on hot streams | Snapshot threshold = every `100` events (or when payload fold exceeds `5 ms`), Redis `maxmemory-policy = allkeys-lru` for hydrated state cache | Never archive or delete underlying events before verifying the latest snapshot durability; losing events above the last snapshot permanently truncates state. |

## Capacity & Sizing Math

Let us size a PostgreSQL-backed event store and Kafka projection pipeline for **2 million active enterprise subscriptions**, walking through every byte, index multiplier, and burst margin:

| Metric / Resource | Calculation Formula | Concrete Production Number |
|---|---|---|
| **Monthly Event Volume** | `2,000,000 subscriptions × 15 events/month` | **30,000,000 events / month** (`360M / year`) |
| **Average vs Billing-Hour RPS** | `11.6/s` steady; `40%` concentrated in 1-hr midnight billing window (`12M / 3,600s`) | **3,333 appends/sec** billing avg → **10,000 appends/sec** (3× burst target) |
| **Raw Event Row Size** | `420 B` JSONB + `23 B` PG tuple header + `16 B` UUID + `12 B` seq/ver + `60 B` metadata | **531 bytes** raw heap tuple |
| **Indexed Disk Footprint / Event** | `531 B` heap + two B-tree indexes (`(stream_id, version)`, `(global_pos)`) + 20% page overhead | **~720 bytes** total disk per event |
| **1-Year & 3-Year Event Disk** | `360,000,000 events/yr × 720 bytes` | **259.2 GB / year** (**778 GB** over 3 years) |
| **Upserted Snapshot Table Size** | `2,000,000 streams × 1.5 KB` (latest snapshot + B-tree index, overwritten every 100 events) | **3.0 GB** static footprint |
| **Worst-Case Hydration Bound** | `1` snapshot lookup + at most `99` tail events (`99 × 420 B ≈ 41.6 KB`) | **< 2.5 ms** p99 aggregate load + in-memory fold |

### Step-by-Step Hardware & Connection Budget

1. **Memory & Buffer Cache Sizing**:
   - Even when total 3-year event history reaches `778 GB`, commands almost exclusively touch the **snapshot table (`3.0 GB`)** plus the **right-most B-tree index leaves and events written since the last snapshot (`< 6 GB` active working set)**.
   - Provisioning **64 GB RAM on Primary + two 64 GB Multi-AZ Standby nodes** (`shared_buffers = 16GB`, OS page cache `~40 GB`) keeps `100%` of snapshots and active stream tails hot in memory (`>99.9%` buffer cache hit ratio), relegating older historical blocks to cold NVMe pages touched only during full projection rebuilds or audit queries.
2. **NVMe IOPS & WAL Throughput**:
   - At `10,000` peak appends/sec, each transaction writes `~720 bytes` of WAL + dirties 1 heap page and 2 B-tree leaf pages (`~7.2 MB/s` sequential WAL stream, `~25,000` random/checkpointed IOPS).
   - Provision **30,000+ IOPS NVMe volumes** with `<1 ms` `fsync` latency and `wal_compression = zstd` so midnight billing bursts never block commit acknowledgments.
3. **PgBouncer Connection Multiplexing**:
   - Suppose `40` stateless command API pods each hold `15` pool connections (`600` app sockets).
   - Routing through **2 HA PgBouncer nodes** (`pool_mode = transaction`, `default_pool_size = 35`) funnels `10,000` short `2.5-ms` append transactions/sec onto just **`70` active PostgreSQL server connections** (`70 / 0.0025s = 28,000 TPS` ceiling), avoiding Postgres process-switch contention completely.
4. **Kafka Projection Bandwidth & Rebuild Speed**:
   - `10,000 events/sec × 550 bytes` compressed envelope = **`5.5 MB/s` (`44 Mbps`)** across a **24-partition Kafka topic** (`~417 events/sec` per partition).
   - Rebuilding a brand-new SQL read projection across all **360 million annual events** (`259 GB`) across 24 parallel consumer threads folds `~120,000 events/sec` in memory and bulk-upserts in batches—completing a **full 1-year historical rebuild in `~50 minutes`** with zero impact on live command writes!

### Concrete Walkthrough: Hydration, Versioning & Upcasting in Action

Trace how one enterprise account (`stream_id = sub_99281`) evolves cleanly across two years of schema changes without downtime:

- **Day 1 (`version = 1` to `100`)**: The customer signs up and adjusts seats 99 times under **Schema v1** (`price_cents: 4900`, single-currency US deployment). At `version = 100`, the background snapshotter writes `snapshot_version = 100` (`snapshot_code_version = 1`) into `stream_snapshots`.
- **Month 8 (`version = 101` to `141`)**: Engineering launches European billing (**Schema v2**, introducing explicit `currency: "EUR" | "USD"` and `tax_region`). Rather than locking the `259 GB` `stream_events` table for an `ALTER TABLE` backfill, they register pure **Upcaster `v1 → v2`**, which injects `currency = "USD"` and `tax_region = "US-DEFAULT"` whenever a `schema_version = 1` event is read.
- **Today (`expected_version = 141 → 142`)**: The customer clicks "Upgrade to Enterprise Annual":
  1. Command Pod 7 queries `stream_snapshots` for `sub_99281`. It sees `snapshot_code_version = 1 < current_code_version = 2` (or loads a refreshed `v2` snapshot at `version = 100`) plus the `41` tail events (`101..141`).
  2. Any `v1` events pass seamlessly through the in-memory upcaster (`0.04 ms`), folding exact current proration credit.
  3. Pod 7 inserts `PlanUpgraded` at `(stream_id = sub_99281, version = 142, schema_version = 2)`.
  4. Debezium tails the committed WAL entry into Kafka within `18 ms`, updating both the live customer billing dashboard and the immutable SOX auditor ledger projection independently.

## Failure Modes: What Happens When You Skip This

1. **Global Sequence Gap Starves Polling Projectors (Out-of-Order Commit Visibility)**
   - **Trigger**: Transaction A acquires `BIGSERIAL` sequence `1001` and pauses 80 ms in garbage collection; Transaction B acquires `1002` and commits in 2 ms. A naive polling projector queries `WHERE global_pos > 1000`, reads `1002`, advances its high-water checkpoint to `1002`, and never looks below `1002` again.
   - **Exact Cascade**: When Transaction A finally commits `1001` 78 ms later, the projector skips event `1001` forever! Downstream invoice read models silently drift by thousands of dollars from the event log without throwing a single exception.
   - **Architectural Fix**: Stream changes directly from PostgreSQL WAL commit order using Debezium logical replication (which emits strictly in commit order, never sequence-allocation order), or gate polling queries with `pg_snapshot_xmin(pg_current_snapshot())` so readers never advance past uncommitted in-flight transaction IDs.

2. **Side-Effect Explosion During Projection Replay**
   - **Trigger**: An engineer calls a SendGrid welcome-email API or Stripe charge webhook directly inside the event projection reducer. Six months later, an operator resets the consumer offset to `0` to rebuild a corrupted billing dashboard table.
   - **Exact Cascade**: All 360 million historical events replay at 50,000 events/sec, firing **2 million duplicate welcome emails and millions of duplicate credit card charges** within minutes.
   - **Architectural Fix**: Projection handlers must be **100% pure, deterministic state transformations** with zero external network side effects. External delivery belongs exclusively in live process managers / outbox relays ([Outbox and consumer inbox](/architecture/40-outbox-and-consumer-inbox)) guarded by an idempotent deduplication inbox keyed by `event_id`.

3. **Schema Mutation Breaks Historical Replay (Missing Upcasters)**
   - **Trigger**: Version 1 of `PlanUpgraded` stored `price_cents` as an integer. Version 2 renames the field to `unit_amount` and adds a mandatory `currency` string. New domain code rejects events missing `currency`.
   - **Exact Cascade**: Any subscription created two years ago crashes with a deserialization fatal error the moment its tail replay—or a full projection rebuild—encounters a Version 1 event.
   - **Architectural Fix**: Never mutate or delete historical event schemas. Store an explicit `schema_version` integer on every event row and pass raw payloads through pure **upcaster chains** (`v1 → v2 → v3`) on read, supplying deterministic historical defaults (`"USD"` prior to multi-currency launch).

4. **Hot Aggregate Optimistic Retry Storm**
   - **Trigger**: A viral flash-sale coupon pool or mega-enterprise account receives 400 concurrent `ConsumeSeat` commands/sec targeting the exact same `stream_id`.
   - **Exact Cascade**: Only 1 writer wins `version = N+1`; the other 399 fail the `(stream_id, version)` unique constraint, reload the snapshot + tail events, and immediately retry without jitter—burning 100% of PgBouncer slots and PostgreSQL CPU on doomed rollbacks.
   - **Architectural Fix**: Route high-contention streams through a single-writer partitioned actor/queue (sharded by `stream_id`) to serialize appends in memory, or split hot inventory counters into sharded reservation buckets ([Optimistic vs pessimistic locking](/architecture/25-optimistic-vs-pessimistic-locking)).

5. **Abandoned Logical Replication Slot Fills Primary Disk to 100%**
   - **Trigger**: A Debezium CDC projector crashes over a holiday weekend while `max_slot_wal_keep_size` is left at PostgreSQL's default `-1` (infinite WAL retention).
   - **Exact Cascade**: PostgreSQL refuses to recycle any Write-Ahead Log segments past the stalled Debezium slot LSN. Across 48 hours of midnight billing runs, retained `pg_wal` files consume all remaining 400 GB of primary NVMe storage, forcing PostgreSQL into an emergency **PANIC shutdown** where even simple read queries fail!
   - **Architectural Fix**: Always set `max_slot_wal_keep_size` (e.g., `40GB`–`80GB`) in `postgresql.conf`, alert on `pg_replication_slots.active == false` or WAL lag `> 5 GB` within 5 minutes, and keep an automated fallback bootstrap script that re-seeds stalled projectors from SQL partitions + live tail offset.

## 💡 Tips & Tricks

- **Operations**: Upsert only the latest 1–2 snapshot revisions per `stream_id` rather than retaining every historical snapshot forever; the immutable event log already preserves time-travel history, and overwriting old snapshots caps your snapshot table at a flat 3 GB.
- **Safety**: Stamp every event envelope with `event_id` (UUIDv7), `causation_id` (the command or upstream event that caused it), and `correlation_id` (the root user request trace) so operators can reconstruct multi-service causal chains in seconds during postmortems.
- **Performance**: Cache hydrated aggregate state at `(stream_id, current_version)` in Redis with a 10-minute sliding TTL; on the next command, query `WHERE stream_id = $1 AND version > $cached_version`—in steady state, Postgres returns 0 rows via an instant index probe.
- **Debug**: Run a nightly reconciliation worker that folds a 1% random sample of streams from `version = 1` (bypassing snapshots) and compares the computed checksum against both the latest snapshot and the CQRS read projection to catch subtle reducer bugs immediately.
- **Sizing**: Archive cold stream partitions older than 12–24 months to Parquet/Iceberg on S3 *only after* confirming at least two verified snapshot generations and read-projection checkpoints exist past the archive watermark, keeping hot NVMe disk lean without breaking audit queries.
- **Clarity**: Name events strictly as past-tense domain facts (`InvoiceVoided`, `SeatQuotaIncreased`), never generic CRUD diffs (`SubscriptionUpdated`), because CRUD diffs erase business intent.

### Blue-Green Projection Rebuilds Without Read Downtime

When business logic changes how revenue recognition or usage quotas are calculated across historical facts, never mutate your live read table in place while customers are querying it:

1. **Provision Shadow Table (`billing_summary_v2`)**: Deploy a new projection consumer group (`projector-billing-v2`) reading the Kafka event log (or sequential Postgres partition scans) from `offset = 0` into `billing_summary_v2`.
2. **Catch Up at Bulk Speed**: Because `billing_summary_v2` takes zero live user read locks, disable non-primary secondary indexes during the initial bulk catch-up, build indexes concurrently once lag drops below `10,000` events, and let the consumer converge to `<50 ms` live tail lag.
3. **Shadow Diff Verification**: For 24 hours, have your query API read `v1` for responses while asynchronously comparing `v1` vs `v2` payloads on 5% of live traffic, logging any unexpected discrepancy.
4. **Atomic Cutover**: Flip a feature flag pointing read queries from `billing_summary_v1` to `billing_summary_v2` in `<1 ms`—with instant one-click rollback to `v1` if any anomaly surfaces—then drop `v1` three days later.

## ⚠️ Edge Cases & Gotchas

- **GDPR & Crypto-Shredding Trap**: Because immutable event logs and cold WAL archives cannot be safely rewritten row-by-row when a user submits a "Right to Erasure" deletion request, never store raw PII (names, emails, tax IDs) in plaintext inside immutable events. Encrypt PII fields per user with a unique per-subject envelope key stored in a mutable `subject_keys` table; deleting the user's 32-byte encryption key ("crypto-shredding") renders historical PII permanently unreadable without breaking stream offsets or audit checksums.
- **Snapshot Schema Drift**: If a new release adds a `discount_tier` field to your in-memory aggregate struct, loading an older snapshot written by last week's code will leave `discount_tier` blank (`null`/zero) even though events *before* that snapshot contained the raw discount event! Always track an independent `snapshot_code_version` column; when code version advances, ignore older snapshots automatically and fold from `version = 1` once to write a freshly upgraded snapshot.
- **Read-Your-Own-Writes Projection Lag**: After appending `version = 42`, the asynchronous Kafka projection into Elasticsearch or a SQL read model takes `30–250 ms`. If the browser immediately redirects and queries the read model, the user sees stale `version = 41` state! Return the newly folded `version = 42` view directly in the command response, or pass `min_version = 42` from the client so the query endpoint falls back to folding the primary stream whenever the read projection lags behind `42`.
- **Wall-Clock Skew During Replay**: Never sort or replay events by `created_at` timestamps; NTP clock adjustments across stateless pods routinely jump backward by `5–50 ms`. Always order strictly by `(stream_id, version)` within an aggregate and WAL commit position across a partition.
- **Cross-Aggregate Uniqueness Illusion**: Event sourcing guarantees atomic consistency **only within a single event stream**. Enforcing cross-stream invariants (like globally unique usernames or double-entry transfers across two wallets) requires a dedicated reservation table in the same SQL transaction or an explicit saga ([Distributed transactions and sagas](/architecture/38-distributed-transactions-and-sagas)).

## 🧠 Spot the Architecture Flaw

A fintech team builds an event-sourced digital wallet service handling **1,500 transfers/sec**. To keep the architecture "100% streaming-native," they remove PostgreSQL from the write path altogether:

- Twelve stateless API pods behind a round-robin load balancer handle `POST /wallets/{id}/withdraw`.
- On each request, the pod consumes/caches the user's wallet events from a **Kafka topic** (partitioned by `wallet_id`, `retention.ms = -1`), checks `computed_balance >= withdrawal_amount` in pod memory, and produces a `FundsDebited` event to Kafka with `acks = all` and `min.insync.replicas = 2`.

When a malicious user fires two concurrent "Withdraw $500" requests `4 milliseconds` apart against a `$500` wallet balance, what exact failure occurs, and why do Kafka's `acks = all` and idempotent producer flags fail to prevent it?

<details>
<summary>Check your reasoning</summary>

**The Flaw: Double-Spend via Missing Conditional Compare-and-Append (TOCTOU Race)**.

1. **The Exact Cascade**:
   - Request 1 lands on API Pod A while Request 2 lands on API Pod B `4 ms` later via round-robin routing.
   - Both Pod A and Pod B observe the Kafka partition up to offset `88`, fold the exact same `$500` balance, pass `balance >= $500` in memory, and call `producer.send()`.
2. **Why Kafka Alone Cannot Stop It**:
   - `acks = all` guarantees durability against broker crashes, and `enable.idempotence = true` prevents network-retry duplicates from the *same* producer session—neither provides **conditional optimistic concurrency (`append ONLY IF latest stream version for wallet_id == 14`)**!
   - Kafka happily appends Pod A's `FundsDebited($500)` at offset `89` and Pod B's `FundsDebited($500)` at offset `90`, driving the real wallet balance to **-$500**.
3. **The Architectural Fix**:
   - Back the write path with a transactional event store enforcing a unique constraint on `(wallet_id, version)` (such as PostgreSQL + Debezium CDC outbox or KurrentDB), **or** route all commands for a given `wallet_id` partition through a **strict single-writer stateful partition owner** (such as Restate virtual objects or a fenced single-thread partition processor) so balance check and append execute sequentially without races.

</details>
