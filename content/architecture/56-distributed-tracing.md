---
title: "Distributed tracing"
description: "Locate the critical path across concurrent services."
section: "Observability"
tags: ["observability", "trace context", "parent span", "child calls", "timeline"]
---

# Distributed tracing

💡 **In plain English**: A trace is a tree of spans identified by a trace ID that propagates through W3C `traceparent` HTTP headers. Each span carries a start, duration, attributes tied to its service, and timing that reveals queue wait vs. actual execution. When latency spikes, tracing names the offending hop instantly. Sample 1–10% (or tail-sample for slow/error requests) and ship to Jaeger / Tempo / Honeycomb.

Imagine a customer waiting 1.8 seconds for an e-commerce product page to load.
When you look at individual service metrics, the catalog API claims a p99 of 45 ms, the pricing engine reports 90 ms, inventory reports 140 ms, and recommendations report 60 ms.
Every single team looks at their Grafana dashboard and declares innocence—yet the customer is still staring at a loading spinner.

Worse, if a naive monitoring script simply sums the durations of every downstream call made during that page render, it reports a nonsensical 3.4 seconds of work inside a 1.8-second wall-clock window because five calls ran concurrently.
You cannot tell which services ran in parallel, which waited sequentially on a connection pool, and which failed and retried silently three times.

A Principal Architect treats metrics as a smoke detector and distributed tracing as a structural X-ray.
A trace binds every synchronous RPC, asynchronous message, cache lookup, and connection-pool wait across the fleet into a single causal tree—a Directed Acyclic Graph (DAG) of timed **spans** sharing one globally unique 128-bit Trace ID.
Instead of guessing which microservice is slow, tracing reveals the **critical path**: the exact sequential chain of execution and waiting where shaving 50 ms actually reduces the user's wall-clock latency by 50 ms.

::request-flow{notes="Propagate trace identity across the first boundary.|Record the entire parent operation’s elapsed time.|Measure downstream spans and which ones overlap.|Follow the longest dependent path to find the critical delay." actions="Link,Invoke,Merge,Invoke,Merge" fork="2" branch="Parallel call" reason="Compare overlapping spans" steps="Trace context/Parent span/Child calls/Timeline"}
::

::mask-matrix{title="Reading one 1.8 s page load three ways" columns="Service p99 dashboards, Naive span sum, Trace waterfall" rows="Who is slow,good;every team declares innocence,bad;3.4 s crammed into a 1.8 s window,good;the true critical path|Parallel or sequential,bad;no way to tell,bad;five calls conflated,good;overlaps made visible|Where to optimize,bad;local p99 misleads,bad;no causal chain,good;140 ms inventory holds the join"}
::

### Quick Thought Experiment

Suppose an API Gateway starts two parallel gRPC calls at `t = 0 ms`: **Pricing** (`90 ms`) and **Inventory** (`140 ms`).
Once *both* finish, the gateway spends `20 ms` merging and rendering JSON.
If the Pricing team spends a month optimizing their service from `90 ms` down to `10 ms`, how much faster does the page load for the user?

<details>
<summary>Check your reasoning</summary>

**0 milliseconds faster (`160 ms` before and `160 ms` after)!**

Because Pricing (`90 ms`) and Inventory (`140 ms`) run concurrently starting at `t = 0`, the join barrier waits for `max(90, 140) = 140 ms`, followed by `20 ms` of rendering (`160 ms` total).
Inventory is on the **critical path**; Pricing has `50 ms` of slack.
Shaving `80 ms` off Pricing just makes Pricing sit idle for `130 ms` waiting on Inventory.
Without a trace waterfall showing overlapping spans, teams routinely burn quarters optimizing non-critical branches.

</details>

## Production Topology & Component Wiring

A production-grade tracing pipeline must capture millions of spans per second without adding latency to user traffic or crashing application pods when the observability backend slows down.

1. **Ingress Edge (Envoy / NGINX L7 Proxy)**:
   - When an external request arrives at Envoy, the proxy checks for an incoming W3C `traceparent` header.
   - Unless the caller is an authenticated internal partner over mTLS, Envoy **strips untrusted external trace headers** (preventing trace-spoofing and trace-ID collision attacks), generates a fresh 128-bit `trace-id` and 64-bit root `span-id`, evaluates an initial head-sampling ceiling, and injects `traceparent` and `tracestate` headers into the upstream HTTP or gRPC request.
