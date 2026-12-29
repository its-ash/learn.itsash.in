---
title: "Latency and throughput"
description: "Separate response time from completed work."
section: "Foundations"
tags: ["foundations", "arrival", "wait", "service", "response"]
---

# Latency and throughput

An internal operations dashboard displays a reassuring green badge: **Average API Response Time: 100 ms**.

Yet every morning at the 9:00 AM shift change, customer support agents stare at frozen browser tabs for eight seconds, click refresh out of frustration, and escalate an urgent ticket saying the dashboard is unusable. How can a system report a crisp 100 ms average while real humans experience eight-second stalls?

💡 **In plain English**: Average latency is a lie. A 95-weight mix of fast cache hits hides a slow tail of expensive queries. Latency is what the *slowest 1% of users* feel, not what the average spreadsheet says. This chapter teaches you to decompose latency into queueing (waiting for a worker) vs. serving (actually doing the work), and to size worker pools from concurrency math instead of vibes.

- First, 95% of incoming requests are lightweight `8 ms` session and badge cache hits, mathematically masking the 5% of multi-table search queries stuck taking `1,900 ms`.
- Second, requests that crossed the `10,000 ms` NGINX gateway timeout threw `504` errors and were quietly **excluded from the "successful request latency" chart** altogether!

Beginners treat latency and throughput as interchangeable words for "fast," and rely on arithmetic averages (`AVG`) that erase tail pain. A Principal Architect separates **latency** (elapsed wall-clock duration of one operation, decomposed strictly into **queue wait time + service execution time**) from **throughput** (completed useful operations per second), measures user experience with **tail percentiles (`p50`, `p95`, `p99`, `p99.9`)**, and uses **Little's Law** to connect arrival rate, response time, and bounded concurrency.

### Quick Prediction: Can P99 Replace the Mean in Little's Law?

Before tracing the request pipeline, check a subtle trap: **If your system handles 500 RPS with a `200 ms` mean response time and an `800 ms` p99 response time, Little's Law (`L = λ × W`) says average concurrency is `500 × 0.2 = 100`. Can you plug `p99` (`0.8 s`) into Little's Law to find "average p99 concurrency," and which number should actually size your hard thread-pool limit?**

<details>
<summary>Check your reasoning</summary>

Mathematically, **no**—Little's Law is a conservation law relating **long-run arithmetic averages** (`L_avg = λ_avg × W_avg`), so plugging a tail percentile like `p99` into it does not yield a valid average queue length.

Operationally, however, **sizing a hard worker pool strictly to the steady-state average (`100 slots`) leaves zero headroom for micro-bursts or p99 slowdowns**! Architects compute baseline occupancy from mean `λ × W_mean` (`100`), then provision bounded concurrency ceilings (`200–300` slots or adaptive AIMD limits) capable of absorbing transient latency doubles without dropping requests, while shedding load promptly if queues stay full.

</details>

::request-flow{notes="Timestamp requests before any queue.|Subtract the arrival time from the service start time to measure queue delay.|Measure actual execution and downstream blocking separately.|Record end-to-end latency even for failed requests." actions="Queue,Run,Return,Expire" fork="2" branch="Timeout" reason="Caller deadline expires" steps="Arrival/Wait/Service/Response"}
::

::mask-matrix{title="Latency budgets: p50 vs p99 per hop" columns="p50 ms, p99 budget ms" rows="Edge TLS and CDN,idle;8 ms p50,good;25 ms 0-RTT guarded|Envoy ingress queue,idle;1 ms p50,good;5 ms pending-request cap|Redis lookup,idle;0.8 ms p50,good;4 ms same-AZ MGET|PostgreSQL query,idle;4 ms p50,warn;25 ms lock-timeout risk|RPC fan-out,idle;18 ms p50,good;65 ms hedged parallel"}

## Production Topology & Component Wiring

To deliver high throughput *without* letting tail latency explode, every hop in a production request topology must stamp queue delay, bound pending slots, and propagate caller deadlines:

1. **Client → Edge / L7 Reverse Proxy (Envoy / NGINX)**
   Envoy injects an `x-request-start` microsecond timestamp the instant the request headers arrive—*before* sitting in any upstream connection queue. Envoy enforces a strict circuit-breaker cap (`max_pending_requests`) so overflow fails fast (`HTTP 503`) in `1 ms` instead of waiting `30 seconds` in an unbounded RAM buffer.
2. **L7 Proxy → Bounded Application Worker Pool (Go / JVM / Rust / Node.js)**
   Requests enter a bounded accept queue and wait for a worker slot. The moment a worker picks up the request, it computes **`ingress_queue_ms = now() - x-request-start`**, checks that the caller's overall deadline hasn't already expired, and attaches a **propagated deadline budget** (for example, `grpc-timeout: 1100m`) to all outgoing calls.
3. **Worker Pool → Parallel Microservice & Cache Fan-Out (gRPC + Redis)**
   Rendering a composite dashboard often fans out to 5–15 downstream services in parallel. Sequential calls **sum** latencies (`15 × 20 ms = 300 ms`), whereas parallel calls finish in the duration of the **single slowest branch**—turning single-node `p99` hiccups into frequent end-user stalls unless guarded by hedged requests and fallbacks.
4. **Worker Pool → Storage Engine (PostgreSQL / ScyllaDB on Local NVMe)**
   At the disk and lock tier, throughput scales linearly with concurrency only up to roughly **70–80% resource utilization**. Beyond that knee, **queueing delay dominates execution time**: throughput flattens (or drops under lock contention) while p99 latency shoots vertical.
5. **Telemetry Aggregation Pipeline (OpenTelemetry → Prometheus / ClickHouse)**
   Every request—**including `5xx` errors, circuit-breaker rejections, and client timeouts**—increments fleet-wide histogram buckets (`le="0.01"`, `le="0.05"`, `le="0.2"`, `le="1.0"`, `le="5.0"`) tagged by outcome so SREs see true end-to-end latency distributions.

## Technology Choices & Critical Parameters

Controlling the tension between maximum throughput and predictable p99 latency requires tuning timeouts, queue bounds, and concurrency controllers at every boundary:

| Component & Mechanism | Architectural Purpose | Critical Operational Parameters | Failure Behavior When Misconfigured |
|---|---|---|---|
| **Envoy / NGINX Ingress** | Admission control, socket timeouts, hedged retries | Envoy `max_pending_requests: 128`, `timeout: 2s`; NGINX `proxy_read_timeout 2s`, `proxy_connect_timeout 200ms` | Leaving NGINX default `60s` timeout holds thousands of dead sockets open long after mobile callers hung up, exhausting proxy RAM. |
| **Adaptive Concurrency (Envoy / Netflix Limits)** | Auto-tunes max in-flight requests from observed queue RTT | Gradient2 / Vegas `min_rtt` window, `concurrency_limit_params`, `buffer_pct = 0.15` | Fixed static thread counts either under-utilize multi-core CPUs or allow massive queue buildup when downstream DBs slow down. |
| **gRPC / HTTP Client Pool** | Deadline propagation & tail-cutting hedged reads | `grpc-timeout` propagation; hedge second read to peer replica at `p95` (`25ms`) + cancel loser | Without deadline propagation, leaf services burn 100% DB CPU completing queries whose top-level HTTP caller timed out 2 seconds ago! |
| **Kafka / Batch Writers** | Trades micro-batch latency for massive write throughput | `linger.ms = 10`, `batch.size = 65536`, `compression.type = zstd` | Setting `linger.ms = 2000` achieves great daytime batching but adds a mandatory `2,000 ms` delay to every request during quiet nighttime hours! |
| **PostgreSQL OLTP Engine** | Bounds runaway queries & lock-wait stalls | `statement_timeout = 1500ms`; `lock_timeout = 250ms`; `idle_in_transaction_session_timeout = 5s` | One unindexed ad-hoc query or leaked transaction holds row locks for minutes, pushing checkout p99 from `35 ms` to `30,000 ms`. |

### Latency Budget Decomposition: Where Do 200 Milliseconds Actually Go?

