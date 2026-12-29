---
title: "Backpressure and admission control"
description: "Reject excess work before it consumes all memory."
section: "Scaling strategies"
tags: ["scaling strategies", "ingress", "admission gate", "bounded queue", "worker"]
---

# Backpressure and admission control

💡 **In plain English**: When demand exceeds capacity, you have two options: (a) let work pile up in queues until CPU burns on requests nobody is waiting for anymore, or (b) reject excess work cheaply so workers spend 100% of CPU on callers who are still actually there. Admission control is option (b). Four stacked rings each shed a little load earlier and cheaper than the next.

Imagine a contract-generation service whose worker fleet can render **100 PDFs per second**. On the final afternoon of the fiscal quarter, enterprise batch scripts plus sales reps suddenly submit **350 PDF requests per second**.

Because a well-meaning developer configured an **unbounded in-memory request queue** (and set HTTP client timeouts to `10 seconds` with `2` automatic retries), nothing fails at first—every incoming job appends onto the queue! Within `20 seconds`, `5,000` jobs sit queued (`50 seconds` of wait time).

Here is the tragedy: every single worker now spends **100% of its CPU rendering PDFs that have already waited 50 seconds**—for callers who **timed out and closed their sockets 40 seconds ago**! Worse, those timed-out callers automatically retried twice, injecting **700 zombie duplicate jobs/sec** into the unbounded queue until the service dies with Out-Of-Memory and even a lightweight `DELETE /cancel` call cannot squeeze through.

