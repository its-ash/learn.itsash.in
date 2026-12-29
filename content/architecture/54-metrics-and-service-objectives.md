---
title: "Metrics and service objectives"
description: "Detect user pain before infrastructure alarms."
section: "Observability"
tags: ["observability", "request", "histogram", "window", "alert"]
---

# Metrics and service objectives

💡 **In plain English**: A metric isn't a chart; it's a user promise. Four things turn “the p99 is 480 ms” into something usable: an SLI (what you measure), an SLO (target), an error budget (how much you can burn), and an alerting rule that actually pages humans when the budget is nearly gone.

At 02:15 UTC on a Saturday, every infrastructure dashboard across a global e-commerce fleet glows reassuringly green: average CPU across 80 checkout pods sits at `24%`, JVM heap is `41%`, PostgreSQL primary IOPS is `18%`, and the fleet-wide HTTP `5xx` error rate is `0.08%`—comfortably under the team's static `1.0%` PagerDuty alarm. Not a single alert fires.

At 08:30 UTC, the European GM calls in panic: an expired mTLS certificate on the German payment acquirer caused **100% of German checkouts** to fail (`96%` returning `HTTP 200 OK` with `{ "outcome": "ACQUIRER_UNREACHABLE" }` and `4%` returning `502`) for six hours straight! Because Germany represented only `3%` of global traffic at 02:15 UTC, global fleet error averages diluted a total regional blackout into invisible background noise—while the on-call engineer had muted Slack warnings days earlier after suffering four sleepless nights of false `"Pod CPU > 80% for 2m"` pages that harmed zero customers!

A Principal Architect replaces noisy machine-symptom alarms (`CPU`, `RAM`, broken percentile averages) with user-centric **Service Level Indicators (SLIs)**, **Service Level Objectives (SLOs)**, and **Multi-Window, Multi-Burn-Rate (MWMBR) Error Budget Alerts**. You measure the exact promise made to users across meaningful regional/functional slices, aggregate true latency distributions via mergeable histograms, enforce strict label cardinality ceilings so your time-series database never crashes under load, and page a human **if and only if** user error budget is burning fast enough to threaten your reliability contract.

::request-flow{notes="Classify one operation against the service objective.|Place latency in a compatible distribution bucket.|Aggregate observations for a defined period.|Notify operators when budget consumption is unsustainable." actions="Measure,Group,Signal,Count" fork="2" branch="Error counter" reason="Track bad outcomes" steps="Request/Histogram/Window/Alert"}
::

::scale-bars{title="Machine gauges green at 02:15 UTC while German checkout died" bars="Avg pod CPU,24,80 checkout pods|JVM heap,41,quiet dashboard|Postgres primary IOPS,18,green across the fleet|Fleet 5xx rate,0.08,static alarm set at 1.0|German acquirer failures shown as 200 OK,96,only 4% surface as 502"}
::

> **Quick Prediction**: Each of your 20 API pods computes its own local `p99` request latency every minute and exports `instance_latency_p99_ms`. Can your dashboard recover the true user-facing fleet `p99` by taking `avg(instance_latency_p99_ms)` (or `max`) across the 20 pods?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No—percentiles are non-additive order statistics and lose sample-weight information!** Suppose 1 degraded pod receives `80%` of sticky traffic at `p99 = 1,800 ms` while 19 lightly loaded pods sit at `p99 = 20 ms`: `avg(instance_p99)` reports a healthy **`109 ms`** while real customers suffer **`1,800 ms`** timeouts! Conversely, `max(instance_p99)` pages you whenever a single pod handles `1` slow warmup request out of `100,000` fleet requests. To compute an accurate fleet percentile, every pod must export **compatible histogram buckets (`le` counts or native exponential buckets)** that you **sum across pods first** before deriving the quantile.
>
> </details>

## Production Topology & Component Wiring

A production metrics and SLO architecture separates lock-free nanosecond in-memory counting on the request hot path from out-of-band scraping, recording-rule pre-aggregation, and dual-window burn evaluation:

1. **Boundary + App Dual Instrumentation (`Edge Envoy / ALB` + `In-Process OpenTelemetry / Prometheus SDK`)**:
   - Inside the application process, completing an operation increments **pre-allocated lock-free atomic counters** (`checkout_attempts_total`, `checkout_good_outcomes_total`) and a **latency histogram** in `~40 nanoseconds` of local RAM—zero network calls or blocking locks on the user thread.
   - **Critical Placement Rule**: Always measure availability SLIs at the **outermost L7 ingress proxy (Envoy / ALB)** *in addition* to internal business outcome counters! If all 80 app pods get OOM-killed or saturate their TCP listen backlog, in-app counters stop incrementing (`0 errors / 0 requests`), whereas Envoy keeps running and accurately records every `502 / 503 / 504` against your error budget!

2. **Local Scrape & Cardinality Guard (`OTel Collector` / `Prometheus Agent DaemonSet`)**:
   - Scrapes `/metrics` every `15s` over pod loopback/cluster LAN, attaches verified Kubernetes topology labels (`cluster`, `zone`, `pod`, `deployment_version`), enforces `sample_limit` + metric relabeling rules to drop rogue unbounded labels before storage, and buffers `15–30 minutes` of compressed WAL on node disk to survive network partitions.

3. **Horizontally Sharded TSDB & Recording Rules (`Prometheus` + `Grafana Mimir` / `Thanos` / `VictoriaMetrics`)**:
   - Maintains active 2-hour time series in an in-memory **Head Block** backed by NVMe WAL, compacting immutable Gorilla/XOR-compressed blocks (`~1.5 bytes/sample`) to S3 for 13-month historical retention.
   - **Recording Rules** run every `30s` to pre-aggregate raw pod series (`150 pods × 16 buckets = 2,400 series`) into compact SLI ratio series (`job_route_region:sli_error_ratio:rate5m`, `:rate30m`, `:rate1h`, `:rate6h`), keeping alert evaluation instantaneous (`<10 ms`).

4. **Multi-Window Multi-Burn-Rate Alert Pipeline (`Rule Evaluator` → `Alertmanager` → `PagerDuty` + `Deadman Heartbeat`)**:
   - Pairs a **long budget-significance window** with a **short still-broken-right-now confirmation window** (`1h AND 5m` for `14.4×` critical burn; `6h AND 30m` for `6×` high burn), deduplicates alerts across HA evaluation replicas, and continuously pulses an external **Dead Man's Snitch** heartbeat so a dead monitoring cluster pages SRE immediately!

## Technology Choices & Critical Parameters

Getting observability math right comes down to five non-negotiable configuration choices across histograms, label schemas, SLI definitions, and burn-rate windows.

| Observability Dimension | Production Standard | Critical Parameter | Recommended Setting & Behavior at Limit |
|---|---|---|---|
| **Histogram Representation** | Prometheus Classic (`le` buckets) or **Native Exponential Histograms** | Bucket Placement Around SLO Target (`e.g., 600ms`) | Place explicit classic buckets bracketing your SLO (`0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 1.0, 2.5, 5.0`s) or use Native Exponential Histograms. Even better for latency SLOs: **count requests with `duration <= 0.6s` directly as a boolean "fast & good event" counter**, eliminating linear bucket-interpolation error entirely! |
| **Label Cardinality Budget** | Strict Bounded Enum Allowlist | Total Combinatorial Product (`< 5,000` series/metric) & `sample_limit: 50000` | Allowed labels: `service`, `route_template` (`/orders/{id}`), `method`, `status_class`, `region`, `payment_method`. **Forbidden in TSDB**: `user_id`, `tenant_id`, `order_id`, `client_ip`, `email`, raw URL path! Use **Exemplars (`trace_id`)** + Structured Logs for high-cardinality drill-down. |
| **SLI Ratio Formula** | $\frac{\text{Good Eligible Events}}{\text{Total Valid Eligible Events}}$ | Semantic Business Validation & `4xx` Filtering | Exclude client syntax/auth mistakes (`400`, `401`, `404`, `422`, `429` rate-limited bots). **Count HTTP `200 OK` responses carrying gateway/internal failure codes (`ACQUIRER_UNREACHABLE`, empty fallback error) as BAD outcomes!** |
| **MWMBR Paging Windows** | Google SRE Multi-Window Burn Rates | Fast Page: `14.4×` (`1h` + `5m`); Slow Page: `6.0×` (`6h` + `30m`); Ticket: `3.0×` (`1d` + `2h`) | `14.4×` burns `2%` of 30-day budget in `1h` (pages in `<1–3m` on severe outages, resolves `5m` after fix!). `6.0×` burns `5%` of 30-day budget in `6h`. Eliminates both flapping 1-minute blips and 55-minute stale alerts! |
| **Low-Traffic Market Guard** | Regional / Slice SLO Minimum Denominator | `min_errors >= 5` + Synthetic Canary Transactions (`1–2/min`) | At 3:00 AM in a small market (`3 req/5m`), `1` transient TCP drop = `33%` error rate (`333×` burn on `99.9%`!). Requiring `errors >= 5` over `5m` + running synthetic probes prevents false 3 AM wake-ups while still catching real `100%` regional blackouts in `2.5 minutes`! |

