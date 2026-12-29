---
title: "Scaling a store from 100 to 100 million users"
description: "Evolve only when a measured constraint changes."
section: "Cost and evolution"
tags: ["cost and evolution", "storefront", "order authority", "fulfillment", "reporting"]
---

# Scaling a store from 100 to 100 million users

💡 **In plain English**: You don't scale when a vanity number gets big. You scale when a *specific measured constraint* breaks — e.g., when your primary DB write CPU crosses 55%, or when a single hot SKU gets more than 250 concurrent reservations/sec. Every chapter in this track describes one trigger. Don't skip ahead just because a slide says “million users.”

Beginners fail at system design in two opposite ways: either they deploy a 14-microservice Kubernetes mesh with Kafka, Cassandra, and distributed sagas for a store with 300 daily orders—drowning in operational latency before finding product-market fit—or they run a single unpooled monolithic database up to a flash-sale drop, watching connection storms and row-lock contention freeze checkout at the exact moment revenue peaks.

A Principal Architect treats architecture as **constraint-driven evolution**. Total "registered users" is a vanity metric that tells you almost nothing besides cold disk storage. Capacity is governed by **concurrent active sessions**, **read-to-write ratio** (typically 50:1 to 100:1 in e-commerce browsing vs. checkout), and **skew on hot keys** (e.g., 80,000 buyers racing to decrement inventory on a single limited-edition sneaker SKU within three seconds). You earn complexity one bottleneck at a time—splitting public read caching from transactional order authority, pushing fulfillment asynchronously behind durable queues, and sharding state *only* when vertical scaling, connection pooling, and read replicas hit hard physical walls.

::request-flow{notes="Cache public browsing independently from checkout.|Keep reservation decisions under one authority.|Move slow delivery work behind durable jobs.|Build summaries separately from the critical purchase path." actions="Submit,Confirm,Report,Publish,Project" fork="2" branch="Order events" reason="Update the read model" steps="Storefront/Order authority/Fulfillment/Reporting"}
::

::scale-bars{title="Read-plane utilization and the PgBouncer trigger" bars="CDN edge hit rate,90,cached HTML at the edge|Catalog read offload,90,85-95% via Redis cache|Read share of traffic,98,50:1-100:1 ratio|PgBouncer pool trigger,40,>80 connections approaching cap"}
::

Quick thought experiment: Your store reaches **1,000,000 registered customers** who place **50,000 orders per day** with a 3x evening peak. Do you need to shard PostgreSQL or split into dozens of microservices?

<details>
<summary>Check your reasoning</summary>

**No—not even close.** Fifty thousand orders per day averages **$50,000 \div 86,400 \approx 0.58$ orders/second**, and a $3\times$ evening peak is less than **2 write transactions/second**! Even with $100\times$ as many product page views, peak traffic is ~**200 read RPS**, which a single CDN + one Redis node + a modest `8-vCPU / 32 GB RAM` primary PostgreSQL instance (with PgBouncer and one read replica for failover/analytics) serves at under 8% CPU utilization. Microservices or sharding at this scale adds distributed failure modes for zero throughput benefit.

</details>

## Production Topology & Component Wiring

Across the seven growth stages from **100 to 100 million users**, the production wiring evolves cleanly along natural fault boundaries without rewriting core transactional guarantees:

| Growth Stage | Active Peak RPS | Exact Production Topology Added | Primary Constraint Solved |
| :--- | :--- | :--- | :--- |
| **1. 100 Users** | `< 5 RPS` | CDN → NGINX → 1–2 App VMs → Single Primary PostgreSQL (daily S3 WAL backup) | Zero distributed complexity; ship core checkout ACID model fast |
| **2. 1,000 Users** | `~20 RPS` | Add `pg_stat_statements` index tuning + Multi-AZ Standby Postgres + **PgBouncer** (`transaction` mode) | Eliminate missing-index full table scans and direct connection overhead |
| **3. 10,000 Users** | `~150 RPS` | Add **Cloudflare Edge Cache** (`s-maxage=30s`) + **Redis** (`allkeys-lru`) for catalog/product pages + **S3** media | Offload `85–95%` of repetitive anonymous catalog reads from Postgres |
| **4. 100,000 Users** | `~1,200 RPS` | Autoscale stateless app pods + **1–2 Async Postgres Read Replicas** + **Outbox → SQS/Kafka** async workers | Move PDF invoices, emails, webhooks, and CSV exports off request threads |
| **5. 1,000,000 Users** | `~6,000 RPS` | **Bulkhead Split**: separate `/catalog` pods+PgBouncer from `/checkout` Order Authority + **OpenSearch** + **ClickHouse** BI | Prevent catalog traffic spikes or BI queries from ever starving checkout |
| **6. 10,000,000 Users** | `~20,000 RPS` | **Partition Orders/Carts** by `customer_id` (`8–16` Postgres shards) + **Atomic Hot-SKU Token Gate** for flash drops | Break single-primary write IOPS ceiling and single-row flash-sale lock queues |
| **7. 100,000,000 Users** | `60,000+ RPS` | **Multi-Region Cell Architecture** (`Anycast/Geo-DNS → Regional Envoy → Independent Regional Order Cells`) | Survive full cloud region blackouts with verified regional traffic evacuation |

Let us trace how a live purchase flows through the mature Stage 6–7 topology:

1. **Storefront Edge & Catalog Read Plane**:
   - Shopper requests `/products/sneaker-x` → **Cloudflare / CloudFront CDN** serves cached HTML/JSON (`s-maxage = 30s, stale-while-revalidate = 300s`) directly at the edge (`90%+` hit rate).
   - Cache misses hit the **Storefront Stateless Pod Pool** → **Redis Catalog Cache** → **Async PostgreSQL Read Replicas / OpenSearch**, completely isolated from transactional order databases.
2. **Cart & Hot-SKU Reservation Gate**:
   - Adding items updates the **Persistent Cart Redis Cluster** (`maxmemory-policy = noeviction`, AOF `everysec`, replicated across AZs).
   - When the shopper enters checkout for a high-demand drop, an atomic **Inventory Token Gate** (or dedicated SKU shard) verifies stock availability in `<1 ms` before admitting the request into the Order Authority pool.
3. **Order Authority & Transactional Outbox**:
   - **Checkout Pods** connect through dedicated **Checkout PgBouncer** pools to the customer's **PostgreSQL Order Shard** (`READ COMMITTED` + `Idempotency-Key` unique index).
   - Transaction 1 reserves inventory and records a `PENDING` order; the pod calls the external Payment PSP *outside* any database lock; Transaction 2 marks the order `CONFIRMED` and inserts an `OrderConfirmed` event into the local `outbox_events` table in the *same* ACID commit.
4. **Asynchronous Fulfillment & Reporting Plane**:
   - **Debezium / Outbox Relay** tails `outbox_events` into **Apache Kafka** (`acks = all`, `min.insync.replicas = 2`), fanning out independently to **Warehouse Fulfillment Workers**, **Notification Workers**, and **ClickHouse / BigQuery** real-time revenue dashboards.

### Concrete Quantitative Triggers for Each Evolution Step

Never migrate to the next architectural tier on a calendar schedule or "just in case." Promote complexity only when production telemetry crosses these hard physical thresholds:

- **Introduce PgBouncer (`Stage 1 → 2`)**: When peak concurrent application database connections exceed `40%` of PostgreSQL `max_connections` (`>80` of `200`) or connection handshake CPU shows up in database flamegraphs.
- **Introduce CDN + Redis Read Cache (`Stage 2 → 3`)**: When `SELECT` catalog queries represent `>75%` of primary database CPU or buffer-pool read IOPS despite proper composite B-tree indexes.
- **Split Checkout Bulkhead & Outbox Queue (`Stage 4 → 5`)**: When `p99` checkout latency exceeds `250 ms` due to noisy-neighbor storefront/reporting queries, or when third-party email/ERP outages cause checkout HTTP failures.
- **Shard Order State & Isolate Hot-SKU Gate (`Stage 5 → 6`)**: When single-primary write WAL `fsync` IOPS or primary CPU exceeds `55%` sustained on a `32–64 vCPU` NVMe instance, or single-SKU flash drops exceed `250` concurrent reservation attempts/second.

## Capacity lab

Set the measured rate per host, then remove one host from service. Find the smallest fleet that can still serve the peak. This model assumes even routing, steady arrival rates, a queue with room to grow and no shared bottleneck. At exact equality there is no margin to drain existing work.

::capacity-lab
::

## Technology Choices & Critical Parameters

Each scaling jump hinges on tuning exact database, cache, proxy, and queue parameters before adding new infrastructure boxes:

| Scaling Stage & Bottleneck | Component & Technology | Exact Tuning Parameters | Failure Cliff When Misconfigured |
| :--- | :--- | :--- | :--- |
| **1k–10k Users** (Connection & Slow Query Wall) | PgBouncer + PostgreSQL 17 | Postgres `max_connections=200`, `shared_buffers=25% RAM`; PgBouncer `pool_mode=transaction`, `default_pool_size=40`, `max_client_conn=2000`. | 20 app pods $\times$ 25 ORM connections = 500 direct connections, crashing Postgres or causing severe OS context-switch thrashing without PgBouncer. |
| **100k–1M Users** (Catalog Read Amplification) | Cloudflare CDN + Redis Cache | CDN `Cache-Control: public, s-maxage=30, stale-while-revalidate=300`; Redis `maxmemory-policy=allkeys-lru`, singleflight / request-coalescing lock `TTL=2s`. | Popular category cache expiry without `stale-while-revalidate` or singleflight unleashes 15,000 simultaneous DB queries (cache stampede). |
| **1M–10M Users** (Checkout Integrity & Retries) | Order Authority (Postgres + Outbox + Kafka) | Isolation `READ COMMITTED` with explicit `UPDATE inventory SET qty = qty - $1 WHERE sku = $2 AND qty >= $1`; `Idempotency-Key` unique constraint (`TTL=24h`); Kafka `acks=all`, `min.insync.replicas=2`. | NGINX upstream retry without an `Idempotency-Key` double-charges the customer's credit card and double-decrements stock! |
| **10M–100M Users** (Hot-Key Lock Contention & Regional Blast Radius) | Sharded DB + Hot-SKU Gate + Envoy Bulkheads | Postgres `lock_timeout=500ms`, `statement_timeout=2000ms`; Envoy circuit breaker `max_requests=1024`, `consecutive_5xx=5`; virtual waiting room / token gate per hot SKU. | 50,000 concurrent `UPDATE` statements on 1 flash-sale SKU row serialize on a single Postgres row lock, piling up blocked workers until all pools hit timeout! |

Notice the discipline behind **when to shard and when *not* to shard**:

1. **Why Partition by `customer_id` for Orders, Not `sku_id`?**
   - After checkout commits, 99% of user-facing queries ask *"Show me all orders, shipment tracking, and invoices for Customer X."* Partitioning `orders` and `order_items` together by `customer_id` keeps every customer history page, return request, and receipt lookup a **single-shard local index query** (`<3 ms`) with zero scatter-gather joins!
2. **How Do You Prevent Hot-SKU Contention Across Shards?**
   - `Inventory` has the exact opposite access pattern: thousands of different `customer_id`s contend on the *same* `sku_id`. Therefore, **Inventory Reservation Authority** is partitioned by `sku_id` (and for ultra-hot flash drops, split into **`K = 16` sub-buckets per SKU**, e.g., `SHOE-01#bucket_00..15`, each holding `1/16th` of the stock, increasing single-SKU lock concurrency by `16x`!).