Before optimizing an endpoint, break its end-to-end p99 budget into explicit hop allocations so every team owns a concrete millisecond ceiling:

| Hop in Critical Path | Target `p50` | Target `p99` Budget | Key Mechanism Keeping It Inside Budget |
|---|---|---|---|
| **1. Edge TLS & CDN Routing** | `8 ms` | `25 ms` | Anycast PoP termination, HTTP/3 QUIC 0-RTT / TLS 1.3 session resumption, warm origin keepalive. |
| **2. Envoy L7 Proxy + Ingress Queue** | `1 ms` | `5 ms` | `max_pending_requests` admission cap + local zone-aware routing (`zone_aware_lb_config`). |
| **3. Stateless API Auth & Deserialization** | `2 ms` | `8 ms` | Local in-memory EdDSA/RS256 public-key JWT verification (zero network call to an Auth server!). |
| **4. Redis Cache / Session Lookup** | `0.8 ms` | `4 ms` | Pipelined `MGET` over persistent socket pool inside same Availability Zone (`< 0.3 ms` wire RTT). |
| **5. PgBouncer + PostgreSQL Query** | `4 ms` | `25 ms` | Covering B-tree index in `shared_buffers` RAM + `lock_timeout = 250ms` + `statement_timeout = 900ms`. |
| **6. Parallel Downstream RPC Fan-Out** | `18 ms` | `65 ms` | Parallel `errgroup` / async futures with `p95` hedged read retry and `120 ms` fallback circuit breaker. |
| **Total End-to-End Server + Edge** | **`~34 ms`** | **`~132 ms`** | Leaves `68 ms` safety margin inside a strict `200 ms` interactive SLA! |

## Capacity & Sizing Math

### 1. Little's Law & Concurrency Sizing (`L = λ × W`)

In any stable system over a steady window, average concurrent in-flight requests (**L**) equals mean throughput (**λ**) times mean residence time (**W = queue_time + service_time**):

- **Baseline Operation**:
  `λ = 500 RPS`, `W = 0.20 seconds` (`200 ms` mean duration) → **`L = 500 × 0.20 = 100 requests in flight`** across your fleet.
  Spread across `5 API pods`, each pod averages `20` active requests at any instant.
- **What Happens When Downstream Slows 6×**:
  Suppose a downstream shipping-rate API degrades from `50 ms` to `1,050 ms`, pushing total request time `W` from `0.20 s` to **`1.20 s`** while users still arrive at `λ = 500 RPS`.
  To keep sustaining `500 RPS`, the fleet now needs **`L = 500 × 1.20 = 600 concurrent worker slots`**!
  If your 5 synchronous Python/JVM pods only have `5 × 40 = 200 worker threads` total, **throughput instantly collapses from `500 RPS` down to `200 ÷ 1.20 = 166.7 RPS`**, and `333.3 requests every second` pile up until timeouts explode—even though pod CPU drops to 8%!

### 3. The Queueing Knee Curve (Why 95% Utilization Destroys P99)

💡 **In plain English**: A queue behaves linearly up to about 75% utilization, then turns into a hockey stick. From 75% to 95% utilization, you gain only 30% more throughput but pay 10× more latency. Running hot is a p99 latency tax, not a throughput win.

Why do Principal Architects target **60–70% peak CPU/worker utilization** for interactive services instead of "getting our money's worth at 95% CPU"? Using standard M/M/1 queueing math (`W_total = T_service ÷ (1 - ρ)` where `ρ = λ / μ` is utilization and `T_service = 10 ms`, max capacity `μ = 100 RPS`):