## Capacity & Sizing Math

Let us run both **Error Budget Burn-Rate Math** (proving how MWMBR catches the German payment blackout in 52 seconds) and **TSDB Memory & Storage Sizing** for a **150-pod global checkout fleet**:

### 1. 30-Day Error Budget & Burn-Rate Math (`99.9%` Monthly SLO at `2,000 RPS` Global, `60 RPS` Germany Slice)

- **Global 30-Day Request Volume**: `2,000 req/s × 2,592,000 s (30 days) =` **`5,184,000,000` (5.184B) eligible checkouts**.
- **Allowed Failure Fraction (`1 - 0.999`)**: `0.1%` (`0.001`) → **Monthly Error Budget = `5,184,000` bad checkouts** (or `43.2 minutes` of 100% global blackout).
- **Burn Rate ($B = \text{Observed Error Fraction} \div 0.001$)**:
  - At **`1×` burn (`0.1%` errors)**: consumes `100%` of budget in exactly `720 hours (30 days)`.
  - At **`10×` burn (`1.0%` errors)**: consumes budget **10× faster**, exhausting the entire 30-day allowance in **`72 hours (3 days)`**.
  - At **`14.4×` Fast-Burn Page Threshold (`1.44%` error rate across BOTH `1h` and `5m` windows)**:
    - Consumes $\frac{14.4 \times 1\text{ hr}}{720\text{ hrs}} = \mathbf{2.0\%}$ of the monthly budget per hour (`50 hours` to zero budget).
- **Catching the `60 RPS` Germany Acquirer Blackout (`100%` Regional Failure = `1,000×` Regional Burn!)**:
  - Evaluated purely globally (`60 failed German RPS ÷ 2,000 global RPS = 3.0%` global failure = `30×` burn—if `200 OK` semantic errors are properly counted! Without semantic SLI classification, `4%` `502`s of `3%` traffic = `0.12%` global `5xx`, which barely registers `1.2×` burn and **never pages**!).
  - Evaluated per `(region="DE")` slice (`99.9%` regional SLO, `60 RPS = 216,000 req/hour`):
    - To exceed `1.44%` over the `1-hour` rolling denominator requires `216,000 × 0.0144 = 3,111` failed German checkouts.
    - At `60 failed checkouts/second`, Germany accumulates `3,111` errors in **`3,111 ÷ 60 = 51.8 seconds`** (simultaneously satisfying `5m > 1.44%` and `min_errors >= 5`), **paging on-call in under 1 minute** instead of losing 6 hours of European revenue!

### 2. Prometheus / Mimir TSDB Memory & Disk Sizing (`150 Pods`, `15s` Scrape Interval)

| TSDB Sizing Component | Calculation | Production Footprint |
|---|---|---|
| **Active Series per Pod** | `25` templated routes × `4` status classes × `6` payment providers × `16` histogram bucket series (`9,600`) + `1,400` runtime/DB counters | **`11,000 series / pod`** |
| **Fleet Total Active Series** | `150 pods × 11,000 series` | **`1,650,000` (1.65M) active series** |
| **Scrape Sample Ingestion Rate** | `1,650,000 series ÷ 15s scrape interval` | **`110,000 samples / second`** |
| **TSDB Head Block RAM (2h Window)** | `1.65M series × ~4.2 KB/series` (label index postings + active Gorilla chunk buffers + Go GC) = `6.93 GB` raw × **`2.0×` query/compaction headroom** | **`16 GiB RAM` per Prometheus replica** (`32 GiB` for an HA deduped pair) |
| **Compressed Disk / S3 Storage** | `110,000 samples/s × 86,400 s/day × 1.6 bytes/sample` (XOR delta-of-delta compression) | **`15.2 GB / day`** (`456 GB / 30 days` in S3—under `$12/mo` object storage!) |