3. **Why Keep Two Separate Redis Policies (`allkeys-lru` vs `noeviction`)?**
   - Mixing ephemeral product-HTML fragments and active customer shopping carts inside a single Redis cluster under `allkeys-lru` causes a catalog traffic crawl to silently evict active shoppers' carts right before they click Pay! Always deploy a **Cache Redis** (`allkeys-lru`, stateless rebuild from DB) completely separate from **State/Cart Redis** (`noeviction`, AOF `everysec` + cross-AZ replica).

## Capacity & Sizing Math

Let us run the exact **100-Million-User Peak Sizing Calculation** during a major seasonal sale event:

| Tier / Resource | Peak Demand | Provisioned Fleet & Configuration | Safety Margin & Failure Domain |
| :--- | :--- | :--- | :--- |
| **Global Edge Ingress** | **`60,000` peak RPS** (`20k` avg $\times$ `3x` burst) | Cloudflare / CloudFront Anycast Edge (`90%` catalog read offload) | Absorbs `48,600` catalog RPS at edge POPs |
| **Stateless Origin Pods** | **`11,400` origin RPS** (`5.4k` reads + `6k` writes) | **`36` pods** (`4 vCPU` each, `600 RPS`/pod @ `65%` CPU; `12` per AZ) | Survives **full AZ loss (`-12` pods)** with `26%` drain headroom |
| **Redis Active Cart Cluster** | **`5,000,000` active carts** (`4,500` writes/s) | **`3` shards** (`3 x 16 GB` primaries + `3 x 16 GB` replicas across AZs) | `4.95 GB` raw $\rightarrow$ `9.65 GB` w/ `1.95x` CoW fork + frag (`48 GB` total) |
| **PgBouncer Connection Tier** | `36` checkout pods $\times$ `25` workers = `900` client conns | `pool_mode = transaction`, `default_pool_size = 40` per DB shard | Multiplexes `900+` app sockets onto `40` warm Postgres backends/shard |
| **Sharded Order PostgreSQL** | **`1,500` order commits/s** (`~18,000` write IOPS) | **`8` Primary NVMe Shards** (`i4i.4xlarge`, `50k+` IOPS each) + `16` Replicas | Only **`188` commits/s (`~2,250` write IOPS) per shard** (`>85%` margin) |
| **Kafka Fulfillment Bus** | `1,500` `OrderConfirmed` events/s (`~4 KB` payload) | `3`–`6` Kafka brokers, `32` partitions, `acks=all`, `min.insync.replicas=2` | `< 6 MB/s` sustained stream decoupling ERP, email, and ClickHouse BI |

Verify each sizing equation step by step:

1. **Traffic & Request Rate Breakdown**:
   - **100,000,000** registered users; **12% DAU** (`12M` daily users). During a 10-minute prime promotional drop (`600 seconds`), **1% of the entire user base (`1,000,000` users)** arrives concurrently, each generating **12 requests** (10 catalog/inventory reads, 1 cart mutation, 1 checkout/poll).
   - Sustained 10-minute average: `(1,000,000 * 12) / 600 s` = **`20,000 RPS`**.
   - With a **`3x` burst factor** in the opening 30 seconds: **`60,000 peak RPS`** (`54,000` catalog/status reads/s, `4,500` cart writes/s, `1,500` checkout commits/s).
2. **CDN & Stateless App Fleet Sizing (`N + AZ-Loss` Headroom)**:
   - CDN absorbs **90% of catalog reads** (`48,600 RPS` served at the edge), passing **`5,400 read RPS + 6,000 write RPS = 11,400 origin RPS`** to your regional Envoy ingress.
   - If one `4-vCPU` Checkout/Cart Go or Java pod safely sustains **`600 RPS`** at `65% CPU` target (`p99 < 40 ms`), minimum origin pods = `ceil(11,400 / 600)` = **`19 pods`**.
   - To survive losing an entire Availability Zone (`1/3` of fleet) with `25%+` queue-drain margin, deploy **36 pods across 3 AZs** (`12 per AZ`, leaving `24` active pods = `14,400 RPS` capacity during an AZ blackout!).
