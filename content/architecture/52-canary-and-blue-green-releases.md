---
title: "Canary and blue-green releases"
description: "Limit exposure while comparing versions."
section: "Infrastructure"
tags: ["infrastructure", "traffic split", "new version", "metrics gate", "promotion"]
---

# Canary and blue-green releases

💡 **In plain English**: Canary = release to 1–5% of real traffic; watch business metrics; abort if regression. Blue-green = serve 100% of traffic from one stack while the other runs ready; flip at the proxy. Rolling = replace pods gradually, but mixed version schema risk. Each has different blast radius and rollback cost.

A payments platform ships `v2.14` of its order-creation API on Tuesday afternoon using a default Kubernetes rolling update across 40 pods. Unit tests, contract tests, and staging smoke tests all passed 100%. Four minutes after the rollout finishes, customer support lights up: older Android clients (`v4.8`) send `"discount_amount": null` instead of omitting the key, triggering a strict JSON deserializer panic in `v2.14` that breaks 14% of live mobile checkouts.

Because the rolling update already terminated every `v2.13` pod, rolling back requires re-deploying the old spec, booting 40 cold JVM containers, warming caches, and absorbing 6 minutes of broken mobile revenue (`$180,000` in abandoned carts)—only to discover that `v2.14` also wrote new enum strings into Redis cart caches that `v2.13` cannot deserialize upon rollback!

A Principal Architect strictly separates **deployment** (provisioning new binaries onto compute) from **release** (shifting real production traffic onto the new behavior). By combining **canary progressive delivery** (exposing a statistically valid `1% → 5% → 25% → 100%` cohort to the candidate while comparing real-time error and latency distributions against a fresh baseline control pod) or **blue-green switching** (maintaining a pre-warmed parallel fleet for sub-second L7 routing cutover and instant rollback), you bound the blast radius of unexpected real-world inputs to pennies instead of company-wide outages.

::request-flow{notes="Assign a stable cohort to the candidate release.|Process requests against a backward-compatible schema.|Compare equivalent endpoints and error rates.|Increase traffic gradually and keep rollback possible." actions="Canary,Observe,Approve,Control" fork="1" branch="Stable version" reason="Keep the control cohort" steps="Traffic split/New version/Metrics gate/Promotion"}
::

::scale-bars{title="Blast radius in the first minute by rollout strategy" bars="Rolling update - maxSurge 25%,25,un-gated to 100%|Canary first cohort,2,1-2% of traffic|Blue-Green first shift,10,10% then 100%|Dark shadow mirroring,0,0.0% user impact"}
::

> **Quick Prediction**: Suppose a `5%` canary deploy introduces a subtle rounding bug that writes corrupted ledger balances into PostgreSQL for 8 minutes before your automated metrics gate catches an anomaly and shifts `100%` of HTTP traffic back to the stable version in 400 milliseconds. Did traffic rollback heal the system?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No—routing rollback only reverts stateless compute, never shared persistent state!** Any corrupted rows written to PostgreSQL, poisoned keys cached in Redis, or incompatible messages published to Kafka during those 8 minutes remain permanently live in production (and can even crash the stable version when read!). Every write-path release requires backward/forward-compatible storage schemas, version-tagged mutations (`written_by_version`), and an audited data-reconciliation plan.
>
> </details>

## Production Topology & Component Wiring

A battle-tested progressive-delivery pipeline coordinates L7 sticky routing, unbiased baseline control pods, shared-state compatibility, and automated statistical gates:

1. **L7 Deterministic Traffic Splitter (Envoy / Istio / Linkerd / AWS ALB Weighted Target Groups)**:
   - Operates at Layer 7 (per HTTP request or gRPC stream, **not** Layer 4 TCP connection!) and routes a configurable weight (`e.g., 2%` canary) using a **consistent sticky hash** on `HMAC(user_id)` or a signed `X-Canary-Bucket` cookie.
   - Stickiness ensures a customer assigned to the `2%` canary stays on `v2.14` across their entire multi-page checkout journey instead of flip-flopping between `v2.14` and `v2.13` on every click.