## Failure Modes: What Happens When You Skip This

1. **High-Cardinality Label Explosion OOM-Killing Monitoring During an Incident**:
   - *Trigger*: A developer adds `path=req.url` or `user_id=req.userId` to `http_request_duration_seconds_bucket`. On Black Friday, a scanner bot sprays `500,000` distinct random URLs (`GET /wp-admin/random-uuid-...` → `404`), creating `500,000 × 16 = 8,000,000` new time series per pod!

   - *Exact Cascade*: Prometheus Head Block RAM rockets past `64 GiB` in 6 minutes and gets `OOMKilled` by Kubernetes. Upon restart, Prometheus must replay `12 GB` of on-disk WAL (`~20 minutes` of startup replay), immediately hits `64 GiB` RAM again, and enters a permanent crash loop—blinding the entire engineering organization right in the middle of Black Friday!

   - *Architectural Fix*: Map all URLs through your HTTP router's **matched route template** (`route="/products/{slug}"`, collapsing unmatched `404`s into a single constant label `route="UNMATCHED"`), enforce `sample_limit: 50000` per scrape job so one buggy microservice fails its own scrape instead of killing the TSDB, and ban `*_id` labels via CI metric-schema tests.

2. **First-Event Counter Initialization Blind Spot (`rate()` / `increase()` Returns `0`)**:
   - *Trigger*: Your Go/Java service lazily creates label combinations on first occurrence—so `payment_errors_total{acquirer="giropay"}` does not exist in `/metrics` until the first error happens, at which point it appears with value `1` (or `3` inside one scrape interval).

   - *Exact Cascade*: Prometheus `increase(payment_errors_total{acquirer="giropay"}[5m])` needs **at least two data points** (an initial `0` and a subsequent `1` or `3`) inside the window to compute a delta! Moving from `series absent` → `1` is treated as series creation at baseline `1` (`delta = 1 - 1 = 0`), silently dropping the opening burst of errors on low-volume critical paths!

   - *Architectural Fix*: **Pre-initialize all known bounded enum label combinations to `0` at process startup** (`counter.WithLabelValues("giropay").Add(0)`).

3. **Zero-Denominator "Silent Green" During Total Network / Crash Outage**:
   - *Trigger*: An expired ALB TLS certificate or broken BGP/Ingress route drops 100% of external customer traffic before it reaches Envoy or the checkout pods (`http_requests_total` stops incrementing completely).

   - *Exact Cascade*: The PromQL burn-rate ratio `sum(rate(errors[5m])) / sum(rate(requests[5m]))` divides `0 / 0 = NaN`. Because `NaN > 0.0144` evaluates to empty/false, every error-budget alert stays **100% GREEN** while zero customers can reach your website!

   - *Architectural Fix*: Combine MWMBR error alerts with a **Traffic Cliff / Absent-Metric Guard** (`sum(rate(http_requests_total[5m])) < 50` during waking hours, or `absent(up{job="checkout-envoy"})`) AND an **external multi-region synthetic blackbox probe** executing a full canary login/cart flow from outside your cloud provider every 60 seconds.

4. **Pre-Crash Scrape Gap Losing Fatal Spike Evidence**:
   - *Trigger*: One pod receives a poison-pill request that allocates `4 GiB` in `2 seconds` and triggers kernel `OOMKilled` (`SIGKILL`) `4 seconds` after the previous `15s` Prometheus scrape.

   - *Exact Cascade*: Every in-memory counter and histogram update recorded inside that pod during its final `4 seconds` dies instantly with process RAM before the next pull scrape arrives—leaving pod-level error graphs looking spotless!

   - *Architectural Fix*: Rely on **upstream L7 Envoy / Ingress proxy metrics** as the source of truth for request SLIs (Envoy survives the downstream pod crash and records the `502/503` disconnect!) and alert on `increase(kube_pod_container_status_terminated_reason{reason="OOMKilled"}[5m]) > 0`.

## SLO Audit Checklist & Related Chapters

Before trusting your paging pipeline for 24/7 on-call duty, validate four observability guarantees:
- **Outer-Edge Measurement**:
  - Confirm SLIs count failures at the outermost L7 load balancer / Envoy ingress **and** validate semantic `200 OK` business outcomes inside the response handler.