3. **Redis Cart & Session Memory Sizing**:
   - **5,000,000 active carts** retained in RAM over 48 hours.
   - Payload per cart: `900 bytes` compressed JSON + `90 bytes` Redis key/dict/jemalloc metadata overhead = **`990 bytes/key`**.
   - Raw dataset: `5,000,000 * 990 B` $\approx$ **`4.95 GB`**.
   - Apply `1.3x` allocator fragmentation $\times$ `1.5x` BGSAVE/replication Copy-on-Write fork headroom (`1.95x` combined): `4.95 * 1.95` $\approx$ **`9.65 GB`** required primary memory. Provision a **3-shard Redis Cluster (`3 x 16 GB` primaries + `3 x 16 GB` replicas across AZs)** so each shard holds `<3.5 GB` with sub-second failover.
4. **Sharded Order Database IOPS & Throughput**:
   - **1,500 committed orders/second** peak. Each order writes 1 `orders` row, 3 `order_items` rows, 1 `inventory_reservations` row, and 1 `outbox_events` row = **6 row inserts/updates + B-tree index writes (`~12 write IOPS / transaction`) $\approx$ `18,000 write IOPS`** + sequential WAL `fsync`s.
   - Partitioned by `customer_id` across **8 primary PostgreSQL NVMe shards** (`50,000+ IOPS` per node), each shard executes just **`188 order commits/second`** (`~2,250 write IOPS`), leaving `>85%` CPU and IOPS headroom for sudden celebrity drops.

## Failure Modes: What Happens When You Skip This

1. **Flash-Sale Hot-Row Serialization → Complete Database Freeze**
   - **Trigger**: A brand drops 500 units of a single `sku_id = 'SHOE-01'`. 40,000 users click "Buy" in the same second, firing `BEGIN; SELECT qty FROM inventory WHERE sku_id='SHOE-01' FOR UPDATE; ...` followed by an external Stripe payment HTTP call *inside* the open database transaction.
   - **Exact Cascade**: Holding a row lock across a `400 ms` external payment network call limits throughput on that SKU to **`1 / 0.4 s = 2.5` checkouts/second**! The remaining 39,997 requests pile up waiting on the row lock, saturating every PgBouncer connection slot in `<100 ms` and blocking *unrelated* customers buying socks or books.
   - **Architectural Fix**: **Never make external HTTP calls inside a DB transaction.** Pre-gate hot SKUs via an atomic Redis token counter (rejecting the 501st buyer before touching Postgres), commit a `<2 ms` `PENDING` reservation (`TTL = 8 minutes`), call the payment PSP outside the DB lock, and finalize via webhook + idempotency key.

2. **Multi-Item Cart Deadlock Under Concurrent Updates**
   - **Trigger**: Two flash-sale checkouts contain both `SKU-A` and `SKU-B`. Worker 1 locks `SKU-A` then requests `SKU-B`; Worker 2 (iterating over an unsorted JSON map) locks `SKU-B` then requests `SKU-A`.
   - **Exact Cascade**: Classic circular-wait **deadlock**. Under heavy concurrency, PostgreSQL's `deadlock_timeout` (`1s` default) burns massive CPU detecting and aborting hundreds of transactions per second, cascading into client retry storms.
   - **Architectural Fix**: Sort all `sku_id` keys lexicographically (`ORDER BY sku_id ASC`) before acquiring row locks or executing batch `UPDATE` statements so lock acquisition order is strictly deterministic across every pod.