2. **Stateless Application Pods + OpenTelemetry SDK**:
   - Each service runs the OpenTelemetry (OTel) SDK in-process.
   - Inbound HTTP middleware, gRPC interceptors, Redis clients, PgBouncer database wrappers, and Kafka producers automatically extract the incoming parent span ID, start a child span using monotonic nanosecond clocks, and attach low-cardinality route names plus high-cardinality attributes (`order.id`, `tenant.id`, `db.shard`).
   - Completed spans are pushed into a **lock-free, bounded in-memory ring buffer**—never transmitted synchronously over the network on the user's request thread.
3. **Node-Local Agent Tier (OTel Collector DaemonSet)**:
   - Application pods flush span batches every `1–2 seconds` over loopback gRPC (`127.0.0.1:4317`) or a Unix domain socket to an OpenTelemetry Collector running as a DaemonSet on every Kubernetes worker node.
   - The node agent decouples application memory from cross-AZ network jitter, strips accidental PII (emails, tokens, raw SQL literals) via redaction processors, enriches spans with pod/AZ/deployment metadata, and compresses batches with `zstd`.
4. **Tail-Sampling Gateway Tier (Stateful OTel Collector Pool)**:
   - Because a single trace crosses dozens of pods on different nodes, node-local Collectors cannot know whether a trace that looked healthy on Node A eventually threw an HTTP 500 five hops later on Node F.
   - Node Collectors hash-route spans deterministically by `trace-id` (via the OTel `loadbalancingexporter`) to a dedicated pool of **Tail-Sampling Collectors**.
   - Every span sharing the same `trace-id` lands on the exact same gateway pod, which buffers the trace in RAM for a bounded `decision_wait` window (`10 seconds`) and retains **100% of error traces**, **100% of high-latency traces (`> 500 ms`)**, and a **1% probabilistic baseline** of healthy fast traces.
5. **Columnar Object Storage & Query Engine (Grafana Tempo + S3 / ClickHouse)**:
   - Retained spans flush in compressed Parquet/columnar blocks to Amazon S3 or GCS (via Grafana Tempo) for low-cost trace-by-ID and TraceQL lookups, optionally paired with partitioned ClickHouse tables when teams run high-cardinality OLAP aggregations across billions of span attributes.
   - Background compactors maintain Bloom filters per block in S3 so fetching any 128-bit `trace-id` touches only kilobytes of index metadata rather than terabytes of hot NVMe SSDs.

## Technology Choices & Critical Parameters

Choosing the wrong propagation header, buffer policy, or storage engine turns observability into either an astronomical cloud bill or a blindfold right when an outage strikes.

| Component / Layer | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Context Propagation** | **W3C Trace Context** (`traceparent` + `tracestate`) | `traceparent` (`00-<32-hex-traceId>-<16-hex-spanId>-<2-hex-flags>`, 55 ASCII bytes); `baggage` capped at `2 KB` (`max_members=16`). | Unbounded W3C `baggage` gets copied onto *every* downstream fan-out RPC and Kafka header, tripping NGINX `large_client_header_buffers` (`8 KB` default) with instant `HTTP 431` rejections. |
| **In-App SDK Queue** | **OTel `BatchSpanProcessor`** (non-blocking ring buffer) | `max_queue_size=4096` spans; `schedule_delay_millis=2000`; `max_export_batch_size=512`; `export_timeout_millis=5000`; **drop-on-full** policy. | If the span queue is unbounded or blocks threads when full, a slow Collector stalls HTTP worker threads and triggers cascading Out-Of-Memory (OOM) kills across live production API pods. |
| **Sampling Strategy** | **Hybrid Head + Tail Sampling** (`tail_sampling` processor) | Envoy head cap: `25%` on high-RPS read routes, `100%` on mutations; Tail sampler: `decision_wait=10s`, `num_traces=250000` per pod; retain `100% ERROR`, `100% >500ms`, `1%` baseline. | Pure `1%` random head sampling drops **99% of rare checkout bugs**; pure `100%` unsampled storage saturates cross-AZ bandwidth and inflates observability bills by `40–80×`. |
| **Trace Storage Engine** | **Grafana Tempo on S3** (trace store) + **ClickHouse** (analytics) | Tempo: `max_bytes_per_trace=50MB`, `zstd` block compression, `14-day` S3 lifecycle TTL. ClickHouse: `MergeTree` partitioned by `toDate(timestamp)`, ordered by `(service_name, span_name, timestamp)`. | Indexing raw spans in Elasticsearch builds inverted Lucene indexes on every tag, exhausting JVM heap above `50,000 spans/sec` and costing **10× more** than object-storage Parquet blocks. |
| **Async Queue Handoff** | **Kafka Record Headers + OTel Span Links** | Producer writes `traceparent` to Kafka message headers; batch consumers create a new consumer trace linked via `Span Links` (`max_links_per_span=128`) instead of `ChildOf`. | Modeling a 2-hour async settlement batch as a direct `ChildOf` an interactive checkout trace stretches trace duration to hours, expiring `decision_wait` buffers and fragmenting trace trees. |

