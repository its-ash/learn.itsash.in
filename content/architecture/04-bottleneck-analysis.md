---
title: "Bottleneck analysis"
description: "Find the first saturated stage."
section: "Foundations"
tags: ["foundations", "gateway", "worker", "database", "reply"]
---

# Bottleneck analysis

💡 **In plain English**: Every request path is a chain of bounded resources, each with the same formula: **parallel slots ÷ hold-duration** = throughput ceiling. The *lowest ceiling* dictates total system throughput. CPU% doesn't tell you which stage is the bottleneck — a `18%` CPU API pod can be fully saturated on DB connection slots while a `95%` CPU pod can have plenty of headroom.

During a Black Friday load test, checkout latency climbs from `120 ms` to `9,400 ms`. An anxious engineer opens the Kubernetes dashboard, sees all 10 API pods idling at **18% CPU and 35% RAM**, and scales the deployment from 10 pods to 30 pods anyway.

Forty seconds later, checkout latency hits **28 seconds** and every single order fails.

Why were the API servers barely using CPU while customers waited in agony, and why did adding *more* servers make throughput collapse? Because CPU was never the bottleneck! Every API thread was parked waiting to borrow one of **16 database connections** held open across a slow external payment HTTP call—and tripling the API pods dumped 3× more contenders onto an already-starved lock and connection queue.

### The Mental Model: A Chain of Serial Bounded Resources

Beginners hunt bottlenecks by looking for 100% CPU graphs and scaling whichever microservice throws timeout exceptions. A Principal Architect works differently:

1. **Model the request path as a chain of bounded stages**: sockets, worker threads, connection multiplexers, row locks, disk IOPS, and third-party rate limits.
2. **Compute each stage's ceiling** with the same formula: `parallel_slots ÷ mean_hold_time`.
3. **Find the lowest ceiling** — it dictates 100% of end-to-end sustained throughput, no matter how idle every other stage looks.

That is exactly why the Black Friday story above confused the dashboard: the API pods showed `18% CPU` because their threads were parked waiting for database slots, and CPU was never the bottleneck.

### Quick Prediction: Doubling Stateless Servers In Front of a Saturated Pool

Test the core rule first: **An order service runs 4 API servers (capable of 500 RPS each = 2,000 RPS total) backed by a database connection pool capped at 8 connections, where each order holds a connection across two `40 ms` operations (`80 ms` total DB hold time per order). If you double the API fleet from 4 servers to 8 servers, how many orders per second can the system complete?**

<details>
<summary>Check your reasoning</summary>

**Still at most `100 orders/second` (or *fewer* under queue contention)!**
- Database pool ceiling = `8 connections ÷ 0.080 seconds per order = 100 orders/second`.
- The 4 API servers already had `2,000 RPS` of compute capacity (`20×` higher than the DB pool ceiling). Doubling API servers to `4,000 RPS` capacity changes the bottleneck ceiling by **0%**, while doubling the number of concurrent callers competing for those 8 connection slots—deepening wait queues and burning caller timeouts faster!

</details>

::scale-bars{title="Pipeline stage capacity: order/s at peak load" bars="NGINX sockets,99.95,200k orders-s|API fleet threads,6.7,1333 orders-s|DB connection pool,4,100 orders-s (bottleneck)|Payment vendor quota,62.5,400 orders-s"}
::

::request-flow{notes="Bound incoming work before allocating a worker.|Check whether each slot is computing or waiting.|Divide connection slots by time held per operation.|Compare completed orders with arrivals to detect a growing queue." actions="Route,Query,Return,Reject" fork="1" branch="Rejected work" reason="Limit exhausted" steps="Gateway/Worker/Database/Reply"}
::

## Production Topology & Component Wiring

To find the first saturated stage in under two minutes during an incident, trace **slot count (`C`)** and **slot hold duration (`T`)** across every boundary in your production topology:

1. **Ingress Gateway (Envoy / NGINX)**
   Holds 1 client file descriptor and 1 upstream socket for the full end-to-end HTTP duration (`T_e2e`). Almost never saturates compute first unless bombarded by fresh uncached RSA TLS handshakes or kernel `conntrack` table exhaustion.
2. **Stateless Application Worker Pool (JVM / Python / Go / Node.js Pods)**
   Holds 1 worker thread (or async coroutine slot) for `T_e2e`. **Crucial distinction**: if a synchronous thread spends `3 ms` executing CPU instructions and `497 ms` blocked reading a network socket, host CPU reads **0.6% utilized** while that thread slot is **100% occupied for 500 ms**!
