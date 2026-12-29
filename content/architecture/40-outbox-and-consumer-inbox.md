---
title: "Outbox and consumer inbox"
description: "Close the gap between a commit and a publish."
section: "Distributed systems"
tags: ["distributed systems", "transaction", "outbox row", "relay", "consumer inbox"]
---

# Outbox and consumer inbox

💡 **In plain English**: The dual-write problem: “commit to the database, then push to Kafka” — a crash in between loses the event forever. Flip the order — “push to Kafka, then commit” — and now a rollback publishes a phantom event. The Outbox fixes the producer side; the Consumer Inbox fixes the subscriber side. Together they turn exactly-once into an achievable pattern without XA.

Every event-driven architecture eventually collides head-on with **the Dual-Write Trap**: your Billing Service must save a `$12,000` enterprise invoice in PostgreSQL *and* publish an `InvoiceCreated` event to Kafka so Tax Reporting, General Ledger, and Email Service act on it.

Examine the two naive ways engineers write that handler without a distributed transaction:
- **Commit PostgreSQL First, Then Publish to Kafka**: PostgreSQL commits `invoice_441`. Three milliseconds later—before the Kafka producer finishes its network round-trip—Kubernetes evicts the pod during a node scale-down, or a Kafka broker election times out.
  - **Result**: the `$12,000` invoice exists in Billing DB, **but the Kafka event vanished forever**. Downstream accounting ledgers are silently off by `$12,000`.
- **Publish to Kafka First, Then Commit PostgreSQL**: Kafka durably appends `InvoiceCreated`. Three milliseconds later, PostgreSQL hits a deadlocked row, unique constraint violation, or PgBouncer socket reset and rolls back the SQL transaction!
  - **Result**: **a phantom `$12,000` event** has already shipped to Tax Reporting and Customer Email for an invoice that **never existed in the database**!

You do not need slow cross-system XA Two-Phase Commit between PostgreSQL and Kafka to solve this.

A Principal Architect closes the dual-write gap completely by pairing a **Transactional Outbox** on the producer side (fusing *"business row write + event intent"* into **one single local ACID transaction**) with a **Consumer Inbox** on every subscriber side (fusing *"event deduplication + consumer state change"* into **one single local ACID transaction**).

::request-flow{notes="Write the invoice and event in a single transaction.|Keep the event available until delivery is recorded.|Retry uncertain publishes with the same event ID.|Deduplicate and apply the change in one local transaction." actions="Commit,Relay,Deliver,Deliver" fork="3" branch="Second inbox" reason="Independent consumer" steps="Transaction/Outbox row/Relay/Consumer inbox"}
::

::scale-bars{title="Retention the inbox must outlast" bars="Inbox table window. 143. 10 days retained|Kafka topic retention. 100. 7 days replayable|Safety margin for re-deliveries. 43. 3 extra days of headroom"}
::

**Quick thought experiment** · Suppose your Outbox Relay polls 100 unpublished rows from PostgreSQL, first runs `UPDATE outbox_events SET published_at = now() WHERE id = ANY($1); COMMIT;` so no other worker grabs them, and *then* loops through those 100 rows calling `kafkaProducer.send()`. If the Relay container crashes on row #12, what happens to rows #13 through #100?

<details>
<summary>Check your reasoning</summary>

**Rows #13 through #100 are permanently lost!** Because `published_at` was already committed in PostgreSQL *before* Kafka confirmed receipt, no future Relay poll will ever pick them up again—you accidentally recreated the exact Dual-Write data-loss bug inside your Relay!

The Relay must **publish to Kafka and await `acks=all` durability confirmation *first***, and *only afterward* commit `published_at = now()` in PostgreSQL. If the Relay crashes in between, those events simply publish a second time (**at-least-once delivery**)—which is 100% harmless because every downstream consumer deduplicates against its **Consumer Inbox**!

</details>

## Production Topology & Component Wiring

Together, the Outbox + Relay + Durable Broker + Consumer Inbox create an **effectively-once state pipeline** across completely decoupled microservices:

1. **Producer Local ACID Commit (`Domain Table + Outbox Table`)**:
   - Inside **one single PostgreSQL transaction** (`BEGIN ... COMMIT`), Billing Service inserts `invoices` (`inv_441`) *and* inserts an immutable event record into `outbox_events`:
     `(event_id UUIDv7, aggregate_type 'invoice', aggregate_id 'inv_441', entity_version 1, event_type 'InvoiceCreated.v1', payload JSONB, created_at, published_at NULL)`.
   - Either **both** rows flush together in the exact same PostgreSQL WAL commit record, or **neither** exists. Phantom events and lost intents become mathematically impossible.
2. **Outbox Relay (WAL Log-Tailing CDC vs Partitioned `SKIP LOCKED` Poller)**:
   - **Architecture A — Transaction Log Tailing (Debezium + Kafka Connect)**:
     - Debezium attaches to a PostgreSQL logical replication slot (`wal_level = logical`, `pgoutput` plugin) and streams committed WAL inserts from `outbox_events` (or transactional `pg_logical_emit_message` WAL records!) straight into Kafka in **15–50 milliseconds**.
     - Zero `SELECT` polling queries touch your Primary tables, zero `UPDATE published_at` dead tuples are generated, and WAL commit order per `aggregate_id` (`inv_441`) is strictly preserved!
   - **Architecture B — Sharded SQL Polling Relay (`FOR UPDATE SKIP LOCKED`)**:
     - Lightweight Relay workers wake via Postgres `LISTEN / NOTIFY` (with a `50ms` fallback ticker) and query a **partial index** (`WHERE published_at IS NULL`).
     - To prevent two Relay workers from publishing `inv_441` version `1` and version `2` out of order, workers partition ownership deterministically (`WHERE published_at IS NULL AND shard_bucket = $worker_bucket ORDER BY seq_id ASC LIMIT 250`), send the batch to Kafka (`acks = all`, `enable.idempotence = true`, partition key = `aggregate_id`), await broker confirmation, and commit `UPDATE outbox_events SET published_at = now() WHERE seq_id = ANY($1)`.
3. **Partitioned Event Backbone (Apache Kafka / Redpanda / SNS+SQS)**:
   - Kafka replicates each partition across 3 brokers across 3 AZs (`replication.factor = 3`, `min.insync.replicas = 2`), retaining events for `7 days` so independent downstream services consume and replay at their own pace.
4. **Consumer Inbox Deduplication (`Inbox Table + Consumer Domain Table`)**:
   - Why can't you just rely on "Kafka Exactly-Once Semantics (EOS)"? Because Kafka's transactional coordinator only spans *Kafka-to-Kafka* streams—it **cannot** atomically commit a row to Accounting's PostgreSQL database and commit a Kafka consumer offset in one transaction! If Accounting Consumer commits to PostgreSQL and crashes 3 milliseconds *before* committing its Kafka offset, the rebalanced consumer *will* receive `event_id = ev_01J9Z...` again!
   - Therefore, Accounting Consumer disables Kafka auto-commit (`enable.auto.commit = false`) and opens **one local PostgreSQL transaction**:
     1. `INSERT INTO consumer_inbox (consumer_group, event_id, processed_at) VALUES ('general-ledger', 'ev_01J9Z...', now()) ON CONFLICT (consumer_group, event_id) DO NOTHING`.
     2. If `rows_affected == 0`: Duplicate redelivery detected! Commit/close transaction and manually commit the Kafka offset (`consumer.commitSync()` / batched async+sync).
     3. If `rows_affected == 1`: Insert the `$12,000` double-entry ledger rows **in the exact same SQL transaction**, `COMMIT` to PostgreSQL, and *only then* commit the Kafka consumer offset!

### Comparing the Two Outbox Relay Architectures

| Dimension | SQL Polling Relay (`SKIP LOCKED`) | WAL Log-Tailing CDC (`Debezium` + Logical Slot) |
|---|---|---|
| **End-to-End Relay Latency** | `25–150 ms` ( instant `10–25 ms` if woken by `NOTIFY`) | `15–50 ms` continuous streaming |
| **Throughput Ceiling** | `~2,000–5,000 events/s` before table/index `UPDATE` churn hurts | `20,000–80,000+ events/s` reading sequential WAL |
| **Operational Footprint** | **Tiny** — runs inside existing worker binary; zero extra clusters | **Medium-High** — requires HA Kafka Connect cluster + strict replication slot monitoring |
| **PostgreSQL Bloat Profile** | `INSERT` + `UPDATE published_at` creates dead tuples unless partitioned/dropped cleanly | **Zero table bloat** if using `pg_logical_emit_message(true, ...)` or `DROP TABLE` on daily append-only partitions! |
| **Biggest Operational Hazard** | Missing partial index (`seq scan`) or multi-worker out-of-order entity race | Abandoned replication slot filling `pg_wal` to 100% disk full if `max_slot_wal_keep_size` is unset! |

