---
title: "Single deployable applications"
description: "Start with the simplest reliable transaction boundary."
section: "Architecture patterns"
tags: ["architecture patterns", "http", "application", "transaction", "orders"]
---

# Single deployable applications

💡 **In plain English**: A “single deployable” is not a single server. It's a single build artifact deployed N× as stateless pods that share one authoritative database. In production you run 12 to 50 pods for redundancy and rolling deploys, but each pod contains the *whole* business — catalogs, inventory, checkout, shipping modules in one process.

Imagine two engineers launching a direct-to-consumer store ahead of a seasonal drop. Every checkout must reserve inventory, create an order record, lock in the buyer's shipping address, and append a financial audit entry. Either all four records land safely on disk together, or none of them exist.

Beginners often equate "modern architecture" with splitting those four responsibilities into four separate network services on day one. Under real load, that premature split replaces fast in-memory function calls and single-node ACID guarantees with partial network failures, distributed lock contention, and orphaned reservations. A Principal Architect starts with a **single deployable application**—one versioned artifact deployed as multiple stateless replicas behind a load balancer, sharing one authoritative relational transaction boundary—until organizational scale or asymmetric hardware bottlenecks prove otherwise.

::request-flow{notes="Accept one checkout intent with a stable identifier.|Validate the basket and calculate the required stock.|Reserve and create the order together or roll both changes back.|Return success only after the order is durable." actions="Receive,Begin,Commit,Audit" fork="2" branch="Audit rows" reason="Commit both changes" steps="HTTP/Application/Transaction/Orders"}
::

::scale-bars{title="Checkout budget share inside the 7.5 ms window" bars="Edge and pre-tx,20,1.5 ms|Pool checkout and stock guard,33,2.5 ms,rollbacks free locks here|Order and audit inserts,24,1.8 ms|Quorum WAL flush,23,1.7 ms,includes 1.2 ms AZ-2 ack"}
::

<details>
<summary>Check your reasoning: Does a single deployable application require running on a single server?</summary>

No. "Single deployable" describes the **build and release unit**, not the machine count. In production, you run 4 to 50+ identical stateless replicas of that single binary across multiple availability zones behind an L7 load balancer. Any instance can die mid-flight without service downtime because all durable state lives externally in PostgreSQL and Redis.

</details>

## Production Topology & Component Wiring

A production-ready single deployable system eliminates single points of failure without introducing microservice sprawl. Every hop has a strict operational contract:

1. **Client → Edge DNS & CDN (Cloudflare)**
   - Terminates TLS 1.3 at the edge, caches static assets (`/assets/*`, product imagery), blocks volumetric L7 floods, and forwards dynamic `POST /api/checkout` calls over persistent HTTP/2 origin connections.
2. **CDN → L7 Reverse Proxy Fleet (NGINX / Envoy across 2+ AZs)**
   - Enforces request body size limits (`client_max_body_size 64k`), injects a W3C `traceparent` correlation ID, and load-balances via least-outstanding-requests across healthy app instances over an upstream TCP keepalive pool.
3. **Reverse Proxy → Stateless Application Pool (12 Replicas across 3 AZs)**
   - Each replica runs the exact same compiled artifact containing Catalog, Inventory, Checkout, and Shipping modules inside one OS process.
   - Replicas store **zero local state**: no sticky memory sessions and no local disk uploads. Session tokens live in Redis (or short-lived signed cookies).
4. **Application Pool → Connection Multiplexer (PgBouncer)**
   - Operates in **transaction pooling** mode (`pool_mode = transaction`), mapping hundreds of concurrent application worker threads onto a small, cache-friendly pool of physical PostgreSQL backend processes.
   - Holds a database connection *only* for the `5–8 ms` duration of `BEGIN ... COMMIT`, returning it to the pool the microsecond the transaction finishes.
