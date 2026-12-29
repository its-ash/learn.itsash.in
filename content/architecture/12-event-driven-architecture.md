---
title: "Event-driven architecture"
description: "Decouple producers from independent consumers."
section: "Architecture patterns"
tags: ["architecture patterns", "order commit", "outbox", "broker", "subscribers"]
---

# Event-driven architecture

💡 **In plain English**: EDA means: “the user's transaction is finished and durable, so let's fan the fact out for everyone else to read at their own pace.” The one rule you cannot skip: bundle the *business write* and the *event row* into the same ACID commit, so a crash can never leave the database updated while the event vanished (or vice versa).

Imagine a checkout service that originally commits orders in `12 ms` at `99.99%` availability. Over two years, five sibling teams ask Checkout to trigger "just one quick HTTP call" whenever a buyer pays: Billing needs an emailed PDF invoice, Growth needs loyalty points credited, Analytics needs real-time revenue funnels, Risk needs post-checkout velocity scoring, and Warehouse needs an WMS pick-ticket created.

When Checkout calls all five services synchronously before returning HTTP `201`, every optional downstream hiccup becomes a lost sale: a slow SMTP relay blocks checkout threads, an Analytics deployment causes cart timeouts, and worse—if Checkout commits the order to PostgreSQL and crashes (`SIGKILL` / OOM / network blip) `1 ms` before publishing to Kafka, the buyer's credit card is charged for an order Warehouse never hears about! **Event-driven architecture (EDA)** eliminates temporal and availability coupling: the producer atomically commits its business state **and** an immutable domain event row inside **one local database transaction** (the **Transactional Outbox**), returns success immediately, and lets a durable broker fan that single committed fact out to independent, idempotent subscribers.

::request-flow{notes="Record the buyer’s order and the intent to publish together.|Retain the event until a relay confirms publication.|Distribute one event to independent subscriptions.|Deduplicate by event ID before applying each local effect." actions="Persist,Relay,Deliver,Fan out" fork="3" branch="Analytics" reason="Deliver to a second subscriber" steps="Order commit/Outbox/Broker/Subscribers"}
::

::mask-matrix{title="Delivery guarantees under crash" columns="Producer side, Consumer side, Verdict" rows="Commit then Send,bad;event lost forever,idle;no inbox kept,bad;silent split-brain loss|Send then Commit,bad;publishes phantom order,idle;no inbox kept,bad;ghost events for uncommitted data|Outbox plus auto-commit,good;events accumulate on disk,warn;drops up to 5 s pre-acked,bad;producer safe but consumer lossy|Outbox plus atomic inbox,good;at-least-once wire,good;event id inbox dedupe,good;effectively once"}
::

<details>
<summary>Check your reasoning: What happens if the Outbox Relay crashes 1 millisecond *after* Kafka acknowledges the message, before marking the outbox row as published in PostgreSQL?</summary>

When the Outbox Relay restarts (or another relay worker picks up the expired lock), it sees the outbox row still unmarked and **publishes the exact same event a second time**! Because a database and an external message broker are two separate storage engines, network systems operate under **at-least-once delivery**. You achieve **effectively-once business side effects** by making every subscriber idempotent—inserting the event's immutable `event_id` into a `processed_events` inbox table inside the **exact same local database transaction** as the subscriber's business update.

</details>

## Production Topology & Component Wiring

A Principal-grade event-driven pipeline eliminates every split-brain window from producer disk to subscriber side effect:

1. **Producer Atomic Commit (Transactional Outbox)**
   - **Buyer → Envoy → Checkout Service → PgBouncer → Primary PostgreSQL (`db-orders` + Sync Standby)**.
   - Inside **one single `BEGIN ... COMMIT` (`~6 ms`)**:
     - Inserts authoritative `orders` and `order_lines` rows.
     - Inserts an immutable row into `outbox_events` (`event_id` time-ordered `UUIDv7`, `aggregate_id: order_id`, `event_type: 'OrderPlaced.v1'`, `payload` self-contained JSONB/Protobuf snapshot, `traceparent`, `created_at`).
   - Immediately returns `HTTP 201 Created` to the buyer. **Crucial Resilience Guarantee**: Even if **100% of the Kafka cluster goes completely offline for 30 minutes**, Checkout continues accepting paid orders at `100%` speed while events accumulate safely on PostgreSQL NVMe disk!