## Technology Choices & Critical Parameters

Every link in the Outbox → Broker → Inbox chain has specific operational knobs that prevent silent event loss or disk exhaustion:

| Component | Technology | Critical Operational Parameters | What Happens at the Limit / Misconfiguration |
|---|---|---|---|
| **Producer DB & WAL** | PostgreSQL 16 | Partial index `ON outbox_events (shard_bucket, seq_id) WHERE published_at IS NULL` (if polling); `wal_level = logical`, `max_slot_wal_keep_size = 60GB` (if CDC) | Leaving `max_slot_wal_keep_size = -1` (default) lets a crashed CDC connector freeze WAL recycling until Primary Postgres hits **100% disk full (`PANIC`)**! |
| **CDC Connector** | Debezium 2.x | `heartbeat.interval.ms = 10000`, `heartbeat.action.query = "INSERT INTO debezium_heartbeat..."` | Without `heartbeat.action.query`, if `outbox_events` is quiet while *other* tables write 50 GB of WAL, the logical slot LSN fails to advance and triggers WAL retention alarms! |
| **Kafka Producer (Relay)** | Kafka Client 3.7+ | `acks = all`, `enable.idempotence = true`, `max.in.flight.requests.per.connection = 5`, `linger.ms = 5`, `compression.type = lz4`, `max.request.size = 1048576` | `acks = 1` loses acknowledged Relay events if the Kafka partition leader dies milliseconds before followers replicate! |
| **Consumer & Inbox DB** | Kafka Consumer + PostgreSQL | `enable.auto.commit = false`, `max.poll.records = 200`, `max.poll.interval.ms = 300000`; daily range-partitioned `consumer_inbox` retained **> Kafka topic retention** (`10d` vs `7d`) | With `enable.auto.commit = true`, the background client commits offsets every 5s *before* SQL commits—dropping events permanently on pod crash or SQL rollback! |

## Capacity & Sizing Math

Let us size an Outbox + Relay + 3 Consumer Inboxes pipeline for an enterprise commerce platform generating **500 domain events/second** average (**1,800 events/second peak**), and model exact behavior during a **20-minute complete Kafka cluster outage**:

| Pipeline Stage & Metric | Formula / Outage Scenario Inputs | Exact Capacity & Recovery Numbers |
|---|---|---|
| **Peak Producer Outbox WAL Overhead** | `1,800 events/s × 1.56 KB` (piggybacked on domain `COMMIT`) | **`2.81 MB/s` extra WAL**, **`0` extra `fsync` round-trips** |
| **20-Min Kafka Outage User Failure Rate** | Synchronous API writes only to Primary PostgreSQL | **`0%` checkout errors** (`100%` uptime through full broker blackout!) |
| **20-Min Outage Accumulated Backlog** | `750 events/s × 1,200 s` (`1.56 KB/row`) | **`900,000` rows = `1.40 GB` disk** (`< 0.3%` of 500 GB NVMe) |
| **Post-Outage Relay Net Drain Time** | `4,500/s` Relay publish − `750/s` live arrivals = `3,750/s` net | **`240 seconds` (`4.0 minutes`)** to return to zero lag |
| **Consumer Inbox Daily Growth** | `43.2M events/day × 110 B` (`PK + tuple`) per service DB | **`4.75 GB/day`** (`47.5 GB` across 10 daily partitions > 7-day Kafka TTL) |
| **Active Hot Inbox Index in RAM** | Today's partition PK index (`43.2M × ~32B index entry`) | **`~1.4 GB` hot B-tree**; old days dropped via instant `DROP TABLE` |

1. **Producer Write & WAL Cost During Peak Traffic**:
   - Average outbox row: `1.4 KB` JSON/Protobuf payload + `160 B` column/tuple/index metadata = **`1.56 KB/row`**.
   - At peak **1,800 events/second**, inserting the `outbox_events` row inside the existing `orders` / `invoices` transaction adds $1,800 \times 1.56\text{ KB} = \mathbf{2.81\text{ MB/s}}$ to the PostgreSQL WAL stream—with **zero extra network round-trips and zero extra `fsync` waits** because it flushes in the exact same `COMMIT` as the business row!
