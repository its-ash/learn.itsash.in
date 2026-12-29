---
title: "CQRS and read models"
description: "Build specialized queries without weakening write rules."
section: "Architecture patterns"
tags: ["architecture patterns", "command", "write model", "projector", "read model"]
---

# CQRS and read models

Picture a B2B commerce platform where buyers place and modify orders at `300 writes/second` (`900/s` peak) against a clean, normalized 3rd-Normal-Form PostgreSQL schema (`orders`, `order_lines`, `shipments`, `payments`, `refunds`). Normalization makes mutations safe, compact, and anomaly-free. At the exact same time, 5,000 merchant operations managers leave a live "Fulfillment Control Tower" dashboard open on wall monitors—filtering across 80 million order lines by carrier SLA breach status, net revenue after partial refunds, warehouse zone, and fuzzy buyer company name (`ILIKE '%global%'`).

Every dashboard refresh executes a 5-table join, runtime `SUM()` aggregations, and wide heap scans. Adding 14 secondary composite indexes to speed up those dashboard combinations turns every single checkout `INSERT` into dozens of random B-tree page splits, crippling Primary write IOPS while analytical scans evict hot transactional pages from PostgreSQL shared buffers. **Command Query Responsibility Segregation (CQRS)** resolves asymmetric read/write physics by splitting the model in two: **Commands** validate invariants against a lean, normalized **Write Model**, while an asynchronous **Projector** pre-computes flat, denormalized **Read Models** tailored to instant dashboard lookups with a visible freshness indicator.

::request-flow{notes="Ask the authority to change order state.|Validate stock and commit the authoritative record.|Consume changes in sequence and checkpoint progress.|Serve dashboard totals with a visible freshness indicator." actions="Validate,Publish,Build,Reply" fork="2" branch="Confirmation" reason="Read committed state" steps="Command/Write model/Projector/Read model"}
::

::mask-matrix{title="Which store serves which operation" columns="Command write, Confirmation view, Dashboard totals, Fuzzy search, Live badges" rows="Normalized Write Model,good,good,bad;index storms kill write IOPS,idle,idle|SQL Read Model replicas,idle,idle,good;80% start here,warn;structural limits bite,idle|OpenSearch index,idle,idle,good;facets only,good;under 20 ms,idle|ClickHouse,idle,idle,good;sub-100 ms cohorts,idle,idle|Redis badge hashes,idle,idle,idle,idle,good;0.4 ms reads"}
::

<details>
<summary>Check your reasoning: Can the checkout Command query the fast denormalized Read Model to decide whether stock is still available for a flash-sale item?</summary>

**Never.** A projected Read Model is **eventually consistent**—it trails the authoritative Write Model by `50 ms` to several seconds (and minutes during a projector deploy or re-index). Validating a Command against a lagging Read Model creates a massive oversell race: 40 concurrent buyers all read `available = 1` from the projection before the first buyer's decrement finishes projecting, selling 1 physical item 40 times! **Commands must always validate business rules against the authoritative Write Model**; Read Models are strictly advisory views for display, search, and reporting.

</details>

## Production Topology & Component Wiring

A seasoned Principal Architect rolls out CQRS progressively—starting inside a single PostgreSQL cluster before adding specialized search/analytical engines only where SQL projections hit true structural limits:

1. **Authoritative Command Path (Normalized Write Model)**
   - **Client (`POST /commands/place-order`) → Envoy → Command API Fleet → PgBouncer (`write_pool`) → Primary PostgreSQL (`write_schema` + Sync Standby)**.
   - Tables stay strictly normalized (3NF) with **minimal secondary indexes** (Primary Keys, unique idempotency keys, and foreign keys required by command invariants). Write transactions stay under `4 ms` with minimal WAL and B-tree write amplification.
   - **Confirmation Fork (Read-Your-Own-Writes Path)**: Immediately after a mutation commits, the Order Confirmation screen (`GET /orders/{id}/confirmation`) reads **directly from the authoritative Write Model** (or uses the command's returned state snapshot) so the actor never experiences projection-lag 404s.
2. **Ordered Change Stream & Stateless Projectors**
   - Every committed Command atomically appends a rich domain event (`OrderPlaced.v1`, `ShipmentDispatched.v1`, `RefundIssued.v1`) to `outbox_events`, streamed via relay/Debezium into **Apache Kafka (`orders.events.v1`, `16–32` partitions, key = `order_id`)**.
   - **Projector Fleet (`svc-order-projector`)**: Consumes partitions in strict causal sequence, accumulates micro-batches (`200` events or `25 ms`), computes pre-joined net totals and SLA flags in memory, and bulk-upserts into the Read Model alongside a per-partition **`projection_watermarks` checkpoint** (`last_event_ts`, `last_offset`).
3. **Purpose-Built Read Model Tiers**
   - **Stage 1 — Same-Database / Replica SQL Read Model (Start Here for 80% of Systems!)**:
     - Flat denormalized table `read_schema.merchant_order_summary` (`1` row per order containing buyer name, item count, `gross_cents`, `refunded_cents`, `net_cents`, `sla_state`, `last_agg_version`), physically replicated to **Async Read Replicas** with covering indexes (`(merchant_id, sla_state, created_at DESC) INCLUDE (net_cents, buyer_name)`). Zero new database technology to operate!
   - **Stage 2 — Polyglot Read Models (Added Independently Off the Same Kafka Log)**:
     - **OpenSearch / Elasticsearch**: Indexes multi-field fuzzy text search, autocomplete, and dynamic facet counts across 80M orders in `< 20 ms`.
     - **ClickHouse / Redis**: ClickHouse serves sub-100ms multi-year merchant cohort aggregations; Redis hashes serve `0.4 ms` live header badge counters.
4. **Query API with Explicit Freshness Watermark**
   - **Dashboard UI → Query API → Read Replica / OpenSearch**: Executes a single index-only/document scan (`2–15 ms`) with **zero table joins**, returning results plus `"freshness": { "as_of": "2026-12-27T00:02:51.400Z", "lag_ms": 280 }`.

### Write Model vs Read Model Design Contrast

| Dimension | Authoritative Write Model | Projected Read Model(s) |
|---|---|---|
| **Schema Shape** | Normalized (3NF) around transactional aggregates | Denormalized, flat, pre-joined, pre-aggregated per UI screen |
| **Index Strategy** | Minimal (`<= 3` indexes/table) to maximize write TPS & HOT updates | Heavy covering, composite, inverted full-text (GIN / Lucene), or columnar |
| **Consistency** | Immediate ACID linearizable/serializable per aggregate | Eventual (`100 ms – 2 s` typical lag), exposed via watermark |
| **Durability Source** | **Irreplaceable System of Record** (Sync Standby + PITR backups) | **100% Disposable & Rebuildable** from Write DB snapshots / event log |
| **Evolution / Migration** | Careful expand-contract in-place schema migrations | Blue-green parallel table/index build (`v2`), catch up, atomic pointer flip! |

### Choosing the Right Read-Model Storage Engine

Do not pick an exotic database when a denormalized SQL table suffices—and do not force PostgreSQL to compute billion-row ad-hoc OLAP rollups. Match each projection to its physical access pattern:

| Query Access Pattern | Best Read-Model Engine | Typical p95 Latency | Operational Trade-Off |
|---|---|---|---|
| **Filtered operational lists, keyset pagination, exact lookups** | **PostgreSQL Denormalized Table** on Read Replica (`INCLUDE` covering indexes) | `1.5 – 8 ms` | **Zero extra infra**; reuses existing RDS monitoring, backups, and SQL skillset! |
| **Fuzzy full-text search, typo tolerance, dynamic multi-facet counts** | **OpenSearch / Elasticsearch** (`_bulk` projected documents) | `10 – 30 ms` | Requires JVM heap tuning + cluster ops; `1s` segment refresh window. |
| **Multi-year time-series rollups, cohort percentiles across `1B+` rows** | **ClickHouse** (`ReplacingMergeTree(agg_version)` columnar engine) | `25 – 90 ms` | Blazingly fast OLAP scans & `10×` compression; terrible at single-row point updates. |
| **Live navbar badge counters, rate-card lookups, hot leaderboards** | **Redis 7** (`HASH` / `ZSET` with Lua monotonic version check) | `0.3 – 1.0 ms` | Sub-millisecond RAM speed; cost scales with dataset RAM footprint. |

### Zero-Downtime Blue-Green Read Model Rebuild Protocol

Whenever product requirements change a Read Model formula (e.g., excluding refunded shipping tax from `net_merchant_revenue`), execute a clean five-step parallel swap instead of locking live tables:

1. **Provision `v2` Target**: Create `read_schema.merchant_order_summary_v2` (or OpenSearch index `orders_view_v2` with `refresh_interval = -1` and `replicas = 0`).
2. **Start Paused/Dual Consumer**: Register Kafka consumer group `cg-order-projector-v2` starting from the current high-water mark (or earliest retained offset) while recording the snapshot LSN cutoff.
3. **Parallel Snapshot Backfill**: Stream historical authoritative rows from a PostgreSQL Read Replica (`COPY` / keyset ranges across 16 workers at `40,000 rows/s`), inserting with `agg_version`.
4. **Replay & Catch Up Live Delta**: Unpause `cg-order-projector-v2`; monotonic `WHERE EXCLUDED.agg_version > v2.last_agg_version` cleanly merges live changes that occurred during the 33-minute backfill without overwriting newer state! Restore `refresh_interval = 1s` and `replicas = 1`.
5. **Shadow Compare & Atomic Cutover**: Run shadow queries comparing `v1` vs `v2` row counts and invariants, flip Query API routing (or OpenSearch alias `orders_view_live → orders_view_v2`) in `1 ms`, and drop `v1` 24 hours later.

## Technology Choices & Critical Parameters

CQRS excels only when write-amplification reduction, micro-batch projection throughput, and monotonic version guards are tuned properly:

| Component & Tier | Critical Parameter | Production Target | What Happens at the Limit / Why It Matters |
|---|---|---|---|
| **Write DB (PostgreSQL)** | Secondary Index Budget + `fillfactor` | `<= 3` indexes; `fillfactor = 85` on frequently updated status tables | Fewer indexes + `15%` free page space enable PostgreSQL **HOT (Heap-Only Tuple)** updates—updating order status touches `0` index pages! |
| **Projector Worker** | Micro-Batch Size & Linger | `200–500` events or `25 ms` flush via SQL `UNNEST` / OpenSearch `_bulk` | Single-row event-by-event `UPSERT` caps a worker at `~250/s`; micro-batching lifts throughput `50–100×` to **`15,000+ events/s`** per pod. |
| **Read Model Upsert** | Monotonic Aggregate Version Guard | `WHERE EXCLUDED.agg_version > target.last_agg_version` | Prevents replayed or out-of-order partition events from regressing an order from `DELIVERED (v4)` back to `SHIPPED (v3)`. |
| **Query Pagination** | Keyset Cursor Pagination | `WHERE (created_at, order_id) < ($ts, $id) LIMIT 50` | Bans `OFFSET 50000` (which scans & discards 50k rows per click and duplicates rows as live orders project into page 1). |
| **OpenSearch Backfill** | `index.refresh_interval` & `number_of_replicas` | `-1` (disabled) & `0` replicas during bulk build → restore `1s` & `1` replica live | Speeds up 80M-row blue-green index rebuilds by **`5–8×`** by skipping intermediate Lucene segment refreshes and replica network copies during bulk load. |
| **PostgreSQL Read Replica** | `max_standby_streaming_delay` | `15s` (with `statement_timeout = 5s` on Query API) | Ensures no rogue query holds buffer pins long enough to stall physical WAL replay or trigger `conflict with recovery` cancellations. |

## Capacity & Sizing Math

Let us run the before-and-after capacity calculation for our **80-million-order** B2B marketplace (**`300` sustained / `900` peak write commands/s** and **`400` merchant dashboard queries/s**):

### 1. Database CPU & Write-Amplification Math (Before vs After CQRS)
- **Before CQRS (1 Normalized DB with 14 Dashboard Indexes Doing Both)**:
  - *Read Cost*: 5-table join + aggregation across an active merchant's 25,000 orders burns **`180 ms` CPU** and touches `4,000` 8-KB buffer pages. At `400 query RPS`: `400 × 0.180 s =` **`72.0` saturated database vCPUs**!
  - *Write Amplification*: `900 peak orders/s × 3 lines = 2,700 line inserts/s × 14 indexes =` **`37,800` random B-tree index leaf mutations/second**, choking NVMe write IOPS and checkpoint flushes.
- **After CQRS (Lean Write DB + Denormalized Read Model)**:
  - *Write Model*: Dropping 11 reporting indexes down to `3` core write indexes cuts index leaf updates from `37,800/s` to **`8,100/s` (`4.7×` less write IOPS)**. An `8-vCPU` Primary handles `900 commands/s` (`3.5 ms` each → `3.15` active connections) at **`< 25%` CPU**!
  - *Read Model*: `merchant_order_summary` stores pre-computed `net_cents` and `sla_state` in 1 flat row (`900 bytes`). Fetching 50 rows via `(merchant_id, created_at DESC)` covering index takes **`1.8 ms`**. At `400 query RPS`: `400 × 0.0018 s =` **`0.72` active vCPUs** on 1 Read Replica—a **`100×` reduction in read CPU** (`72` cores → `0.72` cores)!

### 2. Denormalized Storage Cost vs Compute Savings
- `80,000,000` projected rows × (`900 B` tuple + `250 B` covering/GIN indexes) × `1.25` MVCC fillfactor headroom = **`115 GB` SSD storage**.
- At cloud GP3 SSD rates (`~$0.10/GB-month`), `115 GB` of denormalized read storage costs **`$11.50/month`**—trading twelve dollars of disk to eliminate `64+` database vCPUs (**saving `$4,500+/month`** in RDS compute licenses)!

### 3. Projector Catch-Up & Zero-Downtime Rebuild Math
- Peak domain event rate: `1,500 events/s` (`500 events/s` average).
- **4 Projector Pods** flushing `250`-row micro-batches (`10 ms` per batch = `25,000/s` raw SQL capacity, or conservatively **`4,000 events/s`** with data transformation) maintain **`35–80 ms`** live p95 projection freshness.
- **Outage Backlog Drain**: After a 10-minute projector maintenance freeze (`500/s × 600 s = 300,000` queued events), net catch-up speed (`4,000/s` drain minus `500/s` live arrivals = `3,500/s`) clears the entire backlog in **`300,000 / 3,500 = 85.7 seconds`**!
- **Blue-Green `v2` Schema Rebuild**: Backfilling a brand-new `merchant_order_summary_v2` projection across all `80,000,000` orders via parallel worker slices at `40,000 rows/s` completes in **`80,000,000 / 40,000 = 2,000 seconds` (`33.3 minutes`)** online with zero lock impact on live `v1` readers or live `Write` commands!

### Before vs After CQRS Operational Scorecard (`80M Orders`)

| System Metric | Single Normalized 3NF Schema (Reads + Writes) | CQRS (Lean 3NF Write DB + Projected Read Model) | Improvement Factor |
|---|---|---|---|
| **Secondary Indexes on Write Tables** | `14` composite reporting indexes | `3` transactional/unique indexes | **`4.7×` lower write IOPS** |
| **Index Leaf Updates at `900` Peak Orders/s** | `37,800` random B-tree updates/s | `8,100` B-tree updates/s (+ HOT updates!) | **`-29,700` IOPS saved** |
| **Dashboard Query Latency (`400 RPS`)** | `180 ms` p50 (`5`-table join + scan) | **`1.8 ms` p50** (`1` covering index scan) | **`100×` faster reads** |
| **Database CPU Consumed by Dashboards** | `72.0` vCPUs saturated | **`0.72` vCPUs** on Read Replica | **`100×` read CPU savings** |
| **Extra Read-Model SSD Cost** | `$0` (bloated indexes actually cost `$18/mo`!) | `$11.50/mo` (`115 GB` GP3 SSD) | **Saves `$4,500+/mo` in DB compute** |

## Failure Modes: What Happens When You Skip This

### 1. Post-Mutation Ghost State (Violating Read-Your-Own-Writes)
- **Trigger**: A merchant clicks *"Mark Order #4410 Shipped"* (`POST /commands/ship` commits in `6 ms`), and the browser SPA immediately reloads `GET /queries/orders?status=UNSHIPPED` from the projected Read Model (`350 ms` current lag).
- **Exact Cascade**: Order `#4410` still appears in the **`UNSHIPPED`** list! Assuming their click failed, the warehouse operator clicks *"Print & Ship"* twice more—buying duplicate carrier postage labels unless downstream label purchase was idempotently guarded, and destroying user trust in the UI.
- **Architectural Fix**: Combine two patterns:
  1. Have Command responses return the **updated canonical state + `committed_event_seq`** (`seq = 1049921`) so the UI updates local row state immediately;
  2. Pass `X-Min-Projection-Seq: 1049921` on immediate follow-up queries: if the Read Model's watermark `< 1049921`, the Query API either awaits projection for up to `150 ms` or merges the single authoritative Write Model record for `#4410`.

### 2. Command Validation Reading From the Stale Read Model (Double-Spend Exploit)
- **Trigger**: A developer implementing `IssuePartialRefundCommand` needs to check `total_refunded_so_far + requested_refund <= order_paid_total`. Seeing `net_refundable_cents` already conveniently pre-calculated on `merchant_order_summary` (the Read Model!), they query the Read Model instead of summing `write_schema.refunds` under an `orders` row lock.
- **Exact Cascade**: Two support agents (or one scripted attacker via self-serve returns) submit two `$500` refund commands `80 ms` apart on a `$500` order. Both commands read `net_refundable_cents = 500` from the lagging Read Model, both pass validation, and `$1,000` is refunded on a `$500` purchase!
- **Architectural Fix**: Enforce strict package/schema permissions: **Command services have zero read permissions on `read_schema` or OpenSearch**. Every command invariant check must read and lock authoritative `write_schema` rows!

### 3. Single-Event Serial Projector Falling Behind Peak Traffic ("The Infinite Lag Cliff")
- **Trigger**: Engineers write a projector consumer loop that processes **1 Kafka event at a time**: `1` SQL `SELECT` back to the Write DB (`1.5 ms`) + `1` OpenSearch single-document `PUT` (`5.0 ms`) + `1` synchronous Kafka offset commit (`2.0 ms`) = `8.5 ms` per event (`117 events/s` max per pod) across `8` partitions (`936 events/s` total cluster ceiling). Holiday peak hits `1,800 events/s` for 4 hours.
- **Exact Cascade**: Lag grows by `+864 events/second` (**`12.4 million` events behind**—over **3.6 hours stale** by late afternoon!). Merchants see morning inventory and unshipped counts all afternoon, causing chaos across warehouse floors.
- **Architectural Fix**: Carry full snapshot deltas inside domain events (`0` Write-DB callbacks), deduplicate multiple updates to the same `order_id` within a `25 ms` / `250-event` micro-batch in memory, and flush **one single OpenSearch `_bulk` / PostgreSQL `UNNEST` batch** + **one offset commit** (`> 12,000 events/s` on the exact same 8 pods!).

### 4. Cross-Topic Event Ordering Race Dropping Joined Projection Fields
- **Trigger**: `OrderProjector` builds a view joining `MerchantOnboarded` (from topic `merchants.events`) and `OrderPlaced` (from topic `orders.events`). A newly signed-up merchant places a test order immediately; `OrderPlaced` arrives at the projector `60 ms` *before* `MerchantOnboarded`. The projector queries its local merchant cache, finds `NULL`, and throws/skips the order event (or overwrites `merchant_name` with `"UNKNOWN"` permanently).
- **Exact Cascade**: Rapidly created entities suffer permanent missing/corrupted join attributes across dashboards until someone manually triggers a table rebuild.
- **Architectural Fix**: Design multi-stream projections as **commutative partial upserts**: `OrderPlaced` upserts the order row keyed by `(order_id, merchant_id)` leaving merchant columns `COALESCE(existing, NULL)`, and when `MerchantOnboarded` arrives `60 ms` later, it executes `UPDATE view SET merchant_name = $1 WHERE merchant_id = $2`—converging to the exact same final row regardless of arrival order!

## 💡 Tips & Tricks

- **Same-DB CQRS First**: Before spinning up Kafka + Elasticsearch + Redis clusters, ask: *"Can a flat, pre-aggregated PostgreSQL table updated asynchronously inside our existing Postgres cluster solve 100% of this query bottleneck?"* Usually the answer is **yes**—cutting 180-ms 5-table joins to 1.8-ms indexed lookups with zero new operational moving parts!
- **CQRS != Event Sourcing**: Do not conflate CQRS with [Event sourcing](/architecture/14-event-sourcing)! Most successful production CQRS systems keep normal, mutable 3NF relational tables as their authoritative Write Model and emit state-change events via an Outbox table to drive Read Model projectors.
- **Visible Watermarks Build Trust**: Display *"Live data · synced 0.3s ago"* (switching automatically to an amber banner *"Dashboard syncing · showing orders as of 2 minutes ago"* whenever `now() - watermark > 15s`). Operators immediately adapt instead of double-clicking commands or filing P1 data-loss tickets during a routine projector restart!
- **In-Batch Coalescing**: When a flash-sale order transitions `PLACED → PAID → ALLOCATED` within `15 ms`, all 3 events often land inside the projector's same `250`-event poll batch! Coalesce by `order_id` in memory and write only the final `ALLOCATED (v3)` state to PostgreSQL/OpenSearch—cutting downstream storage writes by `30–50%` during bursts.
- **Disposable Read Models**: Script a one-command **Blue-Green Read Model Rebuild** (`make rebuild-projection VIEW=merchant_order_summary VERSION=v2`) and exercise it regularly. Treating projections as disposable derived caches turns complex reporting feature requests into fearless 30-minute background backfills.

## ⚠️ Edge Cases & Gotchas

- **Hard Deletes vs Tombstones**: If an unpaid draft order is `DELETE`d in the Write Model without emitting an explicit `OrderDeleted` **tombstone event** (`deleted_at`, `agg_version`), every Read Model retains that zombie draft forever! Worse, if a delayed `OrderUpdated (v2)` replay arrives *after* `OrderDeleted (v3)` physically deleted the Read Model row, `UPSERT` will **resurrect the deleted row**! Keep soft-delete tombstones (`is_deleted = true, last_agg_version = 3`) in the Read Model for at least your broker retention window (`14–30 days`) before physical GC.
- **PostgreSQL Replica Recovery Conflicts**: Running a 45-second ad-hoc CSV export query against a physical PostgreSQL Read Replica blocks WAL replay of `VACUUM` records from the Primary; once `max_standby_streaming_delay` (`15s`) expires, Postgres aborts the export with `ERROR: canceling statement due to conflict with recovery`. Route heavy long-running exports (`> 5s`) to a dedicated analytical replica or ClickHouse/Parquet snapshot.
- **Elasticsearch Dynamic Mapping Explosion**: Letting merchants attach arbitrary custom key-value tags (`{"promo_2026_dec_vip_1": "yes"}`) directly as top-level dynamic JSON fields in OpenSearch/Elasticsearch creates thousands of Lucene fields, crashing cluster state updates past `index.mapping.total_fields.limit` (`1000`). Always set `dynamic: "strict"` on Read Model indices and map custom attributes as `{ "key": "...", "value": "..." }` nested/keyword pairs.
- **Aggregate Count Drift on Incremental `count + 1` Projectors**: A naive KPI counter projector running `SET open_orders = open_orders + 1` without per-event inbox deduplication will permanently over-count whenever Kafka replays a batch after a pod restart! Either track applied `event_id`s atomically in the same SQL transaction as the counter delta, or recompute summary rollups periodically/idempotently from the order-level Read Model.

## 🧠 Spot the Architecture Flaw

An operations team runs a CQRS pipeline where the Write Model emits **`800` order events/second** during peak afternoon trading into a Kafka topic with **`8` partitions**. Their `OrderProjector` service runs **`8` pods** (`1` pod per partition). For every single event polled, the pod executes three sequential steps before moving to the next event:
1. Queries the Write DB (`SELECT name, tier FROM buyers WHERE id = $1`) taking **`1.5 ms`**;
2. Sends a single-document HTTP `PUT /orders/_doc/{id}` to OpenSearch taking **`4.5 ms`**;
3. Commits the single Kafka offset synchronously taking **`2.0 ms`**.

Additionally, one mega-merchant accounts for **`25%` of total platform volume** (`200 events/s`), and the Kafka topic is partitioned by `merchant_id` instead of `order_id`.

Calculate:
1. What happens to the mega-merchant's partition lag over a **2-hour** afternoon peak (`800 events/s` platform total), even though 7 other pods have spare capacity?
2. What three architectural changes lift this exact 8-pod fleet above **`50,000` events/second**?

<details>
<summary>Check your reasoning</summary>

1. **Per-Pod Serial Ceiling + Hot-Key Partition Skew**:
   - Single-event serial latency per pod: `1.5 ms + 4.5 ms + 2.0 ms =` **`8.0 ms/event`** → hard ceiling of **`1,000 / 8.0 = 125 events/second` per pod/partition**!
   - Because the topic is partitioned by `merchant_id`, **100% of the mega-merchant's `200 events/s` land on ONE single partition**!
   - That pod caps at `125 events/s`, falling behind by `200 - 125 =` **`75 events/second`** every second for 2 hours (`7,200 s`):
   - Accumulated lag on the mega-merchant's dashboard: `75 × 7,200 =` **`540,000` delayed events**—their Fulfillment Control Tower falls **`540,000 / 125 = 4,320 seconds` (`1.2 hours`!) behind reality**, while the other 7 pods average only `85.7 events/s` (`68%` utilized)!
2. **Three Changes for `50,000+ events/s` on the Exact Same 8 Pods**:
   - **Fix Partition Key Skew**: Key `orders.events.v1` by **`order_id`** (not `merchant_id`!), spreading the mega-merchant's orders uniformly across all `8` (or `32`) partitions while still preserving strict causal ordering per individual order!
   - **Eliminate the Write-DB Callback (`-1.5 ms/event` & `-800 QPS` on Primary)**: Enrich `buyer_name` and `buyer_tier` directly into the `OrderPlaced` outbox payload at write time so projectors perform zero read-back queries.
   - **Micro-Batch OpenSearch `_bulk` + Batch Offset Commit**: Poll up to `250` events per `20 ms` window, coalesce duplicate updates to the same `order_id` in memory, execute **1 OpenSearch `_bulk` call** (`~16 ms` for 250 docs) + **1 Kafka offset commit** (`2 ms` → `18 ms` for 250 events = **`13,888 events/s` per pod**, or **`111,000 events/s` across all 8 pods**—an **`888×` per-partition speedup**!).

</details>