2. **Outbox Relay → Durable Log Broker**
   - **Pattern A (Transactional Polling Relay)**: Stateless relay pods run `SELECT event_id, aggregate_id, payload FROM outbox_events WHERE published_at IS NULL ORDER BY event_id LIMIT 250 FOR UPDATE SKIP LOCKED` every `25–50 ms` (using a tiny partial index), batch-publish to Kafka with `acks=all`, and run `UPDATE outbox_events SET published_at = now() WHERE event_id = ANY($1)`.
   - **Pattern B (Logical WAL CDC via Debezium)**: Streams committed `INSERT` records on `outbox_events` straight from PostgreSQL's Write-Ahead Log (`wal_level = logical`) into Kafka in `< 25 ms` with zero polling queries against primary tables.
3. **Partitioned Durable Event Log (Apache Kafka / Redpanda across 3 AZs)**
   - Topic `orders.events.v1` (`32` partitions, `replication.factor = 3`, `min.insync.replicas = 2`, **partition key = `order_id`**).
   - Keying by `order_id` guarantees all lifecycle events for Order `#991` (`OrderPlaced` → `OrderPaid` → `OrderCancelled`) land on the exact same partition in strict causal order, while fanning throughput horizontally across `32` parallel consumer workers per service.
   - Retains events on disk (`7–30 days`), letting **5+ independent Consumer Groups** (`cg-warehouse`, `cg-receipts`, `cg-loyalty`, `cg-fraud`, `cg-clickhouse`) read independently from Linux page cache at their own speeds.
4. **Idempotent Subscribers (Transactional Consumer Inbox + Tiered DLQ)**
   - Each subscriber (`LoyaltyService`) disables Kafka auto-commit (`enable.auto.commit = false`), opens a local transaction on its own database (`db-loyalty`), and executes:
     - `INSERT INTO inbox_events (event_id, received_at) VALUES ($1, now()) ON CONFLICT (event_id) DO NOTHING`.
     - If `0` rows affected → duplicate delivery! Skip mutation and commit Kafka offset.
     - If `1` row affected → execute `UPDATE wallets SET points = points + 500 ...` inside the **same transaction**, `COMMIT`, and then commit the Kafka offset!

### Delivery Guarantee Spectrum

| Producer + Consumer Wiring | Failure Outcome Under Crash | Effective Delivery Guarantee |
|---|---|---|
| DB `Commit()` then `kafka.Send()` (Dual-Write) | Crash between lines **loses event forever** | **At-most-once / Silent Split-Brain Loss** (Broken!) |
| `kafka.Send()` then DB `Commit()` | DB constraint rollback **publishes phantom order** | **Ghost Events for Uncommitted Data** (Broken!) |
| **Transactional Outbox** + `enable.auto.commit=true` | Consumer crash drops up to `5s` of pre-acked batch | **Producer At-Least-Once, Consumer Lossy** (Broken!) |
| **Transactional Outbox + Atomic Consumer Inbox (`auto.commit=false`)** | Retries replay safely; inbox deduplicates atomically | **At-Least-Once Wire → Effectively-Once State!** |

### Polling Relay vs Logical WAL CDC (Debezium): Choosing Your Outbox Transport

Teams building a Transactional Outbox choose between two proven relay mechanisms depending on throughput and operational maturity:

| Engineering Dimension | SQL Polling Relay (`FOR UPDATE SKIP LOCKED`) | Logical WAL CDC (`Debezium` + `pgoutput`) |
|---|---|---|
| **Infrastructure Complexity** | **Minimal**: runs as 2–4 stateless goroutines/pods inside your existing app image. | **Higher**: requires Kafka Connect cluster, schema registry, and Postgres replication slot monitoring. |
| **End-to-End Relay Latency** | `25 – 100 ms` (governed by poll interval) | `10 – 35 ms` (push-streamed directly from WAL commit) |
| **Primary DB CPU Overhead** | Very low up to `~2,000 events/s` when backed by partial index `WHERE published_at IS NULL`. | Near-zero SQL query load; sequential WAL decoding up to `25,000+ events/s`. |
| **Top Operational Hazard** | Naive `SERIAL` cursor skipping uncommitted rows (solved by `published_at IS NULL`). | Abandoned replication slot filling `100%` of Primary disk (solved by `max_slot_wal_keep_size`). |

### Non-Blocking Tiered Retry & Dead-Letter Topology

When `WarehouseService` consumes `orders.events.v1` and hits a transient `503` from a downstream carrier label API on Order `#8812`, sleeping inside the main consumer loop blocks **all `15,000` subsequent orders** assigned to that Kafka partition! Production subscribers decouple retries using tiered delay topics:

1. **Main Topic (`orders.events.v1`)**: `1` immediate attempt. On transient error, publish the event (preserving original `event_id` + `attempt = 1` + error diagnostic header) to `orders.warehouse.retry-30s` and **commit the main partition offset immediately** so healthy orders keep flowing at full speed!
2. **Delay Tiers (`retry-30s` → `retry-5m` → `retry-30m`)**: Dedicated retry consumers check the message's `retry_not_before` header, pause consumption (`consumer.pause()`) until the timestamp matures without blocking heartbeats, and re-attempt execution.
3. **Dead Letter Queue (`orders.warehouse.dlq`)**: After attempt #4 fails (or immediately on attempt #1 for permanent schema/validation poison pills), route to `.dlq`, fire a PagerDuty/Slack alert on `dlq_messages_total > 0`, and replay back into the pipeline via a one-command CLI tool once the bug or downstream outage is fixed.

## Technology Choices & Critical Parameters

Leaving broker durability, Postgres WAL slot caps, or consumer offset settings at defaults causes catastrophic outages:

| Component & Technology | Critical Parameter | Production Setting | What Happens at the Limit / Why It Matters |
|---|---|---|---|
| **PostgreSQL (Debezium CDC)** | `max_slot_wal_keep_size` | `50 GB` (page on-call at `10 GB` lag) | Default `-1` (unlimited) means a crashed Debezium connector forces Postgres to retain WAL forever until `pg_wal` hits **100% disk full and PANIC-halts Primary Postgres**! |
| **PostgreSQL (`outbox_events`)** | Partitioning & Partial Index | Daily range partitions + partial index `WHERE published_at IS NULL` | `DROP TABLE outbox_2026_12_20` reclaims gigabytes in `1 ms` with zero `VACUUM` bloat, while the partial index stays `< 2 MB` regardless of table history. |
| **Kafka Producer (Relay)** | `acks`, `enable.idempotence`, `compression.type` | `acks=all`, `idempotence=true`, `zstd` / `lz4`, `linger.ms=5` | Eliminates duplicate broker appends during TCP retries and compresses JSON event batches `3–4×` on wire and disk. |
| **Kafka Broker (`orders.events`)** | `replication.factor` & `min.insync.replicas` | `RF = 3`, `min.insync.replicas = 2`, `unclean.leader.election = false` | Survives a full AZ loss with zero committed event truncation; blocks dirty leader election that would erase acknowledged order events. |
| **Kafka Consumer (Subscribers)** | `enable.auto.commit` & `isolation.level` | `enable.auto.commit = false`, `read_committed` | Prevents marking offsets "done" on a background timer *before* the subscriber's database commit actually succeeds. |
| **Subscriber Poison Handling** | Non-Blocking Retry Topics | `retry-30s` → `retry-5m` → `retry-30m` → `orders.events.dlq` | Moves one failing event aside so a single bad recipient email or missing SKU mapping doesn't block `100,000` healthy orders behind it on that partition. |