2. **20-Minute Complete Kafka Outage Survival & Catch-Up Math**:
   - At 14:00, a misconfigured certificate rotation takes the entire Kafka cluster offline for **20 minutes (1,200 seconds)** while live customer checkouts run at **750 events/second**.
   - **Customer Impact = ZERO!** Checkout APIs continue committing `orders + outbox_events` to PostgreSQL at 8 ms latency without a single failed checkout!
   - Accumulated unpublished backlog in PostgreSQL:
     $$\text{Backlog Rows} = 750\text{ events/s} \times 1,200\text{ s} = \mathbf{900,000\text{ unpublished rows}}$$
   - Total disk footprint of that 20-minute outage backlog: $900,000 \times 1.56\text{ KB} \approx \mathbf{1.40\text{ GB}}$ (< 0.3% of a 500 GB NVMe volume!).
   - At 14:20, Kafka comes back online. Eight sharded Relay workers batch-publish 250 records per Kafka request (`linger.ms = 5`, `lz4`) at a combined **4,500 events/second** while live checkouts continue arriving at **750 events/second**:
     $$\text{Net Catch-Up Rate} = 4,500\text{ published/s} - 750\text{ arriving/s} = \mathbf{3,750\text{ backlog rows/second}}$$
     $$\text{Time to Zero Backlog} = \frac{900,000\text{ rows}}{3,750\text{ rows/s}} = \mathbf{240\text{ seconds (exactly 4.0 minutes!)}}$$
3. **Consumer Inbox Storage & Daily Partition Drop Math**:
   - Each of the 3 independent downstream services (`GeneralLedger`, `TaxReporting`, `Loyalty`) writes `(24B consumer_group + 16B event_id + 8B timestamp + ~62B Postgres tuple & PK B-tree entry)` $\approx \mathbf{110\text{ bytes/row}}$ into its local `consumer_inbox`.
   - Daily volume at 500 events/s average ($43.2\text{ million events/day}$):
     $$43.2\times 10^6 \times 110\text{ B} \approx \mathbf{4.75\text{ GB/day per consumer DB}}$$
   - With a **7-day Kafka topic retention**, retaining **10 daily partitions** (`consumer_inbox_20261218` ... `consumer_inbox_20261227`) uses **47.5 GB** of cheap SSD storage, while only *today's* active PK index (~1.4 GB) needs to sit hot in shared buffers—and dropping Day -11 via `DROP TABLE` takes 10 milliseconds with zero `VACUUM` load!

## Failure Modes: What Happens When You Skip This

### Outbox & Inbox Failure Matrix

| Failure Mode | Trigger | Blast Radius | Architectural Fix |
|---|---|---|---|
| **Orphaned CDC Slot `PANIC`** | Dead Debezium connector + `max_slot_wal_keep_size = -1` | `pg_wal` hits 100% disk full → Primary DB hard crash | Cap `max_slot_wal_keep_size = 60GB` + slot lag P1 alert |
| **Multi-Worker Entity Reversal** | Unsharded `SKIP LOCKED` workers racing on `ord_55` | `OrderPaid` published 50ms before `OrderCreated` | Shard polling by `aggregate_id` bucket or use WAL CDC |
| **High-Water Cursor Event Skip** | Polling `WHERE seq_id > $cursor` or `created_at > $ts` | Slow-committing transactions permanently skipped | Poll `WHERE published_at IS NULL` partial index or WAL |
| **Double External Email/Charge** | Sending SendGrid HTTP call before `consumer_inbox` commits | DB rollback + Kafka redelivery sends duplicate email | Two-step claim + propagate `Idempotency-Key: {event_id}` |

### Detailed Cascade Walkthroughs