2. **Paired Fresh Baseline Pod vs Candidate Canary Pod (Eliminating Warm-Fleet Bias)**:
   - Never compare `1 freshly booted Canary pod (v2.14)` directly against `49 Stable pods (v2.13)` that have been running for 9 days with fully JIT-compiled hot loops and 100%-warm local caches—a fresh pod *always* looks slower for its first few minutes!
   - Instead, the progressive delivery controller (**Argo Rollouts** or **Flagger**) boots **two equal fresh cohorts simultaneously**—for example, `2%` routed to fresh **`v2.13-baseline`** pods and `2%` routed to fresh **`v2.14-canary`** pods (while `96%` stays on `v2.13-stable`), guaranteeing a pure apples-to-apples comparison of code differences without cold-start or per-pod RPS skew.

3. **Blue-Green Parallel Fleet (Alternative Atomic Cutover Wiring)**:
   - When mixed-version external coexistence is undesirable or instantaneous whole-fleet rollback is mandatory, the platform boots a full-sized parallel **`Green` (`v2.14`, 40 pods)** environment alongside live **`Blue` (`v2.13`, 40 pods)**, warms `Green` using read-only shadow traffic or synthetic warmers, and shifts L7 Envoy/ALB target weights (`10% → 50% → 100%` over 60–180 seconds).
   - Crucially, **`Blue` remains running, warm, and untouched for a 30–60 minute soak window** after cutover so rolling back requires zero image pulls and zero container cold boots—just a `<500 ms` Envoy weight flip back to `100% Blue`!

4. **Shared Persistence & Queue Boundary (PgBouncer → Postgres, Redis, Kafka)**:
   - Both `Blue`/`Green` (or `Stable`/`Canary`) talk to the **same** live database primary (through **PgBouncer** so doubling pod count during Blue-Green overlap does not double Postgres backend connections!), the **same** Redis cluster (using additive schema evolution or version-namespaced cache keys like `cart:v2:{id}`), and **up-front migrated consumers** on Kafka/SQS topics.

5. **Automated Metrics & Business-SLI Gate (Prometheus / Datadog → Rollout Controller)**:
   - At every step (`2% → 10% → 25% → 50% → 100%`), an automated `AnalysisRun` queries L7 `5xx` error ratios, gRPC status failures, merged histogram `p95`/`p99` latency, **and domain conversion counters** (`orders_authorized / payment_attempts`), aborting back to `0%` canary within seconds if either technical or business SLIs regress.

## Technology Choices & Critical Parameters

Choosing the right progressive-delivery mechanism—and matching traffic percentage to pod replica density and statistical sample minimums—prevents false rollbacks and silent canary bypasses.

| Release Strategy / Component | Best Production Fit | Critical Parameter | Recommended Setting & Behavior at Limit |
|---|---|---|---|
| **Canary Progressive Delivery** (Argo Rollouts / Flagger + Envoy) | High-traffic microservices (`>100 RPS`) where `+100%` Blue-Green compute cost is wasteful | Step Schedule & **Replica-to-Weight Parity** | Steps: `2% (10m) → 10% (10m) → 25% (15m) → 50% (15m) → 100%`. **Always match pod share to traffic share** (`10%` traffic needs `10%` of baseline replicas!), or you overload the canary pod and trigger fake latency aborts! |
| **Blue-Green Cutover** (ALB Weighted Target Groups / Envoy) | Monoliths, low-RPS critical B2B services, strict single-version APIs | Pre-Warming Ramp & Standby Soak (`30–60m`) | Requires **2× compute capacity** and **2× app-side DB pool connections** during overlap. Shift L7 weights (`10% → 50% → 100%` over `2m`), **never via DNS TTL** (clients ignore short DNS TTLs for 15–30 minutes!). |
| **Traffic Shadowing / Dark Launch** (Envoy `request_mirror_policies`) | Major DB engine migrations, search/ranking rewrites, ML inference replacements | Mirror Percentage (`5–25%`) & Mutation Sandbox | Envoy asynchronously clones live read traffic to `v2` and drops `v2`'s response (`0%` customer blast radius!). **Strictly block or mock outbound mutations** (Stripe charges, emails, primary DB writes) in shadowed `v2`! |
| **gRPC / HTTP/2 Routing** | Internal microservice mesh calls | L7 Per-Stream Routing vs `MAX_CONNECTION_AGE` | Kubernetes `ClusterIP` balances only L4 TCP handshakes—persistent gRPC connections send **`0%` traffic** to new canary pods! Use an L7 mesh proxy (Envoy/Linkerd) or set server `MAX_CONNECTION_AGE = 120s` (±10% jitter). |
| **Statistical Gate** | Automated Rollout Analysis | Minimum Sample Floor (`>= 1,000 reqs`) & Per-Route Slice | Require `min_requests >= 1,000` (and verify `canary_rps > 0`!) before promoting. Check **per-endpoint error rates** so a 100%-broken rare `/refund` route isn't hidden inside healthy `/catalog` volume! |