## Capacity & Sizing Math

Let us work through the complete sizing math for a hybrid tail-sampled tracing pipeline supporting an API platform at **50,000 user requests/sec** peak traffic:

| Sizing Step | Formula & Multipliers | Concrete Production Numbers |
| :--- | :--- | :--- |
| **1. Raw Span Generation Rate** | `50,000 req/s × 14 avg spans/req` (Envoy, Gateway, 4 services, 5 Redis calls, 3 PgBouncer SQL queries) | **700,000 raw spans/sec** across the cluster |
| **2. Wire & Heap Byte Size** | Average OTel protobuf span over gRPC = `600 bytes`; unmarshaled Go struct inside Tail Collector heap = `~1.1 KB` | **420 MB/s** (`3.36 Gbps`) raw wire rate at 100% capture |
| **3. Head-Sampled Ingress Filter** | Cap high-volume read-only catalog endpoints at `25%` head sample at Envoy while forwarding `100%` of checkout/auth/write routes | **250,000 spans/sec** (`~18,000 traces/sec`, **150 MB/s**) entering Tail-Sampling Collectors |
| **4. Tail-Sampler Active RAM** | `18,000 traces/s × 10s decision_wait` = `180,000 in-flight traces` (`2.52M spans`) × `1.1 KB` Go struct = `2.77 GB` raw heap × `2.2×` Go GC (`GOGC=100`) & hash-rebalance headroom | **~6.1 GB active heap** → deploy **6 Tail Collector pods × 4 GB RAM (`24 GB total`)** so `N-1` pods survive rollouts cleanly |
| **5. S3 Retained Storage & Cost** | `1.5%` error/slow traces (`100%` kept) + `1.0%` healthy baseline = **`2.5%` total retention** (`1,250 traces/s` = `17,500 spans/s`) × `120 bytes/span` (`5:1 zstd` Parquet compression) | **2.1 MB/s** disk write = **181.4 GB/day** → **2.54 TB** for a 14-day retention window (**~$60/mo** on S3 Standard + NVMe query cache) |

Notice how combining an intelligent head ceiling with tail-based error capture shrinks storage from `5.2 TB/day` (`73 TB` over 14 days) down to **`181 GB/day` (`2.54 TB`)**—a **28× cost reduction** while still capturing **100% of user-visible errors and latency anomalies**!

Furthermore, because every node-local Collector compresses batches with `zstd` before crossing Availability Zone boundaries, cross-AZ network transfer drops from `36 TB/day` (`~$720/day` in AWS inter-AZ bandwidth fees) to under `2.6 TB/day` (`~$52/day`).

## Failure Modes: What Happens When You Skip This

1. **Blocking Telemetry Backpressure Crashes Live Checkout**:
   - *Trigger*:
     An S3 regional brownout or ClickHouse merge stall slows down trace ingestion, and an engineer configured the in-app OTel SDK exporter synchronously or with a blocking bounded queue.
   - *Exact Cascade*:
     Within 3 seconds, the application's 4,096-span buffer fills to 100%.
     Every HTTP handler thread blocks at request completion waiting to enqueue its span.
     Worker thread pools hit saturation, Kubernetes readiness probes time out at `5s`, and kubelet restarts healthy API pods in a rolling cluster-wide crash loop.
   - *Architectural Fix*:
     Enforce non-blocking `BatchSpanProcessor` queues with **immediate drop-on-full** behavior, tight `5s` export timeouts, and a Prometheus counter (`otel_sdk_spans_dropped_total`) so telemetry overload sheds spans silently without ever stalling a single customer transaction.

2. **Broken Context Across Kafka & Worker Pools ("Phantom Root Spans")**:
   - *Trigger*:
     The Order Service publishes an `OrderCreated` message to Kafka (or dispatches a task to an internal goroutine/thread pool) without copying `traceparent` into the message metadata.
   - *Exact Cascade*:
     The upstream checkout trace ends cleanly at `22 ms` showing green across the board, while the downstream Payment Consumer starts a brand-new, disconnected root trace that stalls for `4,800 ms` waiting on a row lock.
     During a SEV1 latency incident, teams stare at green upstream traces for an hour unable to correlate which user orders hit the lock contention.
   - *Architectural Fix*:
     Standardize mandatory Kafka producer/consumer envelope interceptors and context-aware async executors that propagate W3C `traceparent` automatically across every process and thread boundary.