- **Primary Database Disk-Full Crash (`PANIC`) From Orphaned CDC Replication Slot**:
  - *Trigger*: Team enables Debezium logical replication on Primary PostgreSQL with default `max_slot_wal_keep_size = -1` (unbounded) and forgets to monitor `pg_replication_slots`. A weekend Kafka Connect OOM crash leaves the Debezium slot inactive (`active = false`).
  - *Exact Cascade*: PostgreSQL refuses to delete *any* WAL segment across the entire database cluster until that logical slot advances. Within 8 hours, `pg_wal/` swells to 450 GB, consumes 100% of disk space, and triggers an immediate kernel/Postgres `PANIC: No space left on device`—taking down the entire company's primary transactional database!
  - *Architectural Fix*: Set `max_slot_wal_keep_size = 60GB` (capping maximum WAL retention so Postgres invalidates a dead slot rather than committing suicide!), run `heartbeat.action.query`, and trigger a P1 pager alert whenever `pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn) > 15GB` or `active = false` for `> 5 minutes` (falling back to a snapshot/backfill script if a slot ever gets invalidated).
- **Entity State Reversal From Unsharded Multi-Worker `SKIP LOCKED` Polling**:
  - *Trigger*: Order `ord_55` commits `OrderCreated` (Outbox `seq_id = 9001`) and 8 milliseconds later commits `OrderPaid` (Outbox `seq_id = 9008`). Relay Worker 1 locks batch `9001..9005` via `FOR UPDATE SKIP LOCKED` and hits a 70 ms TCP retransmit talking to Kafka; Relay Worker 2 locks batch `9006..9010` via `SKIP LOCKED` and publishes `OrderPaid` to Kafka **50 ms before** Worker 1 publishes `OrderCreated`!
  - *Exact Cascade*: Downstream projections apply `OrderPaid` first (or crash on missing order) and then overwrite status backward to `UNPAID` when `OrderCreated` arrives 50 ms later!
  - *Architectural Fix*: Never let unsharded `SKIP LOCKED` workers race across the same `aggregate_id`! Either use WAL CDC (strictly commit-ordered), shard SQL polling deterministically by `shard_bucket = mod(abs(hashtext(aggregate_id)), 16)` where at most one active leader worker drains each bucket sequentially, *and* carry `entity_version` (`1, 2...`) on events so consumers guard updates with `WHERE entity_version < $incoming_version`.
- **Silent Event Skipping From Timestamp or `BIGSERIAL` High-Water Cursor Polling**:
  - *Trigger*: Instead of `WHERE published_at IS NULL`, a developer tracks `last_polled_id` in Redis and runs `SELECT * FROM outbox_events WHERE seq_id > $last_polled_id ORDER BY seq_id LIMIT 100`.
  - *Exact Cascade*: In PostgreSQL, `nextval('seq')` assigns `seq_id = 500` to Transaction A (which takes 40 ms to validate rows before committing) and `seq_id = 501` to Transaction B (which commits immediately in 2 ms!). At `t = 10ms`, the Relay polls `WHERE seq_id > 499`, sees `501` (`500` is still uncommitted and invisible under MVCC!), sets `$last_polled_id = 501`, and moves on! When Transaction A commits `500` at `t = 40ms`, **`500 <= 501`—event #500 is skipped and lost forever!** (The exact same bug happens with `WHERE created_at > $cursor` because `now()` stamps transaction *start* time, not commit time!)
  - *Architectural Fix*: Always track completion **per row** (`WHERE published_at IS NULL` backed by a partial index) or read Postgres's commit-ordered WAL stream via logical decoding!
- **Consumer Inbox External API Leak (Double Email / Double Webhook)**:
  - *Trigger*: `EmailConsumer` checks `consumer_inbox`, calls SendGrid's external HTTP API to send an invoice email, and *then* runs `INSERT INTO consumer_inbox`—which fails due to a database failover!
  - *Exact Cascade*: Kafka redelivers the unacknowledged event to a new pod, `consumer_inbox` has no record of it, and SendGrid sends a duplicate invoice email!
  - *Architectural Fix*: Remember that `consumer_inbox` only shares ACID atomicity with **tables inside that same database**! For external HTTP side effects, persist a durable two-step intent (`CLAIMING` → external call carrying `Idempotency-Key: {event_id}` → `COMPLETED`) so external calls are idempotent across local DB rollbacks.

## 💡 Tips & Tricks