## Capacity & Sizing Math

Let us size a multi-subscriber event backbone for an e-commerce platform sustaining **`150` average orders/second** (`12.96 million orders/day`), spiking to **`450` orders/second** at peak, fanning out to **`5` subscriber services**:

### 1. Broker Fan-Out & Zero-Copy Page-Cache Math
- Event payload size: `2.5 KB` raw JSON (`~800 bytes` compressed via `zstd` micro-batches + `100 B` headers/index ≈ **`900 B` stored per event**).
- **Peak Broker Ingress**: `450 events/s × 900 B =` **`405 KB/s`** (`3.24 Mbps` client ingress) + `2 × 405 KB/s = 810 KB/s` (`6.48 Mbps`) cross-AZ replication writes across `RF = 3` brokers.
- **Peak Broker Fan-Out Egress (`5` Consumer Groups)**:
  - Total message deliveries: `450 events/s × 5 subscribers =` **`2,250` messages/second** (`1.125 MB/s` raw / `2.025 MB/s` wire egress).
  - Because live consumers read within `< 100 ms` of producer write, **100% of consumer reads hit the Linux OS page cache via `sendfile()` zero-copy** (`0` physical disk read IOPS on the brokers!).

### 2. Broker Disk Sizing (14-Day Replay Window)
- Daily compressed log volume: `12,960,000 events/day × 900 B =` **`11.66 GB/day`**.
- Total cluster storage across `14 days` with `RF = 3`: `11.66 GB × 14 × 3 =` **`490 GB` total** (`163 GB` per broker across a 3-broker cluster).
- **Hardware Provisioning**: **3 Kafka/Redpanda brokers (`4 vCPU, 16 GB RAM, 500 GB GP3 NVMe SSD` across 3 AZs)** provides `3×` disk headroom and keeps 30+ hours of hot tail completely inside RAM!

### 3. Subscriber Deduplication Inbox Sizing
- Each subscriber stores `inbox_events (event_id UUID, processed_at TIMESTAMPTZ, PRIMARY KEY (processed_at, event_id))` partitioned daily.
- Per-row footprint (tuple + B-tree index): **`~80 bytes`**.
- Mandatory retention rule: `Inbox Retention (30 days) > 2 × Broker Retention (14 days)`.
- Storage per subscriber DB: `12.96M/day × 30 days × 80 B =` **`31.1 GB`** (`~1.04 GB/day` partition, older partitions dropped instantaneously on day 31 with `0` delete IOPS).

### 4. Downstream Outage Isolation & Backlog Drain Speed
- Suppose the external email vendor goes completely dark for **`2 hours`** while Checkout keeps processing `150 orders/s` (`1,080,000` orders committed with **zero checkout errors**!).
- Once email recovers, `ReceiptsService` scales to `16` pods across `32` partitions, each sending `140` emails/s concurrently (`2,240/s` total capacity minus `150/s` live traffic = **`2,090/s` net catch-up rate**).
- Full 2-hour backlog drains cleanly in **`1,080,000 / 2,090 = 517 seconds` (`8.6 minutes`)**!

### End-to-End Event Backbone Sizing Summary