- **Cardinality Ceiling Enforced**:
  - Verify `sample_limit` is active on all scrape targets and zero unbounded entity identifiers (`user_id`, `merchant_id`, raw URL) appear in TSDB label sets.
- **Deadman & Regional Slicing**:
  - Confirm regional/payment-method slices alert independently (protected by a `min_errors >= 5` floor + synthetic heartbeats) and an external Dead Man's Snitch monitors Alertmanager itself.
- **Related Architecture Guides**:
  - Connect SLI math with [Latency and throughput](/architecture/02-latency-and-throughput), [Availability budgets](/architecture/05-availability-budgets), [Structured logs](/architecture/55-structured-logs), [Distributed tracing](/architecture/56-distributed-tracing), and [Incident management](/architecture/57-incident-management).

### Multi-Window Multi-Burn-Rate Reference Schedule (`99.9%` 30-Day SLO)

Deploying Google SRE's standard three-tier MWMBR schedule gives crisp alert urgency mapped directly to remaining monthly error-budget lifetime:

| Alert Tier & Response | Burn Rate Multiplier | Observed Error Rate (`99.9%` SLO) | Long Window | Short Confirmation Window | Monthly Budget Consumed to Fire |
|---|---|---|---|---|---|
| **P1 Critical Page (`24/7 Wake-Up`)** | **`14.4×`** | `>= 1.44%` | `1 hour` | `5 minutes` | **`2%` of 30-day budget** (`50h` to total exhaustion) |
| **P2 High Page (`Wake-Up / Urgent`)** | **`6.0×`** | `>= 0.60%` | `6 hours` | `30 minutes` | **`5%` of 30-day budget** (`5d` to total exhaustion) |
| **P3 Ticket (`Business Hours Only`)** | **`1.0× – 3.0×`** | `>= 0.10% – 0.30%` | `3 days (72h)` | `6 hours` | **`10%` of 30-day budget** (`10–30d` slow leak) |

## 💡 Tips & Tricks

- **Latency**: `histogram_quantile(0.99, ...)` estimates `p99` by assuming requests are distributed *uniformly* inside the winning bucket (`e.g., between 0.5s and 1.0s`), which can misstate true `p99` by `±200 ms`! For SLO burn alerts (`"99.5% of requests complete < 600ms"`), increment a direct boolean counter `http_requests_good_latency_total` whenever `duration_ms <= 600`—giving **100% exact, zero-interpolation error-budget math** at 1/16th the series cardinality!

- **Debuggability**: Configure your histogram instrumentation to attach OpenTelemetry **`trace_id` Exemplars** to slow/failed bucket increments. When an MWMBR page wakes an engineer at 03:00, one click on the red spike dot in Grafana opens the exact distributed trace showing which SQL lock or payment acquirer caused the burn!

- **Architecture**: Never promise external customers a `99.99%` (`4.3 min/month` downtime) SLO if your synchronous critical path hits Auth (`99.95%`) → Checkout DB (`99.95%`) → Fraud API (`99.9%`) in series: $0.9995 \times 0.9995 \times 0.9990 = \mathbf{99.80\%}$ (`86.4 min/month` structural ceiling!). Either relax the promised SLO to `99.5%` or remove synchronous dependencies (circuit-break Fraud API with local fallback rules; cache Auth public keys locally).

- **Operations**: Agree with Product leadership in peacetime that exhausting `100%` of the 30-day error budget triggers an automatic sprint pivot from feature launches to reliability hardening (canary automation, timeouts, chaos tests) until budget replenishes.

- **Sizing**: Separate **short-interval SLI scraping (`15s`)** from **verbose infrastructure/JVM diagnostic metrics (`60s`)** via separate scrape jobs—cutting TSDB ingestion rate and S3 storage costs by `60–70%` while preserving `<60s` paging reaction times on customer-facing SLOs!

## ⚠️ Edge Cases & Gotchas

- **Timeout Mismatch**: If your mobile app aborts HTTP requests at `2,000 ms` (`AbortController` / client timeout) while your backend finishes committing and returns `HTTP 200 OK` at `3,200 ms` without checking client context cancellation, a pure status-code SLI counts that request as a **success** while the user saw a failure spinner! Always unify availability **and** latency (`status == good AND duration <= client_timeout_budget`) in your Good Event definition.