3. **Tail-Sampler Hash-Ring Churn During Autoscaling ("Shredded Waterfalls")**:
   - *Trigger*:
     The platform team attaches a reactive CPU-based Horizontal Pod Autoscaler (HPA) to the Tail-Sampling Collector deployment, scaling it from 4 pods to 7 pods mid-spike.
   - *Exact Cascade*:
     Consistent-hash routing by `trace-id` shifts mid-flight: early parent spans of `trace-abc` sit buffered on `collector-2`, while the late child span throwing `HTTP 503` lands on newly launched `collector-6`.
     `collector-2` sees zero errors in its half and drops the parent spans under the 1% sampling rule; `collector-6` flushes an orphaned bottom leaf with missing parents (`<missing root span>` in Jaeger/Tempo).
   - *Architectural Fix*:
     Run Tail-Sampling Collectors as a **fixed-size, peak-provisioned StatefulSet** (scaling deliberately during off-peak maintenance windows rather than reactive HPA flapping) and use bounded-load consistent hashing over headless Kubernetes DNS EndpointSlices.

4. **High-Cardinality Span Name Explosion Takes Down Prometheus**:
   - *Trigger*:
     A developer names spans using raw interpolated URLs (`GET /v1/users/8849201/orders/331094`) instead of low-cardinality route templates (`GET /v1/users/{userId}/orders/{orderId}`).
   - *Exact Cascade*:
     The Collector's `spanmetrics` connector—which derives RED (Rate, Errors, Duration) Prometheus histograms grouped by `(service_name, span_name, status_code)`—instantly mints **10 million unique Prometheus time series**, OOM-killing Prometheus ingesters and taking down alerting dashboards company-wide.
   - *Architectural Fix*:
     Enforce low-cardinality route templates (`http.route`) for span names via framework middleware, store unique IDs strictly as span attributes, and configure hard active-series cardinality caps on metric-generating Collector pipelines.

## 💡 Tips & Tricks

- **Latency**: Wrap **connection pool acquisition** (`pgbouncer.checkout`, `redis.pool_wait`, `http.client_conn_wait`) in explicit child spans separate from wire query execution!
  In production postmortems, 85% of "mysterious 600 ms SQL queries" turn out to be `596 ms` spent waiting in line for an exhausted 25-connection pool followed by a `4 ms` indexed primary-key read.
- **Operations**: Enable **OpenMetrics Trace Exemplars** on your Prometheus latency histograms and error counters.
  Exemplars attach a real `trace_id` to individual histogram bucket samples so an on-call engineer looking at a sudden p99 spike in Grafana clicks one glowing dot on the latency graph and opens the exact offending trace waterfall in 1 second.
- **Sizing**: Never set healthy baseline sampling to `0%` (e.g., keeping *only* errors and slow traces).
  You cannot spot why a degraded trace executed `24` sequential N+1 Redis lookups unless you have a recent fast baseline trace (`1%` sample) showing the healthy path normally executes `2` pipelined lookups.
- **Cost**: Drop noisy internal health checks (`GET /health/live`, `GET /health/ready`, `/metrics`) at the framework middleware layer so they never allocate spans at all—on a 500-pod cluster probed every 5 seconds, health probes alone generate **8.6 million useless traces/day**!
- **Debug**: Record a structured **Span Event** (`exception.type`, `exception.message`, `exception.stacktrace`) and set `span.status = ERROR` only on actionable server faults (`5xx`) at service boundaries—avoid marking expected business outcomes like `404 Not Found` or `409 Conflict` as server span errors, or your 100%-error tail sampler will waste storage archiving millions of normal client typos.
- **Correlation**: Inject `trace_id` and `span_id` automatically into every structured JSON log line emitted by your application logger!
  That way, clicking any span in Grafana Tempo pulls up the exact stderr/application log lines emitted during those 14 milliseconds with zero manual timestamp guessing.

## ⚠️ Edge Cases & Gotchas

- **Clock Skew Time-Travel Illusions**: Because parent and child spans stamp wall-clock timestamps on separate physical hosts, even `12 ms` of NTP clock drift can make a child database service appear to return its response *before* the parent API pod even sent the request!
  Configure `chrony` against cloud hardware PTP/atomic local endpoints (e.g., AWS Time Sync `169.254.169.123`) to hold host clock skew `< 0.5 ms`, and remember that only spans recorded within the *same* OS process share a guaranteed monotonic clock.