| Pipeline Stage | Provisioned Capacity | Steady Load (`150/s`) | Peak / Catch-Up Load | Safety Margin |
|---|---|---|---|---|
| **Primary Postgres Outbox** | Daily partitioned table + partial index | `135 KB/s` WAL | `405 KB/s` WAL (`450/s` peak) | `< 3%` of NVMe write budget; `1 ms` partition drop |
| **Outbox Relay Fleet** | `4` pods (`1 vCPU / 512 MB` each) | `150 events/s` (`25 ms` batches) | `8,000+ events/s` max batch push | **`17×` peak checkout rate** |
| **Kafka / Redpanda Cluster** | `3` brokers (`4 vCPU, 16 GB, 500 GB NVMe`) | `11.66 GB/day` (`RF=3`: `35 GB/d`) | `2,250 msgs/s` fan-out (`0` disk read IOPS) | `14-day` retention uses `33%` disk; `30h` in RAM |
| **Subscriber Inbox (`×5` DBs)** | `inbox_events` daily partitions (`30d` TTL) | `1.04 GB/day` (`80 B/row`) | `2,240/s` burst drain per subscriber | **`2.1×` broker replay horizon** (`30d > 14d`) |

## Failure Modes: What Happens When You Skip This

### 1. Application Dual-Write Split-Brain (No Outbox Table)
- **Trigger**: Checkout executes `tx.Commit()` on PostgreSQL and then calls `kafkaProducer.Publish(event)` in application code before returning HTTP `201`.
- **Exact Cascade**: Kubernetes rolling deployments, spot node reclamations, brief broker leader elections, or TCP resets kill `0.05%` of pods right between `tx.Commit()` and `Publish()`. At `12.96M` orders/day, **`6,480` paid orders every single day silently fail to emit `OrderPlaced`**—customers see credit card charges, `db-orders` shows `PAID`, and Warehouse/Billing never receive the order! (Flipping the order—publishing to Kafka *before* `tx.Commit()`—is equally fatal: whenever `tx.Commit()` fails a constraint or deadlock, Warehouse ships free boxes for rolled-back orders!)
- **Architectural Fix**: Always write business state and `outbox_events` inside **one single ACID database transaction** ([Outbox and consumer inbox](/architecture/40-outbox-and-consumer-inbox)).

### 2. Stalled Debezium Replication Slot Bricking Primary PostgreSQL
- **Trigger**: A team deploys Debezium CDC on Primary Postgres without setting `max_slot_wal_keep_size`. Over a holiday weekend, a schema Registry token expires, pausing the Debezium Kafka Connect task in `FAILED` status.
- **Exact Cascade**: PostgreSQL sees an active logical replication slot whose `confirmed_flush_lsn` stopped advancing, so Postgres **refuses to delete or recycle ANY Write-Ahead Log files** across the entire primary instance! Within 18 hours of normal traffic, `pg_wal/` consumes all `1.0 TB` of disk space, triggering `PANIC: could not write to file "pg_wal/xlogtemp": No space left on device`—**crashing Primary Postgres and taking down 100% of company writes** because an async relay stopped reading!
- **Architectural Fix**: Configure `max_slot_wal_keep_size = '50GB'` in `postgresql.conf` (capping maximum WAL retention so an abandoned slot invalidates cleanly instead of killing Primary Postgres) and page SREs on `pg_replication_slots` lag `> 5 GB`.

### 3. Thin "Notification Events" Causing Synchronous Callback Stampedes ("Pinball EDA")
- **Trigger**: Instead of carrying domain facts in the event, `OrderPlaced` publishes only `{"order_id": "ord_7721"}`. Immediately upon receiving the event, all `7` downstream subscriber fleets fire `GET /api/orders/ord_7721` back at `CheckoutService`.
- **Exact Cascade**: Every `450 orders/s` checkout spike triggers an instant **`450 × 7 = 3,150 RPS` synchronous read hammer** back onto `CheckoutService`! Worse: when Analytics resets its Kafka consumer offset to replay `5 million` historical events at `25,000 events/s`, it DDoSes `CheckoutService` with `25,000/s` historical lookups—taking down live buyers!
- **Architectural Fix**: Publish **self-contained immutable domain snapshots** (`OrderPlaced.v1` embeds line items, SKU quantities, net/tax integer cents, currency, and shipping region) so subscribers process events locally with **zero synchronous callbacks** to the producer, even during multi-million-event historical replays.