- **Performance**: On PostgreSQL 14+ with Debezium 2.x+, use **`SELECT pg_logical_emit_message(true, 'outbox', json_payload)`** inside your business transaction! Passing `transactional = true` writes the event straight into the PostgreSQL WAL bound to your transaction's commit/rollback—delivering 100% atomic Outbox guarantees through Debezium to Kafka with **zero heap table writes, zero index updates, and zero `AUTOVACUUM` table bloat**!
- **Observability**: Alert on **oldest unpublished outbox age** (`SELECT extract(epoch FROM now() - min(created_at)) FROM outbox_events WHERE published_at IS NULL`), not just total unpublished count! One poison-pill row stuck on Shard #3 at 2:00 AM only shows `count = 1`, whereas `oldest_age = 900 seconds` pages the team immediately before business hours hit.
- **Architecture**: Treat `outbox_events.payload` as a **versioned public contract** (`InvoiceCreated.v1`), never a raw dump of your internal SQL table columns! Raw table-level CDC couples every downstream team in the company to your private schema, turning a simple column rename into a multi-team breaking outage.
- **Batching**: On high-throughput consumers (`> 2,000 msg/s`), batch 100–200 polled Kafka records from a partition into **one bulk SQL transaction** (`INSERT INTO consumer_inbox ... ON CONFLICT DO NOTHING RETURNING event_id`, applying only the returned non-duplicate subset in bulk) before calling `commitSync()`—cutting network/fsync overhead 50× while preserving full inbox atomicity!
- **Tracing**: Persist the incoming HTTP/gRPC W3C `traceparent` header as a column on `outbox_events` and propagate it into Kafka record headers so OpenTelemetry traces link the user's synchronous `POST /invoices` span directly to the asynchronous Relay publish and downstream Consumer Inbox commit!

## ⚠️ Edge Cases & Gotchas

- **Oversized Payload Poisoning the Relay (`RecordTooLargeException`)**: PostgreSQL happily accepts a `3 MB` `JSONB` row into `outbox_events`, and then the Relay crashes or loops infinitely when Kafka rejects it (`message.max.bytes = 1MB` default)! Enforce a hard payload check (`octet_length(payload) < 262144`, `< 256 KB`) **synchronously inside the producer before committing the SQL transaction**, storing multi-megabyte blobs in S3 and passing only the S3 URI in the event!
- **Two Internal Handlers Sharing One Unscoped `consumer_inbox` Table**: Inside `OrderAnalyticsService`, two separate Kafka consumer groups (`daily-rollup-consumer` and `fraud-feature-consumer`) share the same PostgreSQL database and write to `consumer_inbox (PRIMARY KEY event_id)`. Whichever consumer group polls `ev_101` first inserts it, causing the *other* consumer group to hit `ON CONFLICT DO NOTHING` and silently skip its business logic! Always make the primary key **`(consumer_group, event_id)`**.
- **Inbox Retention Shorter Than Kafka Replay Horizon**: If Kafka retains `OrderEvents` for `14 days` (or archives indefinitely in tiered S3 storage) and your DBA drops `consumer_inbox` partitions after `3 days`, resetting a consumer group offset back 5 days to backfill a new column will **re-execute 2 full days of non-idempotent credits/mutations**! Match Inbox retention to your maximum offset-reset policy, and enforce idempotent upserts / `entity_version` guards on domain tables as a permanent second layer.
- **PgBouncer Transaction Pooling Breaking `LISTEN / NOTIFY`**: If your low-latency SQL Relay uses PostgreSQL `LISTEN outbox_channel` to wake immediately on commit, routing that `LISTEN` connection through PgBouncer in `pool_mode = transaction` fails silently or leaks notifications across clients! Pin the lightweight `LISTEN` watcher socket directly to Primary Postgres (1 connection per Relay pod) while keeping bulk reads/writes on PgBouncer.
- **Primary Failover Slot Loss on Older PostgreSQL (`< PG 17`)**: Logical replication slots did not automatically synchronize to physical standbys prior to PostgreSQL 17 (`sync_replication_slots = on`) or Patroni slot-failover management! If Primary fails over to a standby lacking the Debezium slot, CDC stalls or misses the failover gap unless `sync_replication_slots = on` (PG 17+) or a backfill reconciliation query sweeps `WHERE published_at IS NULL` after failover.

### Production Outbox & Inbox Pre-Launch Checklist