3. **Database Connection Multiplexer (PgBouncer / ProxySQL)**
   In `transaction` pooling mode, holds 1 physical PostgreSQL backend process **strictly from `BEGIN` to `COMMIT` (`T_tx`)**. Keeping `T_tx` to `5 ms` of pure indexed SQL lets 40 DB connections complete `8,000 TX/s`. Wrapping a `400 ms` external REST call inside `BEGIN ... COMMIT` inflates `T_tx` by **80×** and slashes capacity from `8,000 TX/s` down to **`100 TX/s`**!
4. **Database Logical Contention & Physical I/O (PostgreSQL / MySQL / NVMe)**
   Inside the database engine, requests hit **logical serialization points first** (exclusive row locks `SELECT ... FOR UPDATE` or `UPDATE` on a hot merchant/inventory row where `C = 1`!) before hitting **physical hardware limits** (CPU cores, shared buffer cache misses, WAL `fsync` disk latency, and NVMe random IOPS queues).
5. **External Vendor Quotas & Egress NAT (Stripe / SendGrid / Cloud NAT Gateway)**
   Enforces hard external token-bucket rate limits (e.g., `100 req/s` vendor API quota) or cloud NAT ephemeral port limits (`~64,512` ports per destination IP) that ignore how much hardware you rent inside your cluster.

## Technology Choices & Critical Parameters

Apply Brendan Gregg's **USE Method (Utilization, Saturation, Errors)** to every stage in your topology using these exact operational signals and tuning levers:

| Pipeline Stage | Capacity Ceiling Formula | Exact Telemetry Showing Saturation | Architectural Fix / Parameter Lever |
|---|---|---|---|
| **Envoy / NGINX Proxy** | `worker_processes × worker_connections` FDs | Envoy `upstream_rq_pending_overflow > 0`; Linux `nf_conntrack: table full` | Raise `ulimit -n` & `net.netfilter.nf_conntrack_max`; enable `keepalive` socket reuse; shed overflow with `HTTP 429/503`. |
| **App Worker Pool (Tomcat / Gunicorn / Node)** | `pods × workers_per_pod ÷ T_e2e` | Worker queue depth > 0 while pod CPU < 25%; Node.js `event_loop_lag_ms > 50ms` | Switch blocking I/O pools to async/Virtual Threads; offload CPU-heavy crypto/JSON/PDF off event loops to worker pools. |
| **PgBouncer Transaction Pool** | `default_pool_size ÷ T_transaction` | `SHOW POOLS` reports `cl_waiting > 0` and rising `maxwait` with `sv_active == pool_size` | Move all HTTP/gRPC/Redis calls **outside** `BEGIN...COMMIT`; cap `default_pool_size` to `~(2 × DB_vCPUs) + NVMe_queues` (`32–64`). |
| **PostgreSQL Row & Table Locks** | **`1 ÷ T_locked_tx`** per single hot row! | `pg_stat_activity` shows threads piled on `wait_event_type = 'Lock'` (`tuple` / `transactionid`) | Eliminate hot counter updates from checkout path; shard scarce inventory rows into `16–64` sub-slots or use Redis Lua holds. |
| **NVMe / EBS Storage Engine** | `sustained_IOPS ÷ physical_IOPS_per_tx` | `iostat -xz 1` shows `%util > 90%`, `aqu-sz` spiking, `await` jumping from `0.5ms` to `25ms+` | Add covering indexes (`CREATE INDEX ... INCLUDE (...)`) for Index-Only Scans; raise `shared_buffers` so hot working set stays in RAM. |

### The 5-Minute Incident Bottleneck Triage Checklist

When user latency spikes during an incident, resist guessing or restarting random pods. Walk top-down from the database outward in this exact order:

1. **Check Database Active Waits First (`pg_stat_activity` / Slow Log)**:
   - Are dozens of sessions active on `Lock:tuple` or `Lock:transactionid`? → **Hot-row lock contention or long uncommitted transaction** (`pg_blocking_pids()`).
   - Are sessions waiting on `IO:DataFileRead` or `IO:WALSync`? → **Missing index causing disk scan, working set evicted from RAM, or cloud EBS IOPS/bandwidth cap hit**.
   - Is Postgres totally calm (`< 5` active queries, `< 15%` CPU)? → Move one step upstream!