5. **PgBouncer → Primary PostgreSQL + Standby Replicas**
   - **Primary Node (AZ-1)**: Executes all mutating transactions (`BEGIN` → atomic conditional stock decrement → insert order → insert address snapshot → insert audit row → `COMMIT`).
   - **Synchronous Standby (AZ-2)**: Acknowledges Write-Ahead Log (WAL) disk flush before Primary returns `COMMIT` success, guaranteeing zero lost paid orders (`RPO = 0`) if AZ-1 suffers a power failure.
   - **Async Read Replicas (AZ-2, AZ-3)**: Serve read-only catalog queries and order history pages where `20–80 ms` of physical WAL streaming lag is acceptable.
6. **Out-of-Band Background Workers (Same Artifact, Worker Entrypoint)**
   - Runs `app --mode=worker` pods polling a transactional outbox table (`FOR UPDATE SKIP LOCKED`) or Redis queue to send confirmation emails, webhooks, and invoice PDFs completely outside the checkout database transaction.

### Step-by-Step Checkout Transaction Lifecycle

When a buyer clicks **Pay**, trace what happens inside the `7.5 ms` critical window:

| Phase & Elapsed Time | Active Component | Exact Operation & Lock Scope | Failure Rollback Guarantee |
|---|---|---|---|
| **1. Edge & Pre-Tx (`0.0 – 1.5 ms`)** | NGINX → App Replica | Validate JSON schema, check Redis session token, sort basket SKUs lexicographically (`SKU-101`, `SKU-204`) in RAM. | Reject `400`/`401` with `0` database connections touched. |
| **2. Pool Checkout & Stock Guard (`1.5 – 4.0 ms`)** | App → PgBouncer → Primary | `BEGIN`; execute batched atomic decrement `WHERE available_qty >= requested_qty` in sorted SKU order. | If fewer rows return than basket count, immediate `ROLLBACK` releases row locks in `< 2.5 ms`. |
| **3. Order & Audit Insert (`4.0 – 5.8 ms`)** | Primary PostgreSQL | Insert `orders` (enforcing `UNIQUE (buyer_id, idempotency_key)`), `order_items`, shipping snapshot, and `outbox_events` row. | Duplicate retry hits unique index and returns existing committed receipt cleanly. |
| **4. Quorum WAL Flush (`5.8 – 7.5 ms`)** | Primary → AZ-2 Sync Standby | Flush WAL to Primary NVMe + await `~1.2 ms` AZ-2 standby disk ACK; release PgBouncer server slot; return HTTP `201`. | Zero committed-order data loss (`RPO = 0`) even if AZ-1 loses power `1 ms` later. |

### Zero-Downtime Rolling Deployment & Migration Protocol

Shipping one binary across 12 replicas without dropping a single in-flight checkout requires coordinating Kubernetes, Envoy, and PostgreSQL:

1. **Expand-Only Schema First**: Run backward-compatible migrations (adding nullable columns or `CREATE INDEX CONCURRENTLY`) *before* rolling application pods so both `v1.4` and `v1.5` binaries run safely against the live schema simultaneously.
2. **Endpoint Removal & PreStop Drain**: When Kubernetes terminates a `v1.4` pod, Envoy removes its IP from active load-balancing endpoints, while a `preStop` sleep (`5 seconds`) lets races in kube-proxy/EDS propagation settle before the app process stops accepting new sockets.
3. **Graceful In-Flight Transaction Drain (`SIGTERM`)**: The app process stops listening for new requests, finishes every active `7.5 ms` checkout transaction well inside `terminationGracePeriodSeconds: 30`, closes its PgBouncer client sockets cleanly, and exits with code `0`.

## Technology Choices & Critical Parameters

Even a clean single deployable application collapses under burst traffic if timeouts, pool sizes, and lock limits stay at factory defaults:

| Layer & Technology | Critical Parameter | Production Setting | What Happens at the Limit / Why It Matters |
|---|---|---|---|
| **NGINX Reverse Proxy** | `keepalive` (upstream) | `128` idle sockets per worker | Without upstream keepalive, every HTTP request opens a new internal TCP connection, exhausting ephemeral ports (`TIME_WAIT`) above `~1,500 RPS`. |
| **NGINX Reverse Proxy** | `proxy_read_timeout` | `5s` checkout, `15s` max | Prevents stalled app threads from pinning NGINX `worker_connections` indefinitely during downstream slowdowns. |
| **PgBouncer** | `pool_mode` & `default_pool_size` | `transaction`, `60` server connections | Multiplexes `1,000+` app sockets onto `60` Postgres backends so L3 CPU caches stay hot instead of thrashing OS context switches. |
| **PgBouncer** | `query_wait_timeout` | `1500ms` | Fails fast with HTTP 503 during acute saturation rather than queueing stale requests for 60 seconds after users already closed their browser. |
| **PostgreSQL 17 Primary** | `max_connections` | `150` (poolers + replication + admin) | Raising Postgres directly to `1,500` connections wastes `~15 GB` RAM on idle backend state and cripples throughput via `ProcArrayLock` contention. |
| **PostgreSQL 17 Primary** | `lock_timeout` & `statement_timeout` | `1500ms` lock, `4000ms` statement | Aborts blocked row waiters quickly so one contended flash-sale SKU cannot pile up all `60` pool connections behind a stalled lock holder. |
| **PostgreSQL 17 Primary** | `synchronous_commit` | `on` (`ANY 1 (az2_standby, az3_standby)`) | Quorum sync replication guarantees `RPO = 0` across AZ failure without blocking writes if one of two standbys restarts for patching. |
| **PostgreSQL 17 Primary** | Isolation Level | `READ COMMITTED` + atomic `WHERE stock >= qty` | Avoids `SERIALIZABLE` serialization-failure retry storms on hot SKUs while preventing negative stock via row-level write locks. |
| **Redis 7 (Sessions)** | `maxmemory-policy` | `volatile-lru` + mandatory TTLs | Evicts oldest expiring sessions gracefully under memory pressure while refusing to drop non-TTL operational keys silently. |

## Capacity & Sizing Math

Let us size a single deployable e-commerce platform for a high-demand product launch serving **250,000 active buyers in a 15-minute window** (`900 seconds`):

### 1. Request Rate (RPS) Breakdown
- **Catalog & Cart Reads**: `250,000 buyers × 8 page loads / 900 s = 2,222 read RPS`.
  - CDN + Redis cache hit ratio of `80%` absorbs `1,777 RPS`, leaving **`445 read QPS`** distributed across 2 Async Read Replicas (`223 QPS` per replica).
- **Checkout Mutations**: `18,000 completed orders / 900 s = 20 sustained write RPS`, spiking **`6×`** in the opening 90 seconds to **`120 checkout write RPS`**.

### 2. Database Concurrency Budget (Little's Law: `L = λ × W`)
- Active transaction hold time `W`: `6.0 ms` local SQL execution + `1.5 ms` cross-AZ quorum WAL flush = **`7.5 ms` (`0.0075 s`)**.
- Average concurrent Primary Postgres backends at peak:
  - `120 write RPS × 0.0075 s =` **`0.90` active database connections**!
- Even during a severe **`10×` latency degradation** (`75 ms` per transaction due to hot-row contention on a single limited-edition sneaker SKU), active concurrency only reaches `120 × 0.075 =` **`9.0` connections**—using just `15%` of PgBouncer's `60`-connection write pool!

### 3. Application Fleet CPU & RAM
- Per replica memory: `350 MB` base runtime RSS + (`50` max concurrent requests × `2 MB` heap/buffers) = **`450 MB` working set**.
- Per 4-vCPU replica throughput at `55%` safe CPU target: **`350 mixed RPS`**.
- Fleet count with `1.5×` burst headroom + full single-AZ loss survival:
  - `(2,222 RPS × 1.5) / 350 RPS = 9.5` → provision **12 replicas (`4` per AZ × `3` AZs)** on `4 vCPU / 4 GB RAM` nodes (`48 vCPUs` total).

### 4. Storage, IOPS & WAL Bandwidth
- Per checkout disk footprint: `1.2 KB` order row + `600 B` line items + `300 B` audit/outbox row + B-tree index updates + post-checkpoint full-page writes ≈ **`8 KB` WAL generated per order**.
- Peak WAL write throughput: `120 orders/s × 8 KB =` **`960 KB/s` (`7.7 Mbps` cross-AZ replication bandwidth)** and `< 1,000 write IOPS`.
- Annual relational growth (`15,000 orders/day` average): `5.475M orders/yr × 3 KB (with indexes + 1.25× MVCC fillfactor) =` **`16.4 GB/year`**—comfortably cached 100% in RAM on a single **`db.r7g.xlarge` (`4 vCPU, 32 GB RAM, 12,000 GP3 IOPS`)**!