## Capacity & Sizing Math

A Principal Architect runs two mandatory calculations before trusting any canary or Blue-Green pipeline: **Statistical Detection Power** (how many minutes must each canary step run to catch a regression?) and **Blue-Green Surge Infrastructure Sizing**.

### 1. Canary Sample Volume & Rare-Route Blindness (`2,000 RPS` Checkout API)

- **Fleet Aggregate Volume**:
  - At `2,000 RPS`, a **`2%` canary** receives **`40 RPS`** (`2,400 req/min` = **`12,000 requests` in a 5-minute observation step**).

- **Aggregate Statistical Power (Rule of Three — `95%` Confidence)**:
  - Observing `0` unexpected errors across $N = 12,000$ requests bounds true regression probability below $3 / 12,000 = \mathbf{0.025\%}$—more than enough to catch a `1%` (`120 errors / 5m`) or `0.5%` (`60 errors / 5m`) bug on primary checkout!

- **The Rare-Route Trap (Why Aggregate Gates Fail)**:
  - Suppose `/checkout/sepa-direct-debit` represents **`0.4%` of global traffic** (`8 RPS` fleet-wide).
  - Inside a `2%` canary, `/checkout/sepa-direct-debit` receives only `8 × 0.02 =` **`0.16 RPS` (`48 requests` in 5 minutes)**!
  - Even if `v2.14` breaks SEPA Direct Debit **100%** (`48 errors out of 48 requests`), look at the canary's **overall service error rate**: `48 errors ÷ 12,000 total canary requests =` **`0.40%`**, which silently **passes** a standard `1.0%` service-level error threshold and promotes a 100%-broken payment method to all of Europe!
  - **Sizing Rule**: Group canary SLI gates **by route (`sum by (route)` with a minimum denominator floor or synthetic canary traffic injecting `5 req/min` per critical payment method)** so rare high-value endpoints reach `>= 100` tested requests before 100% promotion.

### 2. Blue-Green Compute & PgBouncer Connection Sizing (`60-Pod` Fleet)

| Resource Dimension | Steady State (`Blue` Only) | Blue-Green Overlap (`Blue` + `Green` Warm for `45m`) | Infrastructure Requirement |
|---|---|---|---|
| **Pod Replicas & Compute** | `60 pods × (2 vCPU, 4 GiB)` = **`120 vCPU, 240 GiB`** | `120 pods` = **`240 vCPU, 480 GiB`** | Cloud vCPU quota & Karpenter node limits must permit **`2.0×` peak compute** without hitting AWS regional vCPU limits. |
| **App-Side DB Pool Sockets** | `60 pods × 20 pool size` = **`1,200 sockets`** | `120 pods × 20` = **`2,400 sockets`** | Direct Postgres (`max_connections = 1,500`) **crashes at pod #76!** Must route through **PgBouncer (`transaction` mode, `max_client_conn = 5,000` → `120` backend Postgres connections)**. |
| **Redis & Singleton Workers** | `60 pods` polling / reading | `120 pods` live | Gate background cron/outbox schedulers on an explicit `ACTIVE_COLOR=green` flag or distributed lease so jobs don't fire **twice** during the 45-minute soak! |

## Failure Modes: What Happens When You Skip This