### 4. Null Partition Keys Breaking Per-Entity Causal Ordering
- **Trigger**: The Outbox Relay publishes to the 32-partition `orders.events.v1` topic with `key = null` (round-robin StickyPartitioner). Buyer places an order (`OrderPlaced` lands on Partition 3, currently lagging `400 ms`) and immediately clicks cancel (`OrderCancelled` lands on Partition 18, `0 ms` lag).
- **Exact Cascade**: `WarehouseService` processes Partition 18's `OrderCancelled` **first** (ignoring or discarding it because Order `#7721` doesn't exist in Warehouse DB yet!), and `400 ms` later processes Partition 3's `OrderPlaced`—creating an active pick ticket and shipping a cancelled order!
- **Architectural Fix**: Always set the broker partition key to the **aggregate root ID (`order_id`)** so every event for one order hashes (`murmur2(order_id) % 32`) to the **exact same partition in strict commit order**, and model tombstones/version numbers inside subscriber entities so out-of-order edge cases (`cancelled_at != null`) reject stale `OrderPlaced` transitions even across topic migrations.

## 💡 Tips & Tricks

- **Sync vs Async Litmus Test**: If the human waiting on the HTTP response needs the callee's answer to know whether their action succeeded (e.g., *"Was my password valid?"*, *"Did my stock reservation succeed?"*), make a **synchronous call**. If the user's transaction is already decided and durable, emit an **event** for everything else.
- **Alert on Time Age, Not Message Count**: A consumer lag of `5,000` messages represents `250 milliseconds` on a high-throughput stream and `4 hours` on a low-volume wire-transfer stream! Instrument every subscriber to compute `event_processing_lag_seconds = now() - event.created_at` and alert on **oldest unprocessed event age** exceeding SLA (`> 30s`).
- **Schema Registry Compatibility**: Enforce **`BACKWARD_TRANSITIVE` compatibility** in CI on every event schema: fields may only be added as optional with sensible defaults; never rename or change the type of published fields, and never reuse protobuf tag numbers!
- **OpenTelemetry Trace Propagation**: Copy the incoming HTTP W3C `traceparent` header into the `outbox_events` row and forward it as a Kafka record header. Jaeger / Tempo / Datadog will render the **entire causal waterfall**—from buyer click → Postgres outbox commit → relay lag → Kafka broker → all 5 subscribers—on one unified timeline!
- **Claim-Check for Heavy Payloads**: Keep broker events lean (`< 32 KB`). If an event references a `15 MB` diagnostic bundle or 10,000-line B2B invoice CSV, upload the blob to immutable S3 first and pass `{ "s3_uri": "...", "sha256": "..." }` inside the `1 KB` event (**Claim-Check Pattern**), avoiding Kafka `RecordTooLargeException` (`1 MB` default limit) and broker page-cache pollution.

## ⚠️ Edge Cases & Gotchas

- **PostgreSQL `BIGSERIAL` Out-of-Order Commit Hole**: Never poll an outbox table using `WHERE id > $last_seen_serial_id`! In PostgreSQL, Transaction 1 can allocate `id = 100` (`nextval`) at `t = 0 ms` and commit at `t = 50 ms`, while Transaction 2 allocates `id = 101` at `t = 2 ms` and commits at `t = 5 ms`. A poller running at `t = 10 ms` sees `101`, advances `$last_seen_serial_id = 101`, and **permanently skips event `100` when Transaction 1 commits `40 ms` later**! Always poll `WHERE published_at IS NULL` (backed by a partial index) or use WAL commit-LSN streaming (Debezium).
- **Inbox Retention Shorter Than Replay Horizon**: If Kafka retains events for `14 days` (or you archive events to S3 forever) while a cron job purges `inbox_events` older than `3 days`, replaying a 7-day-old partition offset will **double-credit loyalty points and re-send 4 days of customer emails**! Ensure `TTL(inbox_events) > max_replay_window` (or key idempotency directly onto permanent business ledger unique constraints like `UNIQUE (order_id, reward_type)`).
- **Partition Count Changes Breaking Key Ordering**: Increasing an active Kafka topic from `32` to `48` partitions changes `murmur2(order_id) % N` hash mapping! For a brief window during expansion, old events on Partition `7` and new events on Partition `41` for the *same* `order_id` can be consumed concurrently out of order. Over-partition key-ordered topics up front (`32–64` partitions) or drain consumers before re-partitioning via a new `.v2` topic.
- **Unrecoverable Deserialization Poison Pills**: Putting JSON/Protobuf deserialization *outside* your consumer error handler means a single malformed message panics the worker before offset commit, triggering an infinite `CrashLoopBackOff` that freezes `1/32` of all orders! Catch deserialization errors explicitly and route raw bytes + headers immediately to `.dlq`.