- **Replication Slot Disk Guard**: If using Debezium CDC, verify `max_slot_wal_keep_size` is explicitly bounded (`< 20%` of disk volume), `heartbeat.action.query` is active, and P1 alerts fire on inactive slots (`> 5m`).
- **Commit-Safe Offset Management**: Confirm every Kafka consumer sets `enable.auto.commit = false` and commits broker offsets *strictly after* the local `consumer_inbox + domain_write` SQL transaction commits.
- **Composite Inbox Key & Horizon**: Key `consumer_inbox` on `(consumer_group, event_id)` and retain daily partitions strictly longer than Kafka topic retention (`e.g., 10 days > 7 days`).
- **Payload Size Gate**: Validate serialized outbox payload size (`< 256 KB`) before committing the producer SQL transaction so an oversized event never wedges Relay publishing.

## 🧠 Spot the Architecture Flaw

An e-commerce company rolls out Outbox + Inbox between `OrderService` (**800 orders/second**) and `LoyaltyPointsService` (crediting `$1` = `10 points`):
- `OrderService` commits `orders` + `outbox_events (id UUIDv4, created_at TIMESTAMPTZ DEFAULT now(), payload JSONB)` in one PostgreSQL transaction.
- Outbox Relay: **6 stateless pods** wake every `100 ms`, read `$last_ts` from a shared Redis key, run `SELECT * FROM outbox_events WHERE created_at > $last_ts ORDER BY created_at ASC LIMIT 200`, publish to a 12-partition Kafka topic (`OrderEvents`, **7-day retention**), and write `SET last_ts = max(created_at)` back to Redis.
- `LoyaltyPointsService` runs Kafka Java consumers with default settings (`enable.auto.commit = true`, `auto.commit.interval.ms = 5000`), executes `INSERT INTO consumer_inbox (event_id) ... ON CONFLICT DO NOTHING` + `UPDATE wallets SET points = points + $1` in PostgreSQL, and runs a nightly cron `DELETE FROM consumer_inbox WHERE processed_at < now() - interval '24 hours'`.

Within three days, support tickets flood in: **2% of busy-hour orders never receive loyalty points**, **thousands of orders get published 6× to Kafka**, **pod restarts drop batches of points**, and when an engineer resets Kafka offsets back 48 hours to recover missing points, **every customer from two days ago gets double-credited**! Identify **all four concrete engineering flaws** and their exact fixes.

<details>
<summary>Check your reasoning</summary>

1. **2% Silent Event Loss From `created_at > $last_ts` Transaction Start Skew**:
   - In PostgreSQL, `now()` returns the **transaction start timestamp**, not commit timestamp! Transaction A starts at `12:00:00.100` (taking 120 ms to validate items, committing at `.220`), while fast Transaction B starts at `.130` and commits at `.140`.
   - At `.150`, the Relay polls, sees Transaction B (`.130`), and advances Redis `$last_ts = 12:00:00.130`. When Transaction A commits 70 ms later at `.220` stamped with `created_at = .100`, **`created_at > .130` is false—Order A is skipped permanently!**
2. **6× Duplicate Storm & Cursor Overwrite Race Across 6 Uncoordinated Relay Pods**:
   - All 6 Relay pods read the same `$last_ts` from Redis concurrently every 100 ms without locking or sharding, fetching and publishing the exact same 200 rows 6× while overwriting `last_ts` backward and forward out of order!
3. **Pod Restart Point Loss From `enable.auto.commit = true`**:
   - Kafka's background client thread commits polled offsets every 5 seconds *before* `LoyaltyPointsService` finishes committing all in-memory records to PostgreSQL. Whenever a Loyalty pod crashes or rebalances mid-batch, uncommitted points are skipped permanently!
4. **Double-Credit Disaster From `24h` Inbox Retention < `7-Day` Kafka Replay**:
   - Purging `consumer_inbox` after 24 hours while Kafka retains 7 days meant resetting offsets back 48 hours replayed Day -2 events whose `event_id`s had already been deleted from `consumer_inbox`—crediting `points = points + $1` a second time!
5. **The Complete Fix**:
   - Replace `created_at > $last_ts` with **Debezium WAL CDC** (with `max_slot_wal_keep_size` capped) *or* a `published_at IS NULL` partial index on `(shard_bucket, seq_id BIGSERIAL)` drained by bucket-assigned workers.
   - Set `enable.auto.commit = false` in `LoyaltyPointsService`, committing Kafka offsets *only after* the local `consumer_inbox + wallets` SQL transaction commits.
   - Partition `consumer_inbox` by day with **10-day retention** (`> 7-day` Kafka retention) keyed by `(consumer_group, event_id)`.

</details>