1. **Poison-Pill Shared State Corruption (Rollback Crash Loop)**:
   - *Trigger*: `v2.14` canary (`5%` traffic) serializes an updated Protobuf/JSON user-session object into shared Redis key `sess:{user_id}` with a renamed field (`tier_level` instead of `plan_tier`) and writes `status = 'PENDING_3DS2'` to PostgreSQL. Eight minutes later, an unrelated latency alert rolls traffic `100%` back to `v2.13`.

   - *Exact Cascade*: Traffic is back on `v2.13`, yet every customer touched by that `5%` canary over those 8 minutes (`~4,800` active high-intent buyers!) now triggers fatal `NullPointerException` / `UnknownEnumException` crashes on **`v2.13`**, locking them out of their accounts until Redis keys expire or engineers manually scrub SQL rows!

   - *Architectural Fix*: Enforce **backward- and forward-compatible schemas** (never rename/delete serialized keys in one jump; use tolerant enum fallbacks), namespace incompatible cache structures by schema version (`sess:s2:{user_id}`), and record `created_by_version` on mutated DB rows for surgical post-rollback repair.

2. **Zero-Traffic "Ghost Green" Canary Promotion**:
   - *Trigger*: An engineer updates a Kubernetes pod label (`version: v2.14.0`) that accidentally mismatches the Istio `DestinationRule` subset selector (`version: v2-14-0`), or tests a gRPC service behind an L4 `ClusterIP` where long-lived HTTP/2 connections stay pinned to old pods.

   - *Exact Cascade*: The canary pod receives **`0` requests** for 30 minutes. Because `0 errors / 0 requests` triggers no `error_rate > 1%` alarm in a poorly written PromQL gate (`NaN > 0.01` is `false`!), Argo Rollouts marks all four canary stages **PASSED** and replaces 100% of the stable fleet at once—detonating a startup crash across 100% of production!

   - *Architectural Fix*: Every automated canary gate **must assert minimum observed traffic first**: `sum(rate(http_requests_total{role="canary"}[2m])) >= 0.8 * expected_canary_rps`. No traffic = automatic `AnalysisRun` failure!

3. **Cold-Fleet Instant Blue-Green Cutover Stampede**:
   - *Trigger*: At `6,000 RPS` peak traffic, an operator flips ALB traffic `100% Blue → 100% Green` in a single instant step onto 60 freshly booted Java/Node/Python `Green` pods that have never processed a request.

   - *Exact Cascade*: All 60 `Green` pods simultaneously hit cold JIT compilation, cold local L1 in-memory caches (sending `10×` normal read QPS to Redis and Postgres!), and cold outbound TLS handshakes to payment gateways. Response latency spikes from `30 ms` to `4,000 ms`, callers time out and retry (`6,000 → 18,000 RPS`), and `Green` collapses completely—even though the new code had zero bugs!

   - *Architectural Fix*: Pre-warm `Green` with **shadow read mirroring** or warmup probes before shifting live traffic, and ramp Blue-Green L7 weights across 3 quick steps (`10%` for 60s → `50%` for 60s → `100%`) rather than a `0 → 100%` cliff.

4. **Producer-Before-Consumer Queue Schema Skew**:
   - *Trigger*: A `5%` API canary (`v2.14`) publishes a new `OrderCreated` Kafka/SQS event format, while `95%` of asynchronous fulfillment worker pods are still running `v2.13`.

   - *Exact Cascade*: `v2.13` queue consumers pull the `v2.14` message, fail deserialization, retry 5 times, and route paid orders into the Dead-Letter Queue without shipping packages—silently losing fulfillment while HTTP API metrics stay `100%` `200 OK`!

   - *Architectural Fix*: Roll out **tolerant/v2 message consumers to `100%` FIRST**; only enable new producer event fields in a subsequent release (or via feature flag) once zero `v1` consumers remain active.

## Release Readiness Checklist & Related Chapters

Before turning on automated canary promotion or Blue-Green traffic switching for any tier, audit four safeguards:
- **Replica-to-Weight Parity**:
  - Verify `CanaryReplicas >= ceil(BaselineReplicas × CanaryWeight)` at every rollout step so per-pod CPU and connection concurrency match 1:1.
- **Non-Zero Traffic Gate**:
  - Test your `AnalysisRun` against a deliberately disconnected canary pod and verify the rollout **fails closed** instead of promoting `0 / 0` traffic.