- **Retry Skew**: If 1 real user hits a `503` and their SDK automatically retries `4` times in `500 ms` (all 5 failing), request-based SLIs count **`5` burned error-budget events** for 1 frustrated click—accelerating burn 5× during retry storms (helpful for fast paging, though customer-impact postmortems should deduplicate by `operation_id`).

- **Pushgateway Trap**: Pushing per-pod metrics into `Prometheus Pushgateway` breaks `up == 0` staleness detection (dead pods leave frozen ghost metrics forever!) and creates a single-point-of-failure bottleneck. Reserve push metrics strictly for short-lived cron/batch completion timestamps with explicit TTL cleanup.

- **Aggregation Loss**: When writing Prometheus recording rules (`job:sli_errors:rate5m`), ensure your `sum by (job, region, route)` preserves every dimension your Alertmanager routing tree groups by; collapsing `region` in the recording rule re-introduces the exact global-averaging blind spot that hid the 6-hour German outage!

- **Queue Delay Blindness**: Measuring HTTP/worker execution time *only* from when a background worker dequeues a job from Kafka/SQS (`process_duration = 40ms`) completely misses that the job sat waiting **45 minutes in a backed-up queue**! For asynchronous workflows, your end-to-end latency SLI **must measure `now() - event.enqueued_at_timestamp`** (`queue_wait + processing_time`).

## 🧠 Spot the Architecture Flaw

A B2B payments platform commits to a **`99.95%` monthly availability SLO** across **`4,000 RPS`** serving **`50,000` active enterprise merchant accounts**.
1. Product asks for *"per-merchant p99 latency and error graphs in Grafana,"* so an engineer tags the main Prometheus histogram `api_request_duration_seconds_bucket` (`15` `le` buckets + `_sum` + `_count` = `17` series) with labels **`{merchant_id, route, method, status_code}`** across `20` templated routes, `2` HTTP methods, and `5` status codes on **`40` API pods**.
2. For PagerDuty alerting, they add one rule: **`avg by (route) (pod_precomputed_p99_ms) > 400` for `3m`**.

Calculate the active time-series count and Prometheus Head Block RAM required when just **10% of merchants (`5,000` merchants)** call an average of **4 routes** (`1.2` methods × `2` status codes) across the 40 pods inside a 2-hour window, and fix all three design errors.

<details>
<summary>Check your reasoning</summary>

**The TSDB Cardinality & RAM Explosion Math**:
- Active unique series inside one 2-hour Head Block window:
  $$5,000\text{ merchants} \times 4\text{ routes} \times 1.2\text{ methods} \times 2\text{ status codes} \times 40\text{ pods} \times 17\text{ histogram series} = \mathbf{32,640,000\text{ active time series!}}$$
  *(And during full daily rotation across 25,000 merchants and more routes, cardinality climbs past **200+ million series**!)*
- At `~4.2 KB` Head RAM per active series: `32.64M × 4.2 KB =` **`137 GB` raw Head RAM** (`~275 GB RAM` with `2×` PromQL query allocation headroom!)—instantly OOM-killing standard Prometheus servers and stalling alert evaluation!

**Fixing All Three Observability Flaws**:
1. **Strip High-Cardinality `merchant_id` from TSDB Labels**: Removing `merchant_id` drops active series from `32,640,000` down to `20 × 2 × 5 × 40 × 17 =` **`136,000` series (`<1.2 GiB` Prometheus RAM—a `240×` reduction!)**. Serve per-merchant latency and error dashboards via **ClickHouse over Canonical Structured Wide-Event Logs** (where 50,000 `merchant_id` values in a columnar `LowCardinality(String)` column compress to single-digit megabytes!).
2. **Stop Averaging Per-Pod `p99`s**: Delete `avg(pod_precomputed_p99_ms)` (which masks hot pods and distorts uneven traffic). Sum raw histogram buckets across pods first (`sum by (le, route, region) (rate(..._bucket[5m]))`) before `histogram_quantile`, or emit an exact `good_requests_under_400ms_total` counter.
3. **Replace the Static `3m` Latency Threshold with MWMBR Error-Budget Alerts**: A `99.95%` monthly SLO allows `0.05%` bad events (`21.6 minutes`/month). Alert using **dual-window burn rates** (`14.4×` = `0.72%` bad-event rate across `1h AND 5m`; `6×` = `0.30%` across `6h AND 30m`) sliced by `(region, route)` so both `5xx` spikes and sustained latency breaches wake on-call strictly when customer budget is at risk.

</details>