## 🧠 Spot the Architecture Flaw

A checkout team builds a PostgreSQL `outbox` table (`id BIGSERIAL PRIMARY KEY, payload JSONB, created_at TIMESTAMPTZ`) without a `published_at` column. To avoid updating or deleting rows on Primary Postgres, their single Relay worker stores an integer cursor `last_id` in Redis and polls every `40 ms`:

`SELECT id, payload FROM outbox WHERE id > $last_id ORDER BY id ASC LIMIT 500`

It publishes all returned rows to Kafka (`acks=all`) and updates Redis `last_id = max(id)`. Checkout runs across `16` pods at `500 orders/s`; most transactions commit in `4 ms`, while B2B multi-line orders take `65 ms` to commit.

In production, Warehouse reports that **~0.5% of paid B2B orders never arrive on Kafka**, even though every missing order *is* present and committed in both `orders` and `outbox`, and the Relay logged **zero errors**! Explain the exact database concurrency race dropping 0.5% of events and how to fix it.

<details>
<summary>Check your reasoning</summary>

1. **The `BIGSERIAL` Allocation vs MVCC Commit-Visibility Race**:
   - PostgreSQL `BIGSERIAL` (`nextval()`) increments non-transactionally **at `INSERT` execution time**, *not* at `COMMIT` time, whereas `SELECT` queries under `READ COMMITTED` only see rows whose transactions have already **committed**!
   - Trace the exact timeline:
     - `t = 0 ms`: Pod A (65-ms B2B checkout) inserts into `outbox`, receiving **`id = 80001`**, and continues inserting 40 order lines before committing at `t = 65 ms`.
     - `t = 2 ms`: Pod B (4-ms retail checkout) inserts into `outbox`, receiving **`id = 80002`**, and commits at `t = 6 ms`.
     - `t = 20 ms`: The Relay polls `WHERE id > 80000`. Because `80001` is still **uncommitted** (invisible!), Postgres returns `[80002]`.
     - `t = 25 ms`: Relay publishes `80002` to Kafka and sets Redis **`last_id = 80002`**.
     - `t = 65 ms`: Pod A commits **`80001`**. Because every future Relay query filters `WHERE id > 80002`, committed B2B order **`80001` is skipped forever** with zero errors!
2. **The Architectural Fix**:
   - **Fix A (Explicit Row State + Partial Index)**: Add `published_at TIMESTAMPTZ NULL` with `CREATE INDEX idx_outbox_pending ON outbox (id) WHERE published_at IS NULL`. Poll `WHERE published_at IS NULL ORDER BY id ASC LIMIT 500 FOR UPDATE SKIP LOCKED` and mark `SET published_at = now() WHERE id = ANY($published_ids)`. When `80001` commits at `t = 65 ms`, its `published_at` is `NULL`, so the `t = 80 ms` poll picks it up reliably!
   - **Fix B (WAL Logical Replication / Debezium)**: Tail PostgreSQL's Write-Ahead Log via a logical replication slot (`pgoutput`), which emits transactions strictly in **true `COMMIT` LSN order** with zero sequence-visibility gaps.

</details>