A Principal Architect separates **throughput** (raw work burned per second) from **goodput** (valid responses delivered *before* the caller's deadline). Without **admission control, tightly bounded latency queues, priority load shedding, and end-to-end deadline propagation**, an overloaded server's goodput collapses to **`0%`** while its CPU burns at **`100%`** on dead requests! Rejecting excess traffic honestly in **`0.5 milliseconds` (`HTTP 429 / 503`)** preserves **`100%` goodput** for the `100 requests/sec` your hardware can actually finish in time.

<details>
<summary>Quick thought experiment: During a sustained 3× traffic overload where callers have a strict 2-second timeout, which bounded queue discipline delivers MORE successful responses before callers give up: FIFO (First-In, First-Out) or LIFO (Last-In, First-Out)?</summary>

**Bounded LIFO (or CoDel — Controlled Delay) crushes FIFO during sustained overload!** In a full FIFO queue holding 4 seconds of backlog, *every single request* must traverse the full 4-second line from back to front—meaning **100% of requests miss the 2-second caller timeout (`0% goodput`)**. Under **bounded LIFO**, the newest arriving request (which has waited `0 ms`!) pops off the top immediately and completes in `30 ms` (**delivering `100%` capacity as valid goodput!**), while older items aging past `2 seconds` at the bottom of the queue are evicted and rejected with `HTTP 503`.

</details>

::request-flow{notes="Identify the cost and priority of incoming work.|Reject excess demand before allocating scarce resources.|Keep accepted jobs within a fixed waiting budget.|Skip expired work and release capacity after completion." actions="Arrive,Accept,Dequeue,Reject" fork="2" branch="Retry later" reason="Queue is full" steps="Ingress/Admission gate/Bounded queue/Worker"}
::

::scale-bars{title="Goodput vs CPU at 3.5x overload (350 RPS into a 100 RPS fleet)" bars="Goodput with unbounded queue,0,0 RPS delivered before caller timeout|Goodput with bounded queue + shedding,100,100 RPS delivered under 1.5 s|CPU with unbounded queue,100,100 percent burned on expired zombie requests|CPU with bounded queue + deadline drops,100,~99 percent on live callers"}
::

## Production Topology & Component Wiring

An overload-proof service enforces backpressure and admission control across **four concentric defensive rings**, shedding excess work as early and cheaply as possible:

1. **Ring 1 — Edge L7 Proxy Gate (Envoy / NGINX Token Buckets & Circuit Breakers)**
   - Before parsing heavy JSON payloads or hitting application runtimes, Envoy classifies requests into **Priority Tiers**:
     - `P0 (Critical Control & Revenue)`: `/livez`, `/readyz`, job cancellations, and final checkout confirmation.
     - `P1 (Interactive User)`: Authenticated UI reads and writes.
     - `P2 (Sheddable Bulk / Background)`: Draft previews, batch exports, analytics ingestion, and unauthenticated crawlers.
   - Per-tenant token buckets throttle noisy-neighbor tenants (`HTTP 429` + jittered `Retry-After`), while Envoy `max_pending_requests` enforces a hard cap on waiting proxy sockets.
2. **Ring 2 — Application Adaptive Concurrency Gate (AIMD / Vegas / Gradient2)**
   - Inside each service pod, an adaptive concurrency filter continuously compares unloaded minimum baseline latency (`RTT_min`) against live trailing latency (`RTT_sample`).
   - Whenever `RTT_sample / RTT_min` exceeds `1.5–2.0×` (proving a downstream database or thread queue is saturating!), the filter multiplicatively shrinks the pod's `max_inflight` semaphore and immediately sheds `P2` (then excess `P1`) requests in `<0.2 ms`—before allocating heavy heap objects or PgBouncer transactions!
3. **Ring 3 — Time-Bounded Priority Queue / Broker Flow Control**
   - Synchronous RPCs wait in a tiny, **latency-bounded queue** (sized strictly to `<1–2 seconds` of worker drain capacity, never arbitrary thousands of items!).
   - Asynchronous pipelines persist jobs to durable brokers (SQS / Kafka / RabbitMQ `x-max-length`) with explicit **pull/prefetch backpressure** so consumers never pull more bytes into RAM than active worker threads can hold.
4. **Ring 4 — Dequeue Deadline Verification & Client Retry Budgets**
   - Every RPC propagates an **absolute deadline / remaining time budget** (`grpc-timeout` / `X-Remaining-Budget-Ms`).
   - On dequeue—*before* starting a `100-ms` PDF render or SQL query—the worker checks `remaining_budget_ms < estimated_cost_ms`. Expired zombie work is dropped immediately at **`0 ms` compute cost**, and internal client SDKs enforce a **`10%` token-bucket Retry Budget** that shuts off retries automatically during systemic outages!

### Throughput vs Goodput Under Overload

| System Posture at `3.5×` Overload (`350 RPS` into `100 RPS` Fleet) | Unbounded Queue + Blind Retries | Bounded Latency Queue + Priority Shedding + Deadline Drop |
|---|---|---|
| **Effective Arrival Rate (with client retries)** | Explodes to **`1,050 RPS`** (2 retries/timeout) | Held at **`~365 RPS`** (`10%` retry budget halts storm) |
| **Pod Memory Consumption** | Grows unbounded → **`OOMKilled` crash** | **Flat `<40 MB`** (strictly bounded queue slots) |
| **Server CPU Utilization** | `100%` (100% spent on expired zombie requests!) | `100%` (`~99%` spent on live callers + `~1%` fast `503` replies) |
| **Delivered Goodput (Before Caller Timeout)** | **`0 RPS` (`0%` success — total outage!)** | **`100 RPS` (`100%` of hardware capacity succeeds `<1.5s`!)** |
| **Recovery Time After Traffic Drops to `60 RPS`** | **Stuck dead for minutes** (meta-stable zombie drain) | **`0 seconds` (instantaneous recovery)** |

## Technology Choices & Critical Parameters

Production proxies, brokers, and runtimes default to dangerous "infinite" queues unless you configure explicit ceilings:

| Component / Mechanism | Backpressure Mechanism | Critical Operational Parameters | Failure Mode With Default Settings |
|---|---|---|---|
| **Envoy Circuit Breakers & Overload Manager** | Hard L7 inflight, pending & retry caps + heap shedding | `max_connections: 1024`, **`max_pending_requests: 64`–`128`**, `max_requests: 1024`, **`max_retries: 3`–`10`** (cluster-wide concurrent retries!), Overload Manager `stop_accepting_requests` at `92%` cgroup RAM | Default high pending limits + unrestricted per-client retries allow thousands of dead sockets and retry waves to amplify outages `3–5×`! |
| **Adaptive Concurrency (Netflix Gradient2 / Vegas)** | Self-tuning AIMD concurrency semaphore | `minLimit: 10`, `maxLimit: 300`, `rttTolerance: 1.5`–`2.0`, `smoothing: 0.2`, separate limiters per endpoint cost class (`/fast` vs `/heavy`) | Fixed static semaphores (`max = 100`) either starve CPU when queries are fast (`2 ms`) or allow massive DB lock queues when queries slow down (`300 ms`). |
| **RabbitMQ / Kafka Consumer Flow Control** | Pull / credit-based consumer pacing | RabbitMQ **`basic.qos(prefetch_count = 20)`** + queue `x-max-length` (`overflow: reject-publish`); Kafka `max.poll.records = 100`, `pause()`/`resume()` partitions when local thread pool fills | RabbitMQ default **`prefetch_count = 0` (infinite!)** streams `100,000` unacked messages straight into 1 consumer pod's heap, `OOMKill`ing every consumer pod in sequence! |
| **PostgreSQL & Upstream Nested Timeouts** | Aborting orphaned downstream DB work | Strictly decreasing timeout waterfall (`Client 5.0s > Envoy 4.5s > App 4.0s > Postgres statement_timeout = 2.5s` & `lock_timeout = 500ms`) | Leaving Postgres `statement_timeout = 0` (infinite default!) lets orphaned slow queries run for 15 minutes after the HTTP caller disconnected at `5s`! |

## Capacity & Sizing Math

Never guess queue sizes like `1,000` or `10,000`! Derive **exact bounded queue capacity** from your caller's latency budget using Little's Law:

- **1. Deriving Maximum Queue Depth from Caller Deadline**:
  - Fleet: **`10` worker pods**, each completing **`10` PDF jobs/sec** (`100 jobs/sec` cluster throughput; `100 ms` mean execution time per job).
  - Caller SLA & Envoy upstream timeout: **`1,500 ms` (`1.50 seconds`) hard deadline**.
  - Subtract `100 ms` execution time + `50 ms` network/TLS overhead → **maximum survivable queue wait (`W_max`) = `1,350 ms` (`1.35 seconds`)**.
  - Maximum useful cluster queue capacity = `Cluster Throughput × W_max` = `100 jobs/sec × 1.35 s =` **`135` queued jobs across the entire 10-pod fleet** (**`13–14` queued jobs per pod**!).
  - **The Mathematical Proof**: Any queue slot beyond **`14` per pod** is **physically guaranteed to wait longer than `1.35 seconds` and miss the `1.50s` caller deadline**! Setting `queue_capacity = 14` caps per-pod payload buffer RAM at `14 × 2 MB = 28 MB` (making OOM impossible) and guarantees every admitted job finishes on time, while arrival `#15` rejects cleanly in `0.4 ms` (`HTTP 503 + Retry-After`).

- **2. Multi-Tier Priority Admission Thresholds (Within Those `14` Slots/Pod)**:
  - Slots `1–7` (`0–50%` full, `<675 ms` wait): Admit **`P0 + P1 + P2`** (normal operation).
  - Slots `8–11` (`50–80%` full, `675–1,050 ms` wait): **Shed `P2`** (drop background previews/exports/crawlers immediately with `503`); admit **`P0 + P1`**.
  - Slots `12–14` (`80–100%` full, `1,050–1,350 ms` wait): **Shed `P1` & `P2`**; reserve exclusively for **`P0`** (active payment completion, `/cancel` requests, and health checks)!

### How Adaptive Concurrency (AIMD / Vegas) Finds the Exact Saturation Knee Automatically

Static thread pools and fixed `max_inflight = 100` magic numbers fail whenever downstream conditions shift: `100` concurrent queries might be effortless when Redis cache hit rate is `98%` (`2 ms` RTT), yet catastrophic during a cache cold-miss wave when all `100` queries hit PostgreSQL disk (`80 ms` RTT). **Adaptive Concurrency Control** applies TCP congestion-control math (Additive Increase, Multiplicative Decrease / TCP Vegas) directly to RPC admission:

1. **Track Baseline Unloaded Latency (`RTT_noload`)**: Over sliding windows (with periodic brief decay resets so baseline shifts are tracked), record the minimum observed p50/mean execution latency when queues are empty (for example, `RTT_noload = 12 ms`).
2. **Compute the Queueing Gradient (`G`)**: Every `100–500 ms` window, compare `RTT_noload` against current sampled latency (`RTT_actual`): `Gradient G = RTT_noload / RTT_actual`.
   - When **`G ≈ 1.0` (`RTT_actual = 13 ms`)**: Zero internal queueing exists! If in-flight concurrency is near the current `limit`, **additively probe upward** (`limit = limit + 1` or `+sqrt(limit)`), letting the pod scale up to full hardware throughput.
   - When **`G < 0.65` (`RTT_actual = 28 ms > 1.5 × 12 ms`)**: Requests are spending more than a third of their life waiting in a downstream CPU, lock, or disk queue! Adding more concurrency cannot increase throughput—it only inflates latency for everyone. **Multiplicatively shrink the limit** (`limit = limit × G + headroom`), immediately shedding excess `P2/P1` arrivals with `HTTP 503` until `RTT_actual` snaps back down to `~15 ms`!

### Push vs Pull Backpressure Across Asynchronous Pipelines

Synchronous HTTP shedding (`429 / 503`) handles live user traffic, while asynchronous streaming and job pipelines rely on **end-to-end flow control** so fast producers never drown slow consumers:

| Transport / Layer | How Backpressure Propagates Backward | Critical Configuration Rule |
|---|---|---|
| **TCP / HTTP/2 Flow Control** | Receiver shrinks TCP `rwnd` / HTTP/2 stream `WINDOW_UPDATE` frames to `0`, blocking sender `write()` syscalls | Application code **must inspect non-blocking write return / `bufferedAmount`** instead of buffering unread megabytes in user-space arrays! |
| **Kafka Partition Consumers** | Consumer controls its own pull rate; calls `consumer.pause(partitions)` while local worker pool is full, while still calling `poll(0)` to send heartbeats! | If you block the main poll thread for `> max.poll.interval.ms` (`5m` default) instead of calling `pause()`, Kafka kicks the consumer out and triggers a **stop-the-world partition rebalance storm**! |
| **RabbitMQ / AMQP Workers** | Broker tracks unacknowledged deliveries per channel up to **`basic.qos(prefetch_count)`** and stops pushing messages until `basic.ack` returns | Set `prefetch_count = 1 × worker_threads` for heavy multi-second jobs (`10–50` for fast `<20ms` jobs), and cap total broker queue depth via `x-max-length`. |
| **Database Bulk Writers** | Producer batches (`500–1,000` rows/tx) monitor Primary → Replica WAL lag (`pg_stat_replication`) and sleep `50–500 ms` between batches when replica lag exceeds `2 seconds` | Without replication-lag backpressure, a fast bulk `DELETE / UPDATE` job saturates primary WAL generation and pushes read replicas `60+ seconds` stale for live customers! |

## Failure Modes: What Happens When You Skip This

1. **Meta-Stable Overload Collapse ("Stuck Dead Long After the Spike Ends")**
   - **Trigger**: A 90-second flash surge fills an unbounded `20,000`-item in-memory queue. Heap bloats to `95%`, triggering continuous stop-the-world JVM/Go garbage collection pauses that degrade worker service rate from `1,000 RPS` down to `280 RPS`, while timed-out clients retry continuously.
   - **Exact Cascade**: Ten minutes later, real customer demand subsides all the way back down to a quiet **`450 RPS`** (`45%` of normal `1,000 RPS` capacity!). Yet because GC thrashing + retry debt keep effective capacity crippled at `280 RPS < 450 RPS`, **the cluster remains 100% broken forever** until an on-call engineer manually blocks ingress traffic at the firewall to let memory clear!
   - **Architectural Fix**: Bound every queue to `<1.5 seconds` of work, shed excess requests *before* parsing request bodies onto the heap, and cap client retries with a `10%` retry budget so effective capacity never degrades under high arrival rates.

2. **Health-Check Starvation Causes Kubernetes to Execute Healthy Pods**
   - **Trigger**: `/livez` runs on the same HTTP listener, socket accept queue, and worker thread pool as `/api/render-pdf`. Under load, all worker threads block on rendering.
   - **Exact Cascade**: `kubelet` probes `/livez` (`timeoutSeconds: 1, failureThreshold: 3`). Waiting behind 80 queued PDF requests, `/livez` times out after `3 seconds`. Kubernetes declares the busy pod "deadlocked" and **`SIGKILL`s it**—dumping `11%` more load onto the remaining 9 pods so *their* `/livez` probes time out next, cascading until **every single pod in production is killed**!
   - **Architectural Fix**: Expose `/livez` on a **dedicated lightweight admin port/goroutine (`:9090`)** completely isolated from user admission queues, and never fail liveness probes due to downstream latency or full worker queues!

3. **Slow-Consumer Outbound Buffer OOM on WebSockets / gRPC Streams**
   - **Trigger**: A live telemetry or financial ticker gateway pushes `5,000 messages/sec` (`1 KB` each = `5 MB/s`) into an unbounded per-client outbound channel (`ws.send()`) without checking TCP socket backpressure (`bufferedAmount`). Five hundred mobile riders enter subway tunnels (`TCP ZeroWindow` — client stops `ACK`ing packets).
   - **Exact Cascade**: Kernel socket buffers fill, and user-space outbound queues accumulate `500 slow clients × 5 MB/s =` **`2.5 GB of RAM per second`**, OOM-killing the gateway in **6 seconds** and dropping `49,500` healthy connected users!
   - **Architectural Fix**: Enforce **bounded per-client ring buffers or latest-state coalescing** (for live prices/cursors, overwrite unread stale updates in place with the latest value) and disconnect stalled clients whose TCP write buffer stays saturated past `10 seconds`.

4. **Orphaned Downstream Database Work from Missing Deadline Propagation**
   - **Trigger**: API Gateway enforces a `2.0s` client timeout. Service A spends `1.92s` waiting on an upstream step, then fires an `800 ms` analytical SQL query to PostgreSQL without propagating the remaining `80 ms` budget (`context` cancellation / `statement_timeout`).
   - **Exact Cascade**: At `2.00s`, API Gateway returns `504` to the user—who refreshes the browser, firing a *second* `800 ms` SQL query while Postgres is still burning 100% IOPS for another `720 ms` finishing the abandoned first query!
   - **Architectural Fix**: Decrement and propagate remaining deadline budgets across every RPC boundary, abort handlers on TCP client disconnect, and execute `SET LOCAL statement_timeout` inside database transactions matching the caller's remaining milliseconds.

5. **Thread-Pool Deadlock via Re-Entrant Internal Loopback Calls**
   - **Trigger**: Service A has a bounded worker pool of `32` threads and a bounded admission queue of `16`. To fulfill a bulk request, each handler on Service A makes a synchronous HTTP call back into Service A's own load-balanced URL (or two services A ↔ B share a cyclic synchronous dependency without isolated thread bulkheads).
   - **Exact Cascade**: Under peak burst, `32` outer batch requests occupy **all `32` worker threads** simultaneously. Each of those `32` threads now blocks waiting for its inner sub-request to complete—which is stuck waiting inside the `16`-slot queue for one of the `32` blocked threads to free up! **Throughput drops permanently to `0.00 RPS` (classic thread-pool starvation deadlock)** even after external traffic stops completely!
   - **Architectural Fix**: Never make synchronous re-entrant calls into the same shared thread pool! Isolate internal sub-requests onto a **dedicated bulkhead executor / separate port**, or eliminate cyclic synchronous RPCs altogether.

## 💡 Tips & Tricks

- **Latency**: Always return a **randomized/jittered `Retry-After` header** (e.g., `Retry-After: 3` to `9` seconds) on `429 / 503` responses, and wire internal clients with **exponential backoff + full jitter**. Returning a fixed `Retry-After: 5` synchronizes 20,000 rejected callers into a recurring 5-second battering ram!
- **Operations**: **Supersede obsolete in-queue work** before rejecting fresh work! When a user typing in a live document or filter bar triggers preview `v5` while `v3` and `v4` for that same `(user_id, doc_id)` are still waiting in the bounded queue, replace `v3/v4` in place with `v5`—slashing wasted compute without dropping the user's latest state.
- **Cost**: Shed excess load at the **cheapest outermost byte boundary** (C++/Rust Envoy proxy or raw socket token check at `0.03 ms` CPU) *before* TLS client-cert DB lookups, 1 MB JSON deserialization, or Python/Node middleware execution; generating `60,000` rejected `429` responses deep inside heavy ORM middleware can still pin your app CPUs at `100%`!
- **Sizing**: Track **Goodput Efficiency (`successful_responses_under_SLO / total_incoming_requests`)** and **`dropped_deadline_expired_total`** on your primary incident dashboard; a queue depth gauge without oldest-item wait age hides the exact moment FIFO crosses the caller timeout cliff.
- **Safety**: Deploy **Client-Side Token-Bucket Retry Budgets** (`+0.1` token per normal call, `-1.0` token per retry, max capacity `10`). Isolated `0.5%` packet drops retry transparently, whereas a `40%` downstream outage drains the bucket in milliseconds and shuts off retry amplification fleet-wide.

### Graceful Degradation Ladder: Shedding Features Before Shedding Users

Before returning hard `HTTP 503` errors to real human shoppers on your core product page, pair admission control with **load-triggered feature shedding** so per-request CPU/DB cost drops by `50–70%` automatically during extreme peaks:

1. **Normal Load (`0–65%` Concurrency Limit)**: Full experience—personalized ML recommendations (`45 ms`), real-time warehouse exact stock count (`12 ms`), live social "14 people viewing" counters (`8 ms`), and checkout (`25 ms`).
2. **Elevated Load (`65–85%` Concurrency Limit — Shed `P2` Enrichment)**: Admission controller flips a local process load-level flag that **skips ML personalization and live social counters** (returning cached static best-sellers in `0.1 ms` instead of `53 ms` RPCs!)—instantly doubling the pod's RPS capacity for browsing and checkout with zero user-visible errors!
3. **Critical Overload (`85–100%` Concurrency Limit — Protect `P0` Revenue)**: Shed anonymous catalog crawlers and non-checkout `P1` searches with clean `HTTP 503 + Retry-After`, dedicating 100% of PgBouncer slots and worker threads to completing active carts and payment confirmations.

## ⚠️ Edge Cases & Gotchas

- **Returning `202 Accepted` Before Durable Disk Write**: Never acknowledge an asynchronous webhook or upload (`HTTP 202 Accepted`) after pushing the payload into an **in-memory** bounded queue! If the container crashes, scales down, or sheds excess items 100 ms later, committed customer data is lost silently. Return `202` **only after** Kafka (`acks=all`), SQS, or PostgreSQL confirms durable persistence—and if the durable broker itself rejects backpressure, return `429 / 503` synchronously so the caller keeps custody of the payload!
- **Inverted Nested Timeout Waterfall**: Whenever `Client Timeout (3s) < Gateway Timeout (10s) < DB Timeout (30s)`, clients disconnect and retry at `3.1s` while your backend keeps running overlapping 30-second zombie transactions! Audit every hop so outer timeouts are strictly *larger* than inner timeouts (`Client 5.0s > Gateway 4.5s > Service 4.0s > DB 2.5s`), or better yet, compute timeouts dynamically from a single propagated deadline timestamp.
- **Kernel `somaxconn` Silent `SYN` Drops**: If user-space threads block and stop `accept()`ing sockets while Linux `net.core.somaxconn` is tiny (`128` legacy default), the kernel silently drops TCP `SYN` packets—causing clients to stall for `1–3+ seconds` in exponential kernel `SYN` retransmits instead of receiving an instant `1 ms` `HTTP 503`! Set `somaxconn = 4096+` and keep your accept loop non-blocking so admission control rejects fast in HTTP/gRPC.
- **Shared AIMD Limiter Starving Legitimate Heavy Routes**: Putting `/ping` (`2 ms` baseline RTT) and `/checkout` (`110 ms` baseline RTT) behind the exact same adaptive concurrency limiter skews `RTT_min` down to `2 ms`—causing a wave of `110 ms` checkouts to look like a `55×` latency spike and triggering false load shedding! Partition AIMD limiters by endpoint latency tier.
- **gRPC Stream Multiplexing Bypassing Connection-Level Gates**: Limiting raw TCP connections (`max_connections = 100`) does nothing to bound load when `10` internal gRPC clients each multiplex `500` concurrent HTTP/2 streams (`5,000` active RPCs over `10` sockets!). Always enforce `SETTINGS_MAX_CONCURRENT_STREAMS` (`e.g., 100`) and L7 request-level semaphores (`max_requests`), never socket counts alone.
- **Batch Consumers Holding Locks While Paused**: If a Kafka or SQS worker pauses pulling new batches while holding an open database transaction or distributed lock across a slow downstream retry, backpressure stalls every sibling worker contending on those rows! Apply admission control *before* acquiring shared database locks.

### Production Overload Readiness Game-Day Verification

Before trusting your admission control in production, run this three-step synthetic overload drill in staging:

1. **Step to `3×` Max Capacity (`300%` Load for 3 Minutes)**: Drive synthetic clients configured with realistic `2-second` timeouts and `2` retries. Verify **pod RSS memory stays completely flat**, `0` containers restart, `/livez` stays `100%` green, and **delivered goodput stays `>= 95%` of peak clean-load RPS** (rather than collapsing toward `0`).
2. **Verify Priority Survival (`P0` Under `P2` Flood)**: Flood `P2` preview/export endpoints at `5×` capacity while running a continuous `P0` checkout probe; confirm `P0` success rate remains **`>99.9%`** while `P2` absorbs `100%` of `HTTP 503` rejections.
3. **Instant Recovery Check**: Drop synthetic load from `300%` back to `50%` in 1 second; verify p99 latency returns to normal baseline within **`<2 seconds`** (proving zero meta-stable zombie backlog!).

## 🧠 Spot the Architecture Flaw

An AI document-summarization API runs **8 worker pods** behind an Envoy gateway:

- Each worker pod has **4 inference worker threads**; each summarization job takes **`500 ms`** (`8 jobs/sec` per pod = **`64 jobs/sec` total cluster throughput**).
- Mobile clients enforce a hard **`3.0-second` HTTP timeout** and an SDK retry policy of **`maxRetries = 2` after a fixed `500 ms` pause** (with no retry budget).
- Believing they implemented "safe bounded backpressure," the team gave each pod an **in-memory bounded FIFO job queue of `capacity = 200` jobs** (`1,600` total slots across 8 pods), and worker threads execute every dequeued job to completion without checking caller deadlines.

During a morning rush, real customer requests step up to **`100 requests/sec`** for 60 seconds. Prove with exact queue math why **goodput collapses from `64 RPS` all the way to `0 RPS` within 28 seconds**, explain why a "bounded" queue of `200/pod` failed completely, and calculate the **exact right per-pod queue capacity**.

<details>
<summary>Check your reasoning</summary>

**The Flaw: A `200-job` Per-Pod FIFO Queue Buffers `25.0 Seconds` of Wait Time Against a `3.0-Second` Caller Deadline!**

1. **The Exact Collapse Math**:
   - One pod completes `8 jobs/sec`. Thus `200` FIFO queue slots hold **`200 / 8 = 25.0 seconds` of waiting work**!
   - At `100 RPS` real demand (`12.5 RPS/pod` vs `8.0 RPS/pod` service rate), each pod's queue grows at `+4.5 jobs/sec`.
   - Once queue depth passes **`20` jobs** (`20 / 8 = 2.5s` queue wait + `0.5s` inference = **`3.0s` mobile timeout!**)—which happens at **`t = 4.4 seconds`** (`20 / 4.5`)—callers start timing out at `3.0s` and firing **2 automatic retries (`100 real + 200 retries = 300 RPS` = `37.5 RPS/pod`)**!
   - Under `37.5 RPS/pod`, all `200` slots fill by **`t ≈ 10 seconds`**. By **`t = 28 seconds`**, every single job reaching the front of the FIFO queue has already waited **`25 seconds` (`22 seconds` after the mobile app timed out and disconnected!)**. Because workers skip dequeue deadline checks, **100% of GPU/CPU capacity (`64 jobs/sec`) is burned summarizing dead requests (`0 RPS goodput`)**!
2. **The Exact Queue Sizing & Architectural Fix**:
   - Maximum allowable queue wait (`3.0s` deadline minus `0.5s` inference minus `0.1s` network margin) = **`W_max = 2.4 seconds`**.
   - Maximum useful per-pod queue capacity = `floor(8 jobs/sec × 2.4 s)` = **`19` jobs** (set **`capacity = 14–16` jobs/pod** for p99 safety—never `200`!).
   - Pair `capacity = 16` with **LIFO / CoDel ordering + dequeue deadline drop** (`abort if remaining_budget < 550 ms`), fast `HTTP 503` + jittered `Retry-After`, and a **`10%` client SDK retry budget**—delivering the full **`64 RPS` goodput** without interruption throughout the entire spike!

</details>