### 5. Redis Session Cluster Sizing
- `500,000` active sessions/carts × (`400 B` JSON payload + `80 B` Redis dict-entry, SDS header, and jemalloc allocator overhead) = **`240 MB` raw memory**.
- Applying `1.3×` allocator fragmentation and `2.0×` Copy-on-Write (`fork()`) headroom for `BGSAVE` / replica resync: `240 MB × 1.3 × 2.0 =` **`624 MB`** → deploy **two `2 GB` Redis nodes** (Primary + Multi-AZ Replica).

### End-to-End Capacity Scorecard

| Infrastructure Tier | Provisioned Hardware | Peak Flash-Sale Utilization | Headroom Ceiling Before Scaling Action |
|---|---|---|---|
| **App Replicas** | `12 × 4 vCPU / 4 GB RAM` (3 AZs) | `42%` CPU, `450 MB` RAM | `~4,200 RPS` (autoscale horizontally to 24 pods) |
| **PgBouncer Pooler** | `2 × 2 vCPU / 2 GB RAM` (HA pair) | `0.9` avg (`9` degraded) of `60` conns | `~8,000 TPS` per pooler instance |
| **PostgreSQL Primary** | `db.r7g.xlarge` (`4 vCPU, 32 GB, 12k IOPS`) | `< 15%` CPU, `960 KB/s` WAL, `< 1k` IOPS | `~2,500 write TPS` (vertical upgrade to `r7g.4xlarge` → `10k+ TPS`) |
| **PostgreSQL Read Replicas** | `2 × db.r7g.large` (`2 vCPU, 16 GB`) | `223 QPS` each (`< 12%` CPU) | `~12,000 read QPS` per replica |
| **Redis Session Store** | `2 × 2 GB` Primary + AZ Replica | `624 MB` peak during `BGSAVE` CoW | `~60,000 ops/sec` |

## Failure Modes: What Happens When You Skip This

### 1. External Network I/O Inside `BEGIN ... COMMIT` (Total Pool Starvation)
- **Trigger**: An engineer calls Stripe's PaymentIntent API or a shipping carrier rate webhook (`350 ms` normal, `8,000 ms` during vendor brownout) *inside* the open PostgreSQL checkout transaction after locking the inventory row.
- **Exact Cascade**: At `120 checkout RPS`, holding transactions open for `8.0 seconds` requires `120 × 8.0 = 960` concurrent Postgres connections. PgBouncer's `60`-connection write pool hits 100% saturation in **`500 milliseconds`**. Every subsequent checkout, cart save, and account update blocks on `query_wait_timeout` and fails with HTTP `503`, even though PostgreSQL CPU sits idle at `3%`.
- **Architectural Fix**: Ban external network calls inside database transactions. Authorize payment *before* `BEGIN` (capturing asynchronously via outbox) or persist a `PENDING_PAYMENT` reservation in a `5 ms` transaction, call the external vendor with zero DB connection held, and finalize in a second `3 ms` transaction.

### 2. Unsorted Multi-SKU Basket Deadlock
- **Trigger**: Buyer A checks out basket `[SKU-A, SKU-B]` while Buyer B simultaneously checks out `[SKU-B, SKU-A]`. The application loops over cart items in user-added order, executing `UPDATE inventory SET stock = stock - $qty WHERE sku = $sku`.
- **Exact Cascade**: Transaction 1 holds an exclusive row lock on `SKU-A` and blocks waiting for `SKU-B`; Transaction 2 holds `SKU-B` and blocks waiting for `SKU-A`. Neither can advance until PostgreSQL's `deadlock_timeout` (`1000 ms`) wakes the deadlock detector, aborts one buyer with SQLSTATE `40P01`, and stalls every third buyer queued behind either popular SKU for a full second.
- **Architectural Fix**: Sort all SKU identifiers deterministically (`ORDER BY sku ASC`) in application memory before issuing a single batched `UPDATE ... FROM unnest(...)` statement, enforcing a global directed acyclic lock order where cycles are mathematically impossible.