2. **Check Connection Multiplexer (`PgBouncer SHOW POOLS`)**:
   - Is `sv_active` pinned at `pool_size` with `cl_waiting > 0`? → **Transactions are holding connections too long** (usually external HTTP calls inside `BEGIN...COMMIT` or leaked connections).
3. **Check Application Worker / Event-Loop Saturation**:
   - Are worker threads 100% occupied while pod CPU is `< 20%`? → **Downstream RPC / third-party vendor slowdown** blocking synchronous threads (check outbound span latencies).
   - Is single-core CPU at `100%` or `cfs_throttled` climbing? → **Compute bottleneck, GC thrashing, or tight Kubernetes CPU limit**.
4. **Check Network / Proxy Edge (`Envoy` / `NAT` / `DNS`)**:
   - Are `upstream_cx_connect_timeout` or DNS lookup spans spiking? → **CoreDNS saturation, `nf_conntrack` table full, or outbound NAT ephemeral port exhaustion**.

## Capacity & Sizing Math

### 1. Worked Multi-Stage Pipeline Bottleneck Table

Let us audit a 5-stage e-commerce order pipeline targeting **250 completed orders/second** at peak, calculating the standalone ceiling of every stage:

| Stage | Resource & Parallel Slots (`C`) | Mean Hold Time per Op (`T`) | Ops per Order (`K`) | Stage Ceiling (`C ÷ (T × K)`) | Headroom at 250 Orders/s |
|---|---|---|---|---|---|
| **1. NGINX L7 Proxy** | `32,000` active sockets | `160 ms` (`0.16 s`) | `1` HTTP req | `32,000 ÷ 0.16` = **200,000 orders/s** | `800×` target (0.1% busy) |
| **2. API Fleet (5 JVM pods)** | `5 × 40 = 200` threads | `150 ms` (`0.15 s`) | `1` handler | `200 ÷ 0.15` = **1,333 orders/s** | `5.3×` target (19% busy) |
| **3. PgBouncer Primary Pool** | **`8` DB connections** | `40 ms` (`0.04 s`) | **`2` SQL TXs** | `8 ÷ (0.04 × 2)` = **`100 orders/s`** | **BOTTLENECK (`40%` of target!)** |
| **4. Postgres 16-vCPU + NVMe** | `15,000` random IOPS | — | `8` disk IOPS | `15,000 ÷ 8` = **1,875 orders/s** | `7.5×` target (5% busy) |
| **5. External Payment API** | Vendor rate limit | — | `1` charge RPC | Contractual **`400 orders/s`** | `1.6×` target (becomes #2 limit!) |

**Step-by-Step Engineering Remediation**:
1. **Why Stage 3 Is So Slow (`40 ms × 2 = 80 ms`)**: Tracing reveals the developer opened Transaction 1 (`4 ms` SQL + `36 ms` call to an internal Inventory microservice before `COMMIT`), then opened Transaction 2 (`40 ms` scanning an unindexed `promo_usages(user_email)` column).
2. **Fix 1 + Fix 2 (Zero New Hardware!)**: Move the internal RPC outside Transaction 1 (`40 ms → 4 ms`), add an index on `promo_usages(user_email)` (`40 ms → 3 ms`), combine into 1 transaction (`7 ms` total hold time), and tune PgBouncer `default_pool_size` from `8` to **`32`** (optimal for 16 vCPUs).
3. **New Stage 3 Ceiling**: `32 connections ÷ 0.007 s` = **`4,571 orders/s`** (**45.7× higher throughput** on the exact same database VM!).
4. **Re-Rank the Pipeline**: Now that Stage 3 jumped from `100/s` to `4,571/s`, the overall pipeline ceiling does *not* become `4,571/s`—it immediately advances to **Stage 5 (`400 orders/s` Payment Vendor quota)**, comfortably clearing our `250 orders/s` target while revealing our next future constraint (`400/s` vendor tier upgrade)!

### 2. Universal Scalability Law (Why Contention Causes Retrograde Throughput)

Neil Gunther's **Universal Scalability Law (USL)** explains why pushing concurrency (`N`) past a bottleneck's knee actually **reduces** completed work per second:
`Throughput(N) = N ÷ (1 + α(N - 1) + βN(N - 1))`
- **`α` (Contention / Serialization)**: Waiting in line for a shared mutex, PgBouncer slot, or single hot row (`Amdahl's ceiling = 1/α`).
- **`β` (Coherency / Crosstalk)**: Cache-line invalidations across CPU sockets, lock-manager spin-waits, wake-up thundering herds, and MVCC lock-chain traversals. Whenever **`β > 0`**, increasing concurrency `N` past `N_peak = √((1 - α) / β)` makes throughput **bend downward (retrograde scaling)**:

| Active Concurrent Postgres Backends (`N`) Updating Hot Inventory | Without Coherency Penalty (`β = 0`) | Real Contended Primary (`α = 0.04, β = 0.0015`) | What Operators Observe |
|---|---|---|---|
| **10 connections** | `7.35×` single-thread | **`6.62×` single-thread** | Linear, fast `8 ms` commits |
| **25 connections (`N_peak`)** | `12.75×` single-thread | **`8.74×` (Peak Throughput!)** | Sweet spot for PgBouncer pool cap |
| **100 connections** | `20.16×` single-thread | **`5.02×` (Dropped 43%!)** | Context switches & lock spins burn 95% CPU |
| **400 connections** | `23.58×` single-thread | **`1.56×` (Collapsed 82%!)** | Database appears "frozen" despite 100% CPU |

This math is why **capping PgBouncer at 32–64 active server connections** saves a database under heavy traffic: queuing excess callers cleanly *outside* PostgreSQL in PgBouncer (`β ≈ 0` user-space event loop) keeps PostgreSQL parked right at **`N_peak`**!

## Failure Modes: What Happens When You Skip This

1. **Holding Database Connections Across External Network Calls**
   - **Trigger**: An engineer wraps `BEGIN ... SELECT FOR UPDATE ... callStripeAPI() ... COMMIT` inside a `@Transactional` annotation so *"if Stripe fails, the DB rolls back automatically."*
   - **Exact Cascade**: Stripe normally takes `350 ms`. During a minor payment-network hiccup, Stripe takes `4,500 ms`. All 40 database connections in PgBouncer become pinned waiting on Stripe sockets within **9 milliseconds**. Suddenly, `GET /login`, `GET /profile`, and `GET /orders`—which don't even call Stripe!—all fail with `PgBouncer pool timeout` because zero database connections remain available anywhere in the app.
   - **Architectural Fix**: Ban external network I/O inside SQL transactions via code review and linters; use an explicit **two-phase reservation state machine (`PENDING` → external call with idempotency key → `CONFIRMED` / async expiry reaper)** so each SQL transaction finishes in `< 8 ms`.

2. **Single Hot-Row Lock Starvation Taking Down Unrelated Tenants**
   - **Trigger**: Every API write updates a global or tenant-level summary row synchronously (`UPDATE merchants SET lifetime_revenue = lifetime_revenue + $1, updated_at = now() WHERE id = 99`). One big merchant runs a TV commercial driving `600 orders/s`.
   - **Exact Cascade**: Row `id = 99` has `C = 1` exclusive lock slot. If each transaction takes `10 ms` to fsync WAL, row `99` maxes out at **`100 orders/s`**. The extra `500 orders/s` queue up inside Postgres waiting on `Lock:tuple`, quickly occupying **all 50 connections in the shared PgBouncer pool**—starving 10,000 small merchants whose rows aren't even contended!
   - **Architectural Fix**: Never maintain real-time aggregates via synchronous `UPDATE` on hot OLTP rows; append immutable ledger/order rows (`INSERT` has zero cross-row lock contention!) and roll up merchant totals asynchronously via Kafka/Flink or periodic incremental SQL batches—plus enforce per-tenant rate limits so one noisy tenant cannot claim 100% of connection slots.

3. **Missing Bulkheads Between Admin Batch Queries and User OLTP**
   - **Trigger**: Background analytics cron jobs, customer-support search tools, and live buyer checkout all connect through the exact same PgBouncer pool to the Primary database.
   - **Exact Cascade**: At the top of every hour, 12 scheduled reporting workers fire unindexed `GROUP BY` scans that saturate NVMe read IOPS and pin 12 primary connections for 45 seconds, quadrupling WAL commit latency and causing buyer checkouts to breach their SLA every hour on the hour.
   - **Architectural Fix**: Wire **strict physical bulkheads**: point reporting, analytics, and admin search exclusively at a **dedicated Read Replica** through an isolated PgBouncer pool (`pool_size = 8`, `statement_timeout = 10s`) so runaway reports can never touch the Primary's connections, buffer cache, or WAL disk.

4. **Unordered Multi-Row Lock Acquisition Causing Deadlock Storms**
   - **Trigger**: Concurrent wallet-transfer or multi-SKU cart checkouts lock rows in caller-supplied array order: Request 1 locks `sku_A` then requests `sku_B`, while Request 2 locks `sku_B` then requests `sku_A` inside `BEGIN ... COMMIT`.
   - **Exact Cascade**: Under light load (`5 RPS`), collisions are rare. Under flash-sale peak (`800 RPS`), dozens of circular lock cycles form every second! PostgreSQL's `deadlock_timeout` waits a full **`1,000 ms`** before detecting each cycle and aborting one transaction—pinning scarce PgBouncer slots for 1 second per deadlock and collapsing throughput by 10×!
   - **Architectural Fix**: Always **sort all target primary keys lexicographically/numerically (`ORDER BY sku_id ASC`) before acquiring locks** (`SELECT ... FROM inventory WHERE sku_id = ANY($sorted_ids) ORDER BY sku_id FOR UPDATE`), making circular wait cycles mathematically impossible!

## 💡 Tips & Tricks

- **Debug**: Follow the **Low-CPU Triage Rule**: high latency + **high CPU (>80%)** means compute saturation, missing SQL indexes (buffer-cache CPU scans), regex backtracking, or GC thrashing; high latency + **low CPU (<25%)** *always* means **blocked wait slots** (connection pool exhaustion, row/table locks, thread-pool starvation, DNS timeouts, or throttled cloud disk IOPS).
- **Sizing**: Calculate optimal PostgreSQL active pool size starting around **`(2 × vCPU_cores)` to `(3 × vCPU_cores)`** on modern NVMe SSDs (e.g., `32–48` active connections on a 16-vCPU primary) and verify `N_peak` with load testing—never set `default_pool_size = 500` on a 16-core DB.
- **Performance**: Eliminate single-row hot spots on flash-sale inventory (`sku = 'PS6'`) by **sharding the counter across `K = 16` rows** (`(sku, bucket_0..15)` holding `1/16th` of stock each); hashing buyers across 16 buckets multiplies row-lock throughput from `150/s` to **`2,400/s`** inside standard ACID SQL!
- **Observability**: Emit two separate span timers around every pooled resource—**`acquire_wait_ms`** and **`active_use_ms`**. When `acquire_wait_ms` jumps from `0.2 ms` to `800 ms` while `active_use_ms` stays `5 ms`, you know instantly the pool is starved (either undersized or leaked/held by another slow endpoint).

## ⚠️ Edge Cases & Gotchas

- **Multi-Core Host Masking a 100% Pegged Single Thread**: A single-threaded Redis instance, Node.js worker, or Python GIL process running on a **16-vCPU VM** maxes out at **6.25% total VM CPU** (`1 ÷ 16 cores`)! Cloud VM CPU alerts set at `> 75%` never fire while Redis is 100% bottlenecked dropping commands—always alert on **per-process / busiest-core saturation**.
- **Linux CFS Container CPU Throttling Illusion**: A Java service with 16 threads assigned a Kubernetes limit of `cpu: 1000m` (`100 ms` CPU time per `100 ms` wall period) can burn all `100 ms` across 16 threads in just **`6.25 ms` of wall time**, then get frozen by the Linux kernel scheduler for the remaining **`93.75 ms`**! Average CPU reads `55%` while `p99` suffers `94 ms` stalls—monitor `container_cpu_cfs_throttled_periods_total`.
- **Cloud Outbound NAT Port Exhaustion**: An API tier making 2,500 outbound HTTPS calls/sec to a single partner IP *without* HTTP connection keepalive opens 2,500 fresh TCP connections/sec; because closed sockets linger in `TIME_WAIT` for `60 seconds` and a single NAT IP has `~64,000` ports per destination `(IP, port)`, the NAT gateway silently drops outbound packets at **`~1,066 RPS`** (`64,000 ÷ 60 s`) while every pod looks completely idle!
- **DDL Migration Lock Queue Pile-Up**: Running `ALTER TABLE orders ADD COLUMN ...` in PostgreSQL requests a brief `ACCESS EXCLUSIVE` lock. If one 30-second reporting `SELECT` is currently reading `orders`, `ALTER TABLE` queues behind it—and **every single `SELECT` and `INSERT` arriving on `orders` queues behind `ALTER TABLE`**, freezing the entire site for 30 seconds! Always prefix online DDL with `SET lock_timeout = '100ms'` and retry in a loop.

## 🧠 Spot the Architecture Flaw

A food-delivery checkout service runs across **12 stateless Go pods** (handling up to `20,000` concurrent goroutines effortlessly). Every incoming `POST /orders` executes this exact transaction sequence through **PgBouncer (`default_pool_size = 30`, `pool_mode = transaction`)** into a **16-vCPU NVMe PostgreSQL Primary**:

1. `BEGIN`
2. `INSERT INTO orders (...)` (`2 ms`)
3. `UPDATE restaurants SET order_count = order_count + 1 WHERE id = $restaurant_id` (`2 ms` SQL execution)
4. Call internal `DeliveryRouting` gRPC microservice to compute promised courier ETA (`86 ms` mean latency) and `UPDATE orders SET promised_eta = $eta WHERE id = $order_id` (`2 ms`)
5. `COMMIT` (`4 ms` WAL fsync)

On Friday night, a nationwide `$1 Burger` campaign drives **250 orders/second** to **one viral chain record (`restaurant_id = 500`)**, while **150 orders/second** arrive across 2,000 neighborhood pizza and Thai restaurants (**400 orders/second total**).

Calculate **(1) the global PgBouncer pool ceiling**, **(2) the single-row lock ceiling on `restaurant_id = 500`**, and explain why **neighborhood sushi orders completely fail too** while Go pods and Postgres CPU sit below 10%!

<details>
<summary>Check your reasoning</summary>

1. **Global PgBouncer Ceiling Breaks First at `312.5 orders/s` (Below `400/s` Demand)**:
   - Because the `86 ms` gRPC call happens **inside `BEGIN ... COMMIT`**, every order holds one of PgBouncer's `30` physical Postgres connections for `2 + 2 + 86 + 2 + 4 = 96 ms (0.096 s)`.
   - Global pool ceiling = `30 connections ÷ 0.096 s` = **`312.5 orders/second`** max across the entire company (already short of the `400 orders/s` Friday load!).

2. **Single-Row Lock Ceiling on `restaurant_id = 500` Collapses to `10.6 orders/s`!**:
   - Step 3 (`UPDATE restaurants SET order_count = order_count + 1 WHERE id = 500`) grabs an **exclusive row lock (`C = 1`)** on row `500` and **holds that lock across the `86 ms` gRPC call** until `COMMIT` finishes `94 ms` later (`2 + 86 + 2 + 4 = 94 ms`)!
   - Maximum possible throughput for `restaurant_id = 500` = `1 lock ÷ 0.094 s` = **`10.6 orders/second`** (against **`250 orders/s`** arriving!).

3. **Why Unrelated Neighborhood Sushi Orders Die Too (Cross-Tenant Pool Starvation)**:
   - Within `120 milliseconds`, 29 concurrent burger buyers enter `BEGIN`, hit Step 3, and block on Postgres row lock `id = 500`—**pinning 29 of the 30 global PgBouncer server connections while asleep on a lock wait**!
   - With `0` free PgBouncer connections left, orders for completely uncontended neighborhood sushi restaurants wait endlessly in PgBouncer's `cl_waiting` queue and time out! Total platform throughput crashes from `400/s` down to **`~11 orders/s`**, while Go CPU is 4% and Postgres 16-core CPU is 2%!

**The Principal Architect Fix**:
1. **Move the `86 ms` gRPC ETA call BEFORE `BEGIN`**: Transaction hold time drops from `96 ms` down to **`8 ms`** (`2 + 2 + 4 ms`), immediately lifting PgBouncer's 30-connection ceiling from `312/s` to **`3,750 orders/second`** (**12× gain**).
2. **Delete Step 3 (`UPDATE restaurants SET order_count = ...`) from the checkout hot path**: Never serialize orders on a vanity counter row! Compute restaurant order totals asynchronously from the `orders` stream/CDC or a periodic rollup (or shard high-volume counters across 32 buckets), completely eliminating the `C = 1` row lock so `restaurant_id = 500` easily sustains `1,000+ orders/s` alongside every neighborhood shop.

</details>