- **Runaway Mega-Traces (`N+1` Loop Bombs)**: A buggy pagination loop executing `80,000` sequential Redis queries inside one HTTP request creates an `80,000`-span single trace (`~50 MB`) that crashes browser waterfall renderers and spikes Collector memory.
  Enforce per-trace span caps (`max_bytes_per_trace = 20MB–50MB` in Tempo and `span_limit = 5000` per trace in Collector/SDK) while flagging truncated traces for immediate N+1 refactoring.
- **Long-Lived WebSockets & gRPC Streams**: Opening one single span when a user connects to a 2-hour WebSocket session breaks tail sampling (`decision_wait = 10s` expires 7,190 seconds before the root span closes!) and corrupts p99 duration charts.
  Emit a short connection-handshake trace at connect time, and create independent per-command traces linked back to the session ID via `Span Links`.
- **Cross-Tenant `baggage` Data Leaks**: Unlike span attributes (which stay inside that single microservice's span), W3C `baggage` headers automatically propagate downstream across **every** outbound HTTP request—including external calls to Stripe, Twilio, or customer-configured webhook URLs if you share the same instrumented HTTP client!
  Never put sensitive PII or internal secrets in `baggage`, and configure egress HTTP clients to strip `traceparent`, `tracestate`, and `baggage` before leaving your trusted VPC perimeter.
- **Async Fan-In Wait Attribution**: When Service A fires 3 parallel calls (`50 ms`, `60 ms`, `420 ms`) and blocks on `Promise.all` / `errgroup.Wait()`, wall-clock delay belongs only to the `420 ms` straggler—yet CPU profilers show Service A doing `0%` CPU for `420 ms`.
  Always correlate **off-CPU wait spans** with downstream child timelines before scaling up Service A's CPU count!
- **Sampling Flag Trust Across Untrusted Gateways**: Never honor an incoming client's `traceparent` `sampled=01` flag blindly on public internet ingress!
  An external attacker sending `sampled=01` at `25,000 RPS` bypasses your 1% head-sampling guard and forces 100% trace storage (**Telemetry Denial-of-Wallet**)—always overwrite sampling flags at the perimeter proxy unless authenticated over internal mTLS.

## 🧠 Spot the Architecture Flaw

A payments platform runs 40 API pods handling **20,000 requests/sec**, each producing **20 spans** (`400,000 spans/sec` total, average Go heap size `1 KB/span`).
To ensure zero missed failures, the team deploys **4 Tail-Sampling OTel Collector pods**, each configured with a `2 GB` container memory limit, `decision_wait: 30s`, and a `loadbalancingexporter` hash ring across the 4 pods—with **no head-sampling cap** at Envoy.

During normal Tuesday afternoon peak traffic, **35% of traces vanish completely** and Grafana Tempo displays broken waterfalls missing half their spans.
Walk through the exact memory math showing why this blows up, and specify the parameter and sizing fixes.

<details>
<summary>Check your reasoning</summary>

**The Exact Memory Blowup Math**:
1. At `400,000 spans/sec` with `decision_wait = 30 seconds`, the tail-sampling tier must buffer **`400,000 × 30 = 12,000,000 spans`** concurrently in memory before evaluating retention policies.
2. At `1 KB` of Go struct heap per buffered span, raw span buffers alone demand **`12 GB` of active RAM**—and with Go garbage-collection (`GOGC=100` / `GOMEMLIMIT`) plus hash-routing export buffers (`~2×` overhead), the tier requires **`~22–24 GB` of RAM**.
3. The team provisioned only **`4 pods × 2 GB = 8 GB` total cluster RAM** (`~1.6 GB` usable per pod before OTel's `memory_limiter` trips at 80%).
Within 8 seconds of peak load, `memory_limiter` permanently enters emergency refusal mode—dropping 35%+ of incoming span batches randomly across pods—or Linux OOM-kills Collector containers, reshuffling the 4-pod hash ring and tearing every in-flight trace DAG apart!

**The Architectural Fix**:
1. **Shrink `decision_wait` from `30s` to `10s`** (matching the API gateway's `8s` hard request deadline—no synchronous user request lives 30 seconds), instantly cutting buffered in-flight spans by **`3×`** (`12M → 4M spans`).
2. **Drop health/metrics probes in-SDK and enforce a `20%` head-sampling ceiling at Envoy on routine read-only routes** (keeping `100%` on payments/mutations), cutting Collector ingress in half (`400k → 200k spans/s` → `2M buffered spans ≈ 2 GB` raw heap).
3. **Right-size the Tail-Sampling StatefulSet to `6 pods × 4 GB RAM` (`24 GB` total)** with `GOMEMLIMIT=3200MiB` and `memory_limiter` at `3400MiB`, providing `>3×` GC and single-pod failover headroom.

</details>