### 3. Autoscaling Pods Directly Against Postgres Without PgBouncer
- **Trigger**: Kubernetes Horizontal Pod Autoscaler scales the single deployable from `12` pods to `32` pods during a marketing push. Each pod boots with a default ORM pool of `25` connections (`32 × 25 = 800` connections) pointed directly at PostgreSQL (`max_connections = 200`).
- **Exact Cascade**: Pods `9` through `32` fail boot readiness probes with `FATAL: sorry, too many clients already`. Background worker pods also lose their connections and enter `CrashLoopBackOff`, pinning 100% of user traffic onto the first `8` pods until they OOM-crash in a cascading blackout.
- **Architectural Fix**: Route all application pods through **PgBouncer** (`max_client_conn = 4000`, `default_pool_size = 60`), decoupling application pod count completely from PostgreSQL backend process count.

### 4. Non-Idempotent Retries Creating Duplicate Orders & Double Charges
- **Trigger**: Primary PostgreSQL commits Order `#90412`, but the app pod suffers a node spot-eviction `1 ms` before writing the HTTP `201` socket response. Envoy or the iOS app automatically retries `POST /api/checkout`.
- **Exact Cascade**: Replica #7 receives the retry, sees sufficient stock, decrements a second unit of inventory, and creates duplicate Order `#90413` for the same customer.
- **Architectural Fix**: Generate a client-side `Idempotency-Key` UUID per checkout attempt, store it in a `UNIQUE (buyer_id, idempotency_key)` column on `orders` inside the same ACID transaction, and return the cached HTTP `201` receipt on conflict (`ON CONFLICT DO NOTHING` + read existing order).

## 💡 Tips & Tricks

- **Operations**: Ship your web API, async job worker, and DB migration runner inside **one identical Docker image**, differentiated solely by command flags (`--role=http`, `--role=worker`). You eliminate producer/consumer serialization version skew across deploys.
- **Sizing**: Benchmark vertical database headroom before splitting services: a single `16-vCPU / 64 GB RAM` PostgreSQL node on NVMe easily sustains **`5,000+` ACID write TPS and `35,000+` read QPS** when transactions stay under `5 ms`.
- **Latency**: Configure AZ-aware routing in Envoy so HTTP requests arriving in `us-east-1a` prefer app replicas in `us-east-1a` when Primary Postgres lives in `us-east-1a`, dropping SQL round-trip latency from `1.2 ms` cross-AZ to `0.15 ms` intra-AZ.
- **Bulkheads**: Even inside a single deployable binary, configure **two separate database pool handles** in code: a read-write pool pointing to Primary PgBouncer (`checkout`, `account-mutations`) and a read-only pool pointing to Replica PgBouncer (`catalog`, `search`, `order-history`).
- **Modular Discipline**: Structure internal directories by business domain (`catalog/`, `inventory/`, `orders/`) with strict interface boundaries right now (see [Modular monolith vs distributed monolith](/architecture/08-modular-monolith-vs-distributed-monolith)) so today's fast monolith never decays into untestable SQL spaghetti.
- **Cost Efficiency**: Running 12 stateless 4-vCPU pods + 1 Multi-AZ RDS cluster + 2 GB Redis costs roughly `$1,400/month` with zero internal service-mesh sidecar tax or cross-AZ East-West microservice RPC charges.

## ⚠️ Edge Cases & Gotchas