3. **Read-Your-Own-Writes Ghost Order After Checkout**
   - **Trigger**: Customer submits an order (written to Primary Postgres) and the browser immediately redirects (`302 Found`) to `/orders/99812`, which the load balancer routes to an asynchronous Read Replica lagging by `350 ms`.
   - **Exact Cascade**: The replica returns `404 Order Not Found`. The panicked customer clicks Back and submits checkout a second time.
   - **Architectural Fix**: Pin user reads to the Primary (or pass the primary's Commit LSN token in a short-lived session cookie so replicas wait/fallback if `replay_lsn < commit_lsn`) for 10 seconds after any write mutation, and enforce client-generated `Idempotency-Key` headers on order submission.

4. **Shared Storefront & Checkout Pool → Scraper-Induced Revenue Outage**
   - **Trigger**: Aggressive price-comparison bots hit uncached faceted filter URLs (`?color=red&size=10&sort=price&min=17.43`), bypassing the CDN and saturating 100% of the shared application pod pool and shared DB read connections.
   - **Exact Cascade**: Paying customers already on `/checkout` with items in their cart get `502 Bad Gateway` because storefront search queries starved the shared compute and connection pools.
   - **Architectural Fix**: Enforce strict **bulkhead isolation**: separate target groups, separate Kubernetes deployments, separate Redis clusters, and separate PgBouncer pools for `/checkout` versus `/catalog`, plus rate-limiting faceted query combinations at the WAF/CDN edge.

## 💡 Tips & Tricks

- **Operations**: Record an **Architecture Decision Record (ADR)** with an explicit **quantitative trigger** for every future phase (e.g., *"Do not shard Postgres until primary write CPU exceeds 55% sustained at peak after query tuning and outbox offloading"*). This prevents premature distributed complexity.
- **Latency**: Use **`stale-while-revalidate`** at your CDN and Redis layers for product catalog and inventory badge counts (`"In Stock"` vs `"Low Stock"`). Shoppers browsing category grids do not need strict serializable inventory counts—only the final reservation authority at cart/checkout requires strong consistency.
- **Safety**: Keep a **Transactional Outbox** table in the *same* ACID database transaction as the `orders` insert. Publishing directly to Kafka or SQS after `COMMIT` without an outbox guarantees that a pod crash between `COMMIT` and `publish()` silently drops warehouse fulfillment for a paid order.
- **Sizing**: Always size fleets for **`N - 1` failure domains** (one entire Availability Zone dark) *plus* **25–30% queue-drain headroom**. As the Capacity Lab above demonstrates, running a fleet at 98% of peak capacity means losing a single host pushes arrival rate above service rate, causing latency queues to grow to infinity until pods OOM or time out.
- **Cost**: Cache anonymous storefront responses with **`Vary: Accept-Encoding` only** (stripping session cookies on public `/products/*` and `/categories/*` routes at your Cloudflare/CloudFront edge worker!). Leaving tracking cookies on public catalog requests fragments CDN cache keys per visitor and collapses your edge hit ratio from `92%` down to `<15%`.

## ⚠️ Edge Cases & Gotchas

- **Abandoned Cart Inventory Hoarding**: If moving an item into a shopping cart hard-decrements sellable inventory for 24 hours, a malicious competitor bot can add all `1,000` units of your flagship product to anonymous carts in two seconds, taking your store out of stock without spending a cent. Only reserve inventory upon **entering authenticated payment intent** with a short `5–10 minute` expiry reaper.
- **Decimal & Currency Floating-Point Drift**: Never represent money as `FLOAT` / `DOUBLE` in databases or JSON IEEE-754 floats across services (`0.1 + 0.2 = 0.30000000000000004`). Store prices, tax lines, and ledger totals strictly as **64-bit integer minor units** (e.g., cents/paise alongside ISO-4217 currency code and explicit currency-exponent metadata, since JPY has `0` decimals while KWD has `3`!).
- **PgBouncer Transaction-Mode Session State Leaks**: Under `pool_mode = transaction`, two consecutive SQL statements in the same HTTP request can run on *different* physical PostgreSQL backend connections once `COMMIT` finishes. Never use session-level `SET LOCAL` outside a transaction block, advisory locks held across transactions, or unnamed prepared statements incompatible with transaction multiplexing.
- **Analytics Queries Running on OLTP Primary**: One well-meaning product manager running `SELECT COUNT(DISTINCT user_id) ... GROUP BY ...` across 80 million historical orders on the OLTP primary will evict hot B-tree index pages from `shared_buffers` and spike disk read IOPS, tanking live checkout latency. Route BI and reporting strictly through CDC (`Debezium → Kafka → ClickHouse / BigQuery`).
- **Coupon & Gift-Card Double-Spend Race**: Checking `if coupon.uses_remaining > 0` in application memory before inserting an order allows 50 parallel requests with the same single-use promo code to pass simultaneously (`TOCTOU` race). Enforce coupon redemption atomically in SQL (`UPDATE coupons SET uses_remaining = uses_remaining - 1 WHERE code = $1 AND uses_remaining > 0`) or a serializable ledger constraint.

## 🧠 Spot the Architecture Flaw

An e-commerce company preparing for Black Friday runs **40 checkout application pods** connected directly (no PgBouncer) to a single large **PostgreSQL Primary** (`32 vCPU`, `128 GB RAM`, `max_connections = 500`). Each pod configures its ORM connection pool to `max_pool_size = 15`. During checkout, the handler opens a database transaction (`BEGIN`), locks the SKU row (`SELECT ... FOR UPDATE`), calls an external Fraud + Payment Gateway (`p50 = 180 ms`, `p99 = 2,200 ms`, `timeout = 8,000 ms`), inserts the order row, and commits (`COMMIT`). They expect **600 checkouts/second** during the Black Friday opening burst across 2,000 distinct SKUs.

Calculate why this system collapses within three seconds of launch, and state the exact architectural fix.

<details>
<summary>Check your reasoning</summary>

**Two mathematical limits blow up immediately:**

1. **Guaranteed Connection Exhaustion**: $40 \text{ pods} \times 15 \text{ connections/pod} = \mathbf{600 \text{ total ORM connections}}$, exceeding Postgres `max_connections = 500`! As soon as traffic ramps, the 501st connection fails immediately with `FATAL: sorry, too many clients already`.
2. **Little's Law Transaction Concurrency Collapse**: Even at normal `p50` (`180 ms` external PSP call + `5 ms` SQL = `0.185 s` transaction hold time), sustaining **600 checkouts/s** requires $L = \lambda \times W = 600 \times 0.185 = \mathbf{111}$ active open DB transactions continuously. When the external payment gateway experiences a mild holiday slowdown to `900 ms` average latency, required concurrent DB connections jump to $600 \times 0.905 = \mathbf{543 \text{ active connections}}$—saturating 100% of the pool, stalling every pod on pool checkout timeouts, and holding row locks 5x longer across popular SKUs!

**The Principal Fix**:
1. Place **PgBouncer** (`pool_mode = transaction`, `default_pool_size = 80`) between the 40 pods and PostgreSQL so thousands of app sockets multiplex cleanly onto 80 active Postgres server backends.
2. **Split checkout into two short `<3 ms` DB transactions** separated by the external network call: Transaction 1 atomically decrements/reserves SKU stock and records a `PENDING` payment intent with an `Idempotency-Key` (`3 ms` hold time $\rightarrow$ 600 RPS needs only $600 \times 0.003 = \mathbf{1.8}$ concurrent DB connections!); the pod then calls the Payment PSP with **zero DB connection held**; Transaction 2 marks the order `PAID` and writes the `outbox` fulfillment event (`2 ms` hold time), while a background reaper releases expired `PENDING` reservations if payment abandons.

</details>

**Related lessons** · [Connection pools](/architecture/47-connection-pools) · [Outbox and consumer inbox](/architecture/40-outbox-and-consumer-inbox)