- **Backward-Compatible Shared State**:
  - Confirm Redis keys, Kafka event schemas, and PostgreSQL columns written by `v(N+1)` deserialize cleanly on `v(N)` during a forced rollback test.
- **Related Architecture Guides**:
  - Combine progressive delivery with [Load balancing](/architecture/17-load-balancing), [Connection pools](/architecture/47-connection-pools), [Schema migration without downtime](/architecture/53-schema-migration-without-downtime), and [Metrics and service objectives](/architecture/54-metrics-and-service-objectives).

### Release Strategy Decision Matrix

Select your rollout pattern by matching the service's traffic volume, state-coupling risk, and surge-compute budget:

| Rollout Strategy | Peak Compute Overhead | Blast Radius on First Minute | Rollback Speed | Mixed-Version State Coexistence? |
|---|---|---|---|---|
| **Rolling Update (`maxSurge: 25%`)** | `+25%` pods | `25% → 100%` (un-gated) | Slow (`2–8 min` re-deploy) | Yes (`v1` + `v2` active together) |
| **Canary (`2% → 10% → 50% → 100%`)** | `+4–10%` pods (`canary` + `baseline`) | **`1–2%` cohort** | Instant (`<1 s` Envoy weight `0%`) | Yes (`v1` + `v2` active for `30–60m`) |
| **Blue-Green (`Warm Parallel Fleet`)** | **`+100%` pods (`2.0×` fleet)** | `10% → 100%` rapid shift | Instant (`<1 s` flip to warm `Blue`) | Brief (`1–3 min` drain overlap) |
| **Dark Shadow Mirroring** | `+10–100%` read compute | **`0.0%` user impact** (responses discarded) | Instant (disable mirror rule) | Read-only (mutations must be sandboxed) |

## 💡 Tips & Tricks

- **Architecture**: Use **Canary / Blue-Green** to verify **binary & infrastructure health** (no panics, memory leaks, thread-pool deadlocks, or p99 regressions), and use **Runtime Feature Flags** to roll out **product business logic** to internal staff → beta tenants → 100% of users. Toggling a feature flag in Edge KV/Redis reverts a bad product flow in `<2 seconds` without rolling back security patches or binary deploys!

- **Operations**: Monitor **business conversion SLIs**, not just HTTP `5xx`! A broken checkout button validation or an accidental empty array `{ "payment_methods": [] }` returns **`HTTP 200 OK` in `3 ms`**! Include domain-level rate invariants (`rate(orders_placed_total[5m]) / rate(checkout_views_total[5m])` within `±20%` of baseline control cohort) in your automated rollout gate.

- **Frontend Safety**: When rolling out React/Vue/Next.js frontends via Canary or Blue-Green, browsers holding `index.html` from `Blue` will fetch lazy-loaded JS/CSS chunks (`/assets/Cart.a19f2.js`) while routed to `Green`! Push immutable hashed static bundles to **S3 + CDN before shifting compute traffic**, and retain old hashed bundles in S3/CDN for **at least 14–30 days** so open browser tabs never `404` (`ChunkLoadError`).

- **Safety**: Configure an internal **Dogfood Ring ("Ring 0")** before `1%` public canary using Envoy header routing (`if X-Employee-Org == "internal" || cookie("dogfood") == "1" → route 100% to Canary`) for 15 minutes before exposing external customer traffic.

- **Latency**: Always evaluate canary latency gates using **non-parametric distribution checks** (such as Mann-Whitney U or bucketed threshold exceedance rates like `% of requests > 400ms`) paired against a **freshly booted baseline pod** so JIT warmup and GC cycle differences never trigger false-positive aborts.

## ⚠️ Edge Cases & Gotchas

- **Failover Trap**: Flipping `CNAME api.company.com` with `TTL = 30s` is an anti-pattern for Blue-Green rollback. Legacy JVM clients, corporate Squid proxies, mobile OS resolvers, and open HTTP keep-alive pools routinely pin the old IP for **10–45 minutes** after you revert DNS! Always perform Blue-Green weight switching inside an L7 proxy / cloud load balancer whose upstream pool you control instantaneously.