- **Deadlock Risk**: Foreign-key references in PostgreSQL take `FOR KEY SHARE` locks on referenced parent rows. If `orders` has a foreign key to `promotions(id)` *and* checkout simultaneously runs `UPDATE promotions SET uses_count = uses_count + 1 WHERE id = $1`, concurrent checkouts contend heavily on the parent row lock; track high-frequency redemption counts via atomic delta rows or Redis + async flush.
- **Replica Lag Ghost 404s**: Redirecting a buyer immediately after `POST /checkout` (`201 Created`) to `GET /orders/90412` served by an Async Read Replica (`40 ms` WAL apply lag) triggers frightening `404 Not Found` errors. Pin `GET` requests for the buyer's own newly mutated resource to the Primary DB (or set a `read_primary_until` cookie for `3 seconds` after any mutation).
- **Memory Overhead**: Embedding memory-spiking tasks like headless Chromium PDF rendering or 20-megapixel image resizing inside web worker processes triggers sudden `600 MB` RSS jumps and Linux OOM-kills that drop 50 sibling HTTP requests on that pod. Extract asymmetric media workloads early ([Microservices and extraction](/architecture/09-microservices-and-extraction)).
- **Failover Trap**: Running `ALTER TABLE orders ADD COLUMN ...` without `lock_timeout` queues behind one long analytical query and acquires an `ACCESS EXCLUSIVE` lock queue that blocks **100% of `SELECT` and `INSERT` queries** across the entire monolith. Always prefix migrations with `SET lock_timeout = '2s'` ([Schema migration without downtime](/architecture/53-schema-migration-without-downtime)).
- **Prepared Statement Clash in PgBouncer**: Enabling client-side named prepared statements against older PgBouncer `transaction` pools without `max_prepared_statements` enabled throws `prepared statement "stmt_1" already exists` errors when backends rotate across clients. Use PgBouncer `1.21+` with `max_prepared_statements = 200` or protocol-level simple execution.
- **Long-Lived Idle-in-Transaction Leaks**: A panic or forgotten `defer tx.Rollback()` leaves a connection stuck in `idle in transaction`, pinning MVCC `xmin` vacuum cleanup and holding row locks forever. Always set PostgreSQL `idle_in_transaction_session_timeout = '5s'`.

## 🧠 Spot the Architecture Flaw

A team runs a single-deployable store across **20 Kubernetes pods**. Each pod maintains a direct ORM connection pool (`max_pool_size = 15` → `300` max fleet connections) to a Primary PostgreSQL instance (`max_connections = 400`). Under normal conditions, `POST /checkout` takes `12 ms` (`4 ms` SQL + `8 ms` calling an external fraud-scoring HTTP API **inside** `BEGIN ... COMMIT`).

During a flash sale, checkout traffic hits **80 RPS**, while catalog browsing hits **1,800 RPS** on the same pods. Suddenly, the external fraud vendor suffers a brownout: its p50 response latency climbs from `8 ms` to **`3.5 seconds`** (with a `10s` HTTP client timeout).

What breaks first, how many seconds does it take to collapse, and why do catalog browsers also see HTTP 500/503 errors?

<details>
<summary>Check your reasoning</summary>

1. **The Saturation Math**:
   - Fleet ORM connection ceiling: `20 pods × 15 connections = 300 total connections` (below Postgres's `400` cap, so Postgres never rejects a socket!).
   - Because the `3.5s` external HTTP fraud check executes **inside** `BEGIN ... COMMIT`, transaction hold time jumps from `0.012 s` to **`3.504 s`**.
   - By Little's Law, `80 checkout RPS × 3.504 s = 280.3 concurrent connections` on average—and with arrival jitter plus p99 calls hanging up to `10s`, all **300 ORM pool slots saturate completely in `300 / 80 ≈ 3.75 seconds`**!
2. **Why Catalog Browsing Collapses Too**:
   - Because every endpoint in the single deployable shares the same 15-connection per-pod ORM pool, `GET /products` requests arriving at `1,800 RPS` cannot check out a connection to read catalog rows—taking down **100% of the website** within 4 seconds while Primary PostgreSQL CPU sits below `5%`!
3. **The Architectural Fix**:
   - Move the external fraud HTTP call **outside and before** `BEGIN` (with an `800 ms` circuit-breaker timeout), dropping DB transaction hold time back to `4 ms` (`80 RPS × 0.004 s = 0.32 active DB connections`!).
   - Split the application's database handles into an isolated **Write Pool** (via Primary PgBouncer) and **Read Pool** (routed to Read Replicas) so a checkout write slowdown can never starve catalog browsing.

</details>