| Arrival Rate (`λ`) | Resource Utilization (`ρ`) | Service Execution Time | Mean Queue Wait Time | Total Mean Latency (`W`) | Approx `p99` Latency (`~4.6 × W`) |
|---|---|---|---|---|---|
| **25 RPS** | **25%** | `10.0 ms` | `3.3 ms` | **13.3 ms** | `~61 ms` |
| **50 RPS** | **50%** | `10.0 ms` | `10.0 ms` | **20.0 ms** | `~92 ms` |
| **75 RPS** | **75% (Safe Peak Ceiling)** | `10.0 ms` | `30.0 ms` | **40.0 ms** | `~184 ms` |
| **90 RPS** | **90% (Danger Zone)** | `10.0 ms` | `90.0 ms` | **100.0 ms** | `~460 ms` (**10× service time!**) |
| **98 RPS** | **98% (Meltdown)** | `10.0 ms` | `490.0 ms` | **500.0 ms** | **`~2,300 ms` (230× service time!)** |

Look at the leap from **75% to 98% utilization**: throughput barely nudges up by **30%** (`75 → 98 RPS`), while queue wait explodes **16×** (`30 ms → 490 ms`) and p99 crosses **2.3 seconds**! High interactive responsiveness and 98% hardware saturation cannot coexist mathematically; reserve 90%+ utilization for asynchronous background batch queues where minutes of queue wait do not hurt a waiting human.

### 4. Tail Latency Amplification Across Parallel Microservices

When one user page fans out in parallel to **`M` microservices**, and every single microservice independently meets **`p99 = 40 ms`** (`1%` chance of a `500 ms` GC/network spike), the probability that *all `M` calls* finish under `40 ms` is **`0.99^M`**:

- **`M = 1` service**: `0.99^1 = 99.0%` fast → **1.0%** of page loads hit `500 ms`.
- **`M = 10` services**: `0.99^10 = 90.4%` fast → **9.6%** of page loads hit `500 ms` (your backend `p99` just became your user's **`p90`**!).
- **`M = 35` services**: `0.99^35 = 70.3%` fast → **29.7%** of page loads hit `500 ms` (nearly **1 in 3 clicks** lags!).
- **`M = 70` services**: `0.99^70 = 49.5%` fast → **50.5%** of page loads hit `500 ms` (backend `p99` is now the user's **median `p50`**!).

## Failure Modes: What Happens When You Skip This

1. **Unbounded In-Memory Queues & Zombie Work ("Bufferbloat")**
   - **Trigger**: A team configures an application thread-pool queue with unbounded capacity (`LinkedBlockingQueue()` with no size limit) thinking *"queuing is safer than dropping requests."*
   - **Exact Cascade**: A 60-second database checkpoint stall causes `1,000 RPS × 60 s = 60,000 requests` to buffer in JVM heap (`~3.5 GB`), triggering multi-second Stop-The-World GC pauses. When the database recovers, FIFO order forces workers to spend the next 60 seconds processing requests whose callers already disconnected 55 seconds ago! Every fresh customer arriving *after* recovery still waits 60 seconds at the back of the line and times out too—turning a 1-minute glitch into a permanent zombie loop until pods are restarted.
   - **Architectural Fix**: Cap every work queue tightly (`capacity ≈ peak_RPS × 0.25s`), switch overload queues to **LIFO + CoDel (Controlled Delay)** so fresh callers get served first while stale queued items are dropped immediately, and abort handlers if incoming `grpc-timeout` / deadline has expired.

2. **Coordinated Omission in Load Benchmarks**
   - **Trigger**: Before launch, engineers run a closed-loop benchmark with 64 client threads (`while true: send_request(); wait_for_reply()`). Every 30 seconds, a checkpoint freezes the server for `1,500 ms`.
   - **Exact Cascade**: During the `1,500 ms` freeze, the 64 benchmark threads sit blocked waiting for replies—so **zero new benchmark requests are generated during the freeze**! Only 64 requests out of 50,000 record the stall (`0.12%`), leaving benchmark `p99` at a pristine `18 ms`. On launch day, real humans arrive on an open-loop schedule (`1,000 new users/sec` regardless of server freeze), so `1,500` users hit the stall every 30 seconds and production `p99` explodes to `1,400 ms`.
   - **Architectural Fix**: Always test latency with **open-loop constant-arrival-rate generators** (`k6` `constant-arrival-rate` scenario or `wrk2 -R`) that schedule arrivals independently of server response times.

3. **Head-of-Line Blocking Between Fast OLTP and Heavy Reporting**
   - **Trigger**: Fast `8 ms` autocomplete requests and `1,200 ms` multi-month invoice aggregation requests share the same 16 worker threads (or the same HTTP/1.1 connection pool / single-threaded Node.js event loop doing synchronous JSON/PDF CPU work).
   - **Exact Cascade**: Sixteen concurrent invoice requests occupy all 16 slots for `1.2 seconds`. Five hundred `8 ms` autocomplete calls arriving right behind them all suffer **`1,200 ms` of queue wait** before executing for `8 ms` (`p99` jumps **150×**!).
   - **Architectural Fix**: Enforce **workload bulkheads and priority queues**: route heavy/slow endpoints to isolated worker deployments and read replicas, and offload CPU-heavy PDF/serialization jobs off event loops into dedicated background job queues.

4. **Missing Deadline Propagation Burning Compute on Dead Requests**
   - **Trigger**: A mobile app times out at `2,000 ms` and closes its socket, while Envoy and four internal microservices make downstream HTTP/1.1 calls using independent `5,000 ms` timeouts without forwarding the caller's remaining budget or cancellation signal.
   - **Exact Cascade**: Even after the user hung up at `2,000 ms`, Leaf Service D starts a heavy `900 ms` PostgreSQL aggregation at `t = 2,400 ms` for a dead request! When the user taps "Retry," the retry competes against their own still-running first attempt, doubling database load and triggering cascading pool exhaustion.
   - **Architectural Fix**: Propagate remaining time budgets across every hop (`grpc-timeout` / `X-Deadline-Epoch-Ms`), listen for socket disconnect / `context.Done()` cancellation up into the SQL driver, and refuse to start downstream queries when remaining budget is shorter than expected query `p50`.

## 💡 Tips & Tricks

- **Latency**: Deploy **hedged requests** on read-only idempotent calls: if Replica A hasn't responded by your `p95` (`20 ms`), send a duplicate read to Replica B and cancel whichever finishes second—adding just **5% extra read load** while cutting `p99.9` tail latency by **60–80%**!
- **Observability**: Split every latency dashboard into **two stacked spans**: `queue_wait_ms` (time spent waiting for a worker/connection slot) and `execution_ms` (time actively running). Adding more worker pods helps *only* when `queue_wait_ms` is high **and** downstream storage still has spare headroom.
- **Architecture**: Collapse deep chatty microservice fan-outs (`M = 40` calls per page) using coarse-grained domain aggregations or precomputed Redis/CQRS read views; cutting `M` from `40` to `4` drops tail-amplification stall probability from `33%` down to `< 4%`.
- **Operations**: Set timeouts in a **strictly decreasing Russian-doll hierarchy** from edge to storage: Browser (`4,000 ms`) > CDN/NGINX (`3,200 ms`) > API Service (`2,500 ms`) > Downstream RPC (`1,200 ms`, allowing 1 retry) > Postgres `statement_timeout` (`900 ms`).

## ⚠️ Edge Cases & Gotchas

- **Averaging `p99` Across Pods Is Mathematically Broken**: Never write `avg(pod_http_p99_ms)` in Grafana/Prometheus! If 9 pods serve 10 RPS at `12 ms` and 1 degraded pod receives 500 RPS taking `4,000 ms`, the unweighted average of pod p99s reports `410 ms` while **85% of your customers wait 4 full seconds**. Always aggregate raw histogram counters (`histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))`).
- **Survivorship Bias When Filtering `status="200"`**: Computing latency histograms only over `200 OK` responses makes graphs **look faster during a catastrophic outage**, because every slow query crosses the `2,000 ms` timeout and turns into a `504` excluded from the `200` query! Plot total latency across all statuses alongside a "good-and-fast" SLI percentage.
- **Garbage Collection & Container CFS Micro-Stalls**: A JVM with a 32 GB heap using default GC settings or a Go/Java container throttled by a tight Kubernetes `cpu: 400m` CFS quota can pause all threads for `80–300 ms` every second—invisible in 1-minute average CPU graphs, yet single-handedly wrecking `p99`. Use low-pause collectors (`ZGC` / `Generational ZGC`) and avoid tight CPU limits on latency-critical pods (set CPU `requests` accurately, omit or widen CPU `limits`).
- **Server Span vs Real User Monitoring (RUM) Gap**: Your Go handler trace proudly reports `p99 = 14 ms`, while mobile users in rural areas suffer `1,100 ms` loads due to DNS lookup, TCP + TLS 1.3 handshakes, packet loss retransmissions, and `2 MB` uncompressed JSON downloads—enable HTTP/3 (QUIC), TLS session resumption, and Brotli compression at the CDN edge.

## 🧠 Spot the Architecture Flaw

A checkout API processes **800 requests/second** at evening peak across **10 Tomcat/JVM pods**, each configured with a synchronous pool of **20 worker threads** (`200 worker threads` total across the fleet) and a queue capacity of **2,000 requests per pod**. NGINX sits in front with `proxy_read_timeout 3s`.

Normally, each checkout request spends `10 ms` on local CPU/Postgres and `140 ms` waiting on an external Fraud Verification HTTPS call (**150 ms total mean response time**).

At 7:15 PM, the external Fraud vendor suffers minor internal contention: its mean latency rises from **140 ms to 590 ms** (**600 ms total checkout service time**), while still returning `200 OK` on **100% of calls** well inside NGINX's `3,000 ms` timeout.

Using Little's Law, calculate what happens to fleet concurrency, maximum throughput, queue growth per second, and customer `504` error rates within **5 seconds**!

<details>
<summary>Check your reasoning</summary>

1. **Before 7:15 PM (Healthy)**:
   - Required concurrency: `L = λ × W = 800 RPS × 0.15 s = 120 concurrent threads`.
   - Out of `200` total fleet threads, utilization is `120 ÷ 200 = 60%`—zero backlog, `~160 ms` p50, crisp responses.

2. **At 7:15 PM (Concurrency Starvation & Throughput Collapse)**:
   - When `W` rises to `0.60 s` (`600 ms`), sustaining `800 RPS` requires **`L = 800 × 0.60 = 480 concurrent threads`**.
   - Because the fleet has a hard ceiling of **200 synchronous threads**, maximum possible fleet throughput instantly drops to **`200 threads ÷ 0.60 s = 333.3 RPS`**!
   - Even though the Fraud vendor is **0% erroring** and answering in `590 ms` (well below `3,000 ms`), **466.7 requests per second** (`800 - 333.3`) cannot get a thread and pile up inside the 2,000-slot pod queues!

3. **5-Second Queue Explosion**:
   - Queue backlog grows by `466.7 requests` every second → **`2,333 queued requests` after 5 seconds** (`~233` waiting per pod, where each pod only finishes `33.3 req/s`).
   - Queue wait time alone reaches `233 ÷ 33.3` = **`7.0 seconds`**!
   - Every single request crossing `3.0 seconds` gets severed by NGINX with **`HTTP 504 Gateway Timeout`**—while the Tomcat pods keep pulling those dead 7-second-old requests out of their 2,000-slot FIFO queues and calling the Fraud vendor for customers who already saw an error page!

**The Principal Architect Fix**:
1. **Decouple Network Wait from OS Threads**: Use **non-blocking async I/O or Java 21+ Virtual Threads / Go goroutines** so waiting on a `590 ms` external socket holds a tiny `4 KB` continuation rather than blocking one of 20 scarce OS threads (allowing `600+` concurrent network waits effortlessly since local CPU is only `10 ms`).
2. **Tight Vendor Timeout + Circuit Breaker Fallback**: Cap the Fraud vendor client timeout at **`350 ms`** with a circuit breaker that degrades to fast local velocity/rule scoring when slow calls exceed 10%.
3. **Shrink Pod Queue Bounds + Check Deadlines**: Drop the per-pod FIFO queue from `2,000` down to **`30 slots` (`< 1s` wait)** with LIFO/deadline checks so stale work is shed immediately instead of creating a zombie backlog.

</details>