- **Connection Pinning**: Shifting Envoy routing weights from `Blue` to `Green` affects **new** connections/requests, leaving 200,000 existing WebSocket clients connected to `Blue` for hours! Implement a graceful **server-initiated reconnect jitter** (`GOAWAY` / custom `"reconnect_within_ms": rand(0, 120000)` control frame) before terminating `Blue` so all 200,000 clients don't thunder onto `Green` at the exact same second when `Blue` pods finally shut down.

- **Migration Hazard**: If `v2.14` runs `ALTER TABLE` automatically inside its Kubernetes `initContainer` on boot, booting a **`1%` canary (`1 pod`) immediately mutates the shared production database for the `99%` stable fleet!** Database schema expansion must run as an explicit, backward-compatible precede pipeline stage.

- **Autoscaler Conflict**: If Horizontal Pod Autoscaler (HPA) scales `Blue` based on CPU utilization, shifting traffic to `Green` causes `Blue` HPA to immediately scale `Blue` down from `60 pods` to `minReplicas: 4`—destroying your instant warm rollback safety net if `Green` fails 10 minutes later! Pin `Blue` replica count static during the `30–60m` rollback soak window before decommissioning.

- **Multi-Hop Trace Contamination**: In a deep microservice call graph (`Gateway → Cart → Pricing → Inventory`), if `Cart`, `Pricing`, and `Inventory` all run independent `5%` canaries simultaneously without propagating a unified `baggage: canary-experiment-id`, debugging which combination of versions caused a `500` becomes combinatorially impossible. Serialize high-risk service rollouts or isolate canary headers per service!

## 🧠 Spot the Architecture Flaw

A media-streaming API runs **`50` stable pods (`v1.8`)** serving **`5,000 RPS`** (`100 RPS` per pod at `65%` CPU, `p99` latency `45 ms`; load testing showed individual pods saturate CPU and spike past `300 ms` whenever per-pod traffic exceeds `145 RPS`).
- To test `v1.9` conservatively, an engineer configures an Envoy canary split routing **`5%` of live traffic** to a **single `v1.9` canary pod (`replicas: 1`)**, with an automated Prometheus gate: **`abort if canary p99 > 80 ms for 2m`**.
- Ninety seconds after shifting `5%` to `v1.9`, the canary pod's CPU pegs at `99%` and `p99` hits **`410 ms`**, triggering an automatic rollback! The team spends three days profiling `v1.9` for a CPU regression and finds zero code changes that could explain a `9×` latency jump.

Show the exact per-pod RPS math error that sabotaged the canary, and give the general formula for sizing canary replicas at any traffic weight.

<details>
<summary>Check your reasoning</summary>

**The Per-Pod Load-Density Math Error**:
1. In the `50-pod` `v1.8` baseline fleet, `5,000 RPS ÷ 50 pods =` **`100 RPS` per pod** (`65%` CPU, safely below the `145 RPS/pod` saturation knee).
2. `5%` of `5,000 RPS` equals **`250 RPS`**.
3. Routing `250 RPS` onto **`1` single canary pod** forced that lone pod to handle **`250 RPS`—`2.5×` the load of a normal production pod** and `72%` above its `145 RPS` physical CPU saturation ceiling! Meanwhile, the 50 stable pods actually dropped to `4,750 ÷ 50 = 95 RPS/pod` (`p99 = 42 ms`). There was zero bug in `v1.9`; the engineer simply crushed 1 pod with `2.5` pods' worth of traffic!

**The Architectural Formula**:
Always preserve **equal per-pod request density** between Baseline and Canary cohorts:
$$\text{Canary Replicas} = \lceil \text{Total Fleet Replicas} \times \text{Canary Traffic Weight} \rceil$$
- With `1` canary pod against a `50-pod` fleet, maximum unbiased canary traffic weight is `1 / (50 + 1) ≈` **`2.0%` (`100 RPS`)**.
- To run a **`5%` (`250 RPS`)** or **`6%` (`300 RPS`)** canary step against a `50-pod` (`100 RPS/pod`) fleet, boot **`3` canary pods** (plus **`3` fresh baseline control pods** also receiving `6% = 300 RPS`), giving every canary and baseline pod the exact **`100 RPS/pod`** production density!

</details>
