---
title: "Circuit breakers and graceful degradation"
description: "Stop optional calls from consuming the whole request budget."
section: "High availability"
tags: ["high availability", "checkout", "deadline", "recommendation call", "fallback"]
---

# Circuit breakers and graceful degradation

💡 **In plain English**: Four things protect you from a slow optional dependency killing your core path: (1) *deadline propagation* so the caller's clock stays in charge, (2) *bulkheads* so the optional call can only ever hold 5 slots out of 64, (3) *circuit breakers* so after the breaker trips, retries cost 0.1 ms instead of 80 ms, and (4) a *cheap local fallback* so users don't notice at all.

Nobody ever abandoned a $400 shopping cart because the *"Customers Who Bought This Also Viewed"* carousel failed to load. Yet across real production postmortems, optional personalization carousels, loyalty-points preview banners, and social-proof badge microservices take down core revenue checkout dozens of times a year.

How does a non-essential side widget murder a tier-0 payment pipeline? **Shared concurrency pools and generous default timeouts.** Suppose your checkout service runs a 200-worker pool and calls the Recommendation API using a standard 5-second HTTP client timeout. Under normal load (`300 checkouts/second`), Recommendations responds in `15 ms`, occupying on average $300 \times 0.015 = \mathbf{4.5\text{ workers}}$ (barely 2% of capacity). Then a bad ML model deploy causes Recommendations to hang silently instead of refusing TCP connections. Within **0.67 seconds** ($200\text{ workers} / 300\text{ req/s}$), all 200 checkout workers sit parked waiting 5 seconds for product suggestions! Health probes queue behind stuck workers, new buyers cannot submit credit cards, and automatic retries hammer the dying Recommendation cluster 3× harder.

A Principal Architect enforces **strict fault isolation by business criticality**: optional dependencies receive sub-100 ms propagated deadlines, isolated bulkhead concurrency caps, fast-tripping circuit breakers, and zero-cost local fallbacks—so a burning sidecar feature drops cleanly in under 1 millisecond without touching core transaction capacity.

::request-flow{notes="Reserve the main budget for the order itself.|Limit the time an optional feature can consume.|Isolate recommendation calls in their own worker pool.|Omit the panel without bypassing checkout checks." actions="Budget,Call,Timeout,Skip" fork="2" branch="Skip panel" reason="Circuit is open" steps="Checkout/Deadline/Recommendation call/Fallback"}
::

::scale-bars{title="Recommendation-call slot pressure on a 64-slot pod" bars="Default 3s timeout + 1 retry,100,wants 300 of 64 slots|Tight 80ms deadline only,31,20 of 64 slots at 5x spike|80ms deadline + 6-slot bulkhead,9,hard cap 6 slots|Breaker OPEN + 0.1ms local fallback,0,zero slots once tripped"}
::

**Quick thought experiment** · Your API gateway enforces a **1,000 ms end-to-end SLA** on checkout. Checkout calls three services sequentially: Fraud Scorer (takes `650 ms` today due to load), Inventory Lock (`200 ms`), and Gift-Wrap Promo Banner (configured with a fixed `300 ms` timeout). Why is a fixed `300 ms` timeout on Gift-Wrap broken even though 300 ms sounds conservative, and what happens if the gateway disconnects at `1,000 ms`?

<details>
<summary>Check your reasoning</summary>

After `650 ms + 200 ms = 850 ms`, only **150 ms remains** in the user's 1,000 ms SLA budget! Starting a fixed `300 ms` Gift-Wrap call allows Gift-Wrap to stall for 220 ms, causing the API gateway to abort the entire user checkout with `504 Gateway Timeout` at `1,000 ms`—even though Fraud and Inventory already succeeded! Services must propagate **remaining deadline budgets** (`grpc-timeout` / deadline headers minus a reserve floor for response serialization): if remaining budget is `< 120 ms` after Inventory commits, skip optional Tier-2 calls immediately (`0 ms`) and return the completed order!

</details>

## Production Topology & Component Wiring

Graceful degradation wires **four defensive isolation layers** between core user journeys and every internal or external downstream call:

### 1. Ingress Deadline & Priority Classifier (Envoy / API Gateway)
Stamps every arriving request with an absolute **end-to-end deadline** (e.g., `x-deadline-epoch-ms`) and a **criticality class** (`TIER_0_CHECKOUT`, `TIER_1_BROWSE`, `TIER_2_WIDGET`, `TIER_3_BATCH`). When downstream services approach saturation, load shedding ([backpressure and admission control](/architecture/20-backpressure-and-admission-control)) drops Tier-3 and Tier-2 requests at the door while preserving 100% of Tier-0 capacity.

### 2. Per-Dependency Bulkhead Pools inside the Orchestrator
Instead of one shared outbound HTTP/thread pool across every dependency, the orchestrator partitions concurrency and connection pools into hard-walled **bulkheads** matched to business criticality:
- **Tier-0 Fail-Closed Critical (Auth, Inventory Lock, Payment Ledger)**: Dedicated connection pool (`160` max concurrent slots), `600 ms` deadline. Cannot fabricate success if unavailable; degrades at worst to **durable async order capture** (*"Order received—payment confirmation arriving via email"*).
- **Tier-1 Degradable Business Rules (Live Carrier Shipping Quotes, Real-Time Tax Engine)**: Dedicated pool (`40` concurrent slots), `180 ms` deadline. When circuit opens, degrades to **deterministic local statutory tax/flat-rate shipping tables**, flagging the order record for asynchronous back-office tax reconciliation.
- **Tier-2 Pure Enhancement (Personalized Recommendations, Review Stars, Loyalty Preview, Live Viewers Count)**: Dedicated semaphore bulkhead capped at **`6–15` concurrent slots per pod**, **`60–80 ms` hard timeout**, **`0` retries**. On timeout, full bulkhead, or open circuit, immediately executes a `< 0.1 ms` local fallback (`stale` cache read or `omit_panel: true`).

### 3. Dual-Layer Circuit Breaker State Machine (Envoy Mesh + In-Process Resilience4j / `gobreaker`)
Monitors each downstream failure domain across three states:
- **CLOSED (Normal Operation)**: Tracks outcomes in a rolling time/count ring buffer (e.g., last `50` calls or `10s` window). Trips to **OPEN** if **either** server failure rate (`5xx` + network errors + timeouts) exceeds **`50%`** **or** slow-call rate (calls slower than `65 ms`) exceeds **`60%`** (once `minimumNumberOfCalls >= 20`).
- **OPEN (Fail-Fast Cooldown)**: Zero network packets leave for the broken dependency for `waitDurationInOpenState` (`15–30s` ± random jitter). Every caller jumps straight to fallback in nanoseconds, freeing the struggling downstream service from retry floods so its GC, caches, and DB queues recover.
- **HALF-OPEN (Controlled Trial Probes)**: Admits strictly **$K$ trial calls** (e.g., `3–5` probes) while continuing to fail-fast remaining traffic. Consecutive fast successes close the circuit (ideally ramped via gradual weight recovery); a single probe failure or timeout snaps it right back to **OPEN**.

### 4. Zero-DB Local Fallback Store (`stale-if-error` L1 LRU + Regional Redis)
Precomputes global top-sellers and stores cached personalization payloads with **two TTLs**: a logical fresh TTL (`5 minutes`) and a physical retention TTL (`24 hours`). When the circuit trips open at minute 40, the orchestrator serves 40-minute-old cached recommendations from RAM—**never** falling back to an expensive live SQL query!

### Criticality Matrix: Designing Safe Fallbacks by Business Domain

Every downstream call in an e-commerce or financial flow falls into a distinct degradation tier. Designing fallbacks explicitly during architecture review prevents dangerous ad-hoc exception swallowing:

| Downstream Dependency | Tier | Deadline / Retries | Bulkhead Cap (per 64-slot pod) | Approved Degraded Fallback Behavior |
|---|---|---|---|---|
| **Auth Token / Session Check** | **Tier-0** | `50 ms` / `1` retry | Shared core (`58` slots) | Verify JWT signature locally via cached JWKS public key; **fail-closed (`401`)** if revoked/invalid. |
| **Inventory Stock Reservation** | **Tier-0** | `250 ms` / `0` (idempotent) | Dedicated `24` slots | **Fail-closed** for last-item flash stock, OR accept order as `PENDING_STOCK_CONFIRM` for standard replenishable SKUs. |
| **Payment Gateway Capture** | **Tier-0** | `600 ms` / `0` sync retry | Dedicated `24` slots | Persist tokenized order intent into durable Kafka/Outbox queue; show *"Order received—receipt arriving shortly"* & settle asynchronously! |
| **Real-Time Tax / Shipping Calc** | **Tier-1** | `150 ms` / `0` retries | Dedicated `10` slots | Compute deterministic ZIP-prefix statutory tax table + flat-tier shipping in local memory; flag row for finance reconciliation. |
| **ML Recommendations / Reviews** | **Tier-2** | `65 ms` / `0` retries | Dedicated `6` slots | Serve `stale-if-error` cached top-sellers from L1 memory or return `omit_panel: true` (`0 ms` DB cost). |
| **Clickstream Analytics / Audit Ping** | **Tier-3** | `15 ms` non-blocking | Local ring buffer (`4 MB`) | Drop oldest telemetry events locally and increment `dropped_analytics_counter`—**never block user HTTP response**! |

## Technology Choices & Critical Parameters

Circuit breaking requires combining **instant concurrency caps** (stopping memory/socket exhaustion in the first 500 milliseconds of a hang) with **rolling error/latency state machines** (cutting off chronically degraded upstreams).

| Defense Mechanism & Tool | Critical Operational Parameters | Production Tuning Target | What Breaks When Misconfigured |
|---|---|---|---|
| **Envoy Cluster Circuit Breakers** (Concurrency Bulkheads) | `max_connections`, `max_pending_requests`, `max_requests`, `max_retries` | Optional Tier-2 upstream: `max_requests: 25`, `max_pending_requests: 5`, `max_retries: 0` | Envoy's default `1024` allows one hung optional service to lock 1,024 active streams and pending buffers per proxy before shedding a single call! |
| **Sliding-Window State Breaker** (Resilience4j / `gobreaker`) | `failureRateThreshold`, `slowCallDurationThreshold`, `slowCallRateThreshold`, `minimumNumberOfCalls` | `failureRate: 50%`, `slowCallDuration: 65ms`, `slowCallRate: 60%`, `minCalls: 20`, `openWait: 20s ±25% jitter` | Omitting `slowCallRateThreshold` leaves the breaker **CLOSED** during brownouts where every call returns `200 OK` in `78 ms` on an `80 ms` timeout—starving pools with 0% HTTP errors! |
| **Half-Open Recovery Gate** | `permittedNumberOfCallsInHalfOpenState`, gradual ramp window | `3–5` trial probes per pod, then `20s` gradual traffic ramp | Releasing 100% of peak RPS the millisecond cooldown expires slams the cold upstream back into **OPEN** in a permanent sawtooth loop. |
| **Outbound HTTP / gRPC Deadlines** | `connect_timeout`, `tls_handshake_timeout`, propagated per-call deadline | `connect: 25ms`, Tier-2 total `80ms`, `AbortController` / `context.WithTimeout` socket cancellation | Leaving OS default `connect_timeout` (~`75–127s` TCP SYN retries) freezes threads for over a minute when a dead host or firewall drops SYN packets! |
| **Two-Tier `stale-if-error` Cache** | Logical soft-refresh TTL vs physical Redis `EXPIRE` | Soft refresh `5m`, hard Redis `EXPIRE 86400` (`24h`), CDN `stale-if-error=86400` | Using a single hard `EXPIRE 300` leaves the cache completely empty 5 minutes into an outage, stripping away your fallback data right when you need it! |

## Capacity & Sizing Math

Use **Little's Law ($L = \lambda \times W$)**—where $L$ is average occupied concurrency slots, $\lambda$ is arrival rate (RPS), and $W$ is call duration in seconds—to prove mathematically why shared pools die in under two seconds without bulkheads and tight deadlines.

Consider a **20-pod Checkout fleet** serving **1,000 peak checkout RPS** ($\lambda = \mathbf{50\text{ RPS per pod}}$), where each pod budgets **64 total worker/descriptor slots**.

### 1. Fair-Weather Steady State (Why Dashboards Look Deceptively Safe)
- Core Checkout steps (Auth + Cart + Inventory + Payment) take $W_{\text{core}} = 120\text{ ms} = 0.12\text{ s}$:
  $$L_{\text{core}} = 50\text{ RPS} \times 0.12\text{ s} = \mathbf{6.0\text{ concurrent slots/pod}}$$
- Optional Recommendation call normally takes $W_{\text{rec}} = 12\text{ ms} = 0.012\text{ s}$:
  $$L_{\text{rec}} = 50\text{ RPS} \times 0.012\text{ s} = \mathbf{0.6\text{ concurrent slots/pod}}$$
- Total occupancy: **6.6 of 64 slots (`10.3%` utilization)**—every dashboard glows bright green!

### 2. Unisolated Pool Collapse During a Recommendation Hang
- A developer left the HTTP client's default **`3,000 ms` timeout** plus **`1` automatic retry** ($W_{\text{rec}} = \mathbf{6.0\text{ seconds}}$ per checkout!).
- Required slots for Recommendations alone:
  $$L_{\text{rec}} = 50\text{ RPS} \times 6.0\text{ s} = \mathbf{300\text{ slots/pod}}$$
- Because the entire pod only possesses **64 total shared slots**, Recommendations consumes 100% of pod workers in **$64 / 50 = \mathbf{1.28\text{ seconds}}$**! Core Checkout slots drop to `0`, causing **100% revenue loss** across the entire store.

### 3. Bulkhead + Tight Deadline + Circuit Breaker Math

| Architecture Configuration | Effective $W_{\text{rec}}$ During Hang | Peak Recommendation Slots / Pod | Remaining Slots for Core Checkout | Revenue Impact During Total Recommendation Outage |
|---|---|---|---|---|
| **Naive Shared Pool (`3s` timeout × `2` tries)** | `6.000 s` | `64 / 64` (wants `300`!) | **`0` slots (Starved in 1.28s)** | **100% Checkout Outage (`HTTP 503`)** |
| **Tight Deadline Only (`80ms`, `0` retries, shared)** | `0.080 s` | `4.0` normal (`20.0` at 5× traffic spike) | `44–60` slots | Survives normal peak; vulnerable at 15× bot surge |
| **80ms Deadline + `6`-Slot Bulkhead + Breaker** | `0.080 s` for 400ms → **`0.0001 s` once OPEN** | **Capped ≤ `6` for 400ms → `0` slots OPEN!** | **`58–64` slots guaranteed** | **0% Checkout Loss; p99 Checkout actually drops `-12ms`!** |

Notice the final row: once 20 calls time out in the first `~400 ms` and trip the breaker **OPEN**, Checkout stops waiting even 12 ms for Recommendations—making core checkout *faster* during the Recommendation outage than on a normal day!

## Failure Modes: What Happens When You Skip This

### 1. Poisonous Fallbacks Knocking Out Primary Databases
- **Trigger**: The Redis cache cluster serving Product Catalog opens its circuit breaker. The "graceful fallback" catches the open-circuit error and queries **Primary PostgreSQL** directly!
- **Exact Cascade**: Redis was absorbing `45,000 read RPS`; Primary PostgreSQL saturates at `3,000 QPS`. The fallback routes a 45,000 RPS tsunami onto Primary PostgreSQL, locking 100% of CPU and connections in `150 milliseconds` and taking down writes, login, and checkout alongside product browse!
- **Architectural Fix**: **Every fallback must be strictly cheaper, closer, and higher-capacity than the primary path** (in-process L1 LRU stale memory, static CDN JSON snapshot, or omitting the UI block—never falling back from a fast cache to an unthrottled relational database).

### 2. Synchronized Half-Open Sawtooth Oscillation
- **Trigger**: All 20 Checkout pods trip their circuit breakers against Shipping Service inside the same `200 ms` window at `14:00:00` with an identical fixed `open_duration = 15.0s`.
- **Exact Cascade**: At `14:00:15.000`, all 20 pods simultaneously enter `HALF-OPEN` and fire concurrent burst probes at the cold, half-recovered Shipping Service, instantly overflowing its queue and snapping all 20 breakers back to `OPEN` for hours.
- **Architectural Fix**: Apply **±25% random per-pod jitter** (`11.25s–18.75s`) to `open_duration`, cap `HALF-OPEN` concurrency to `2–3` probes per pod, and ramp traffic gradually after closing.

### 3. Failing Open on Security, Fraud, or Inventory Invariants
- **Trigger**: An engineer applies a generic `@CircuitBreaker(fallback = "defaultApprove")` wrapper across all outbound clients—including Sanctions Screening, Account Ban Check, or Stock Reservation!
- **Exact Cascade**: When the Sanctions or Fraud service lags and trips the breaker, the fallback returns `approved = true`. Worse, malicious actors quickly discover they can **intentionally flood a slow endpoint** to trip your breaker open and bypass fraud checks at will!
- **Architectural Fix**: Audit every dependency explicitly as **Fail-Open Degradable** (recommendations, avatars, search facets, telemetry) vs **Fail-Closed Mandatory** (authentication, authorization, sanctions, balance deduction). If live payment capture is unreachable, degrade by accepting a **verified queued order state** rather than faking payment approval.

### 4. Counting HTTP 4xx Client Errors Toward Circuit-Breaker Trips
- **Trigger**: A single circuit breaker wraps the Promo-Code microservice and counts *all* non-2xx responses as failures. An influencer posts an expired coupon code on social media, causing 4,000 shoppers/minute to submit invalid codes returning `400 Bad Request` / `404 Coupon Not Found`.
- **Exact Cascade**: The 75% rate of `400/404` responses trips the circuit breaker **OPEN**, blocking 100% of *valid* coupon redemptions even though the Promo-Code service is running at 4% CPU with 2 ms latency!
- **Architectural Fix**: **Never count client domain errors (`400`, `401`, `403`, `404`, `409`, `422`) as circuit-breaker faults**—count only server/infrastructure failures (`500`, `502`, `503`, `504`, `429` throttling, socket timeouts, and bulkhead rejections) and partition breaker keys by failure domain (`payment-visa` separate from `payment-regional-wallet`).

## 💡 Tips & Tricks

- **Observability**: Track and alert on **`degraded_fallback_responses_total` ratio** as a dedicated business metric! Silent degradation is a double-edged sword: if recommendations silently serve static fallbacks for four days with `0%` HTTP 500s, nobody gets paged while merchandising revenue quietly bleeds 7%.
- **Latency**: Set **Zero Retries (`retries = 0`) on optional Tier-2 enhancements**. Retrying a timed-out 80 ms widget call burns 160 ms of user latency budget and doubles load on an already congested service; jump directly to the local fallback.
- **Chaos Verification**: Exercise every fallback branch continuously in production using **0.1% synthetic fault-injection headers** (Envoy fault filter on internal canary orders). Untested fallback branches notoriously crash with `NullPointerException` or broken JSON schemas the day a real outage opens the circuit!
- **Cache Control Hygiene**: Always attach **`Cache-Control: no-store` (or short `max-age=5`)** whenever an HTTP 200 response contains degraded fallback data—otherwise Cloudflare or browser caches may store a stripped-down emergency page for 24 hours after a 20-second blip heals!
- **UI Collaboration**: Include explicit degradation metadata in API payloads (`degraded_blocks: ["loyalty_banner"]`) so web and mobile clients smoothly hide empty slots rather than rendering broken "$0 points" text or infinite skeleton spinners.

## ⚠️ Edge Cases & Gotchas

- **Leaked Background Promises/Goroutines After Timeout**: Wrapping a network fetch in `Promise.race([fetch(url), timeout(80)])` returns early to the caller at `80 ms` **without aborting the underlying HTTP socket** unless an `AbortController` / Go `context.WithTimeout` cancels transport I/O! Uncancelled background sockets keep piling up in RAM until file descriptors exhaust and the pod OOMs.
- **Multiplicative Retry Amplification Across Service Hops**: If API Gateway retries `3×`, BFF retries `3×`, and Catalog Service retries `3×` before a circuit breaker opens, 1 slow database query explodes into $3 \times 3 \times 3 = \mathbf{27\text{ backend executions}}$! Retry at **at most one designated hop** bounded by a global 10% retry budget.
- **Thread-Pool Bulkhead Context Loss**: Using separate OS thread pools for bulkheads (rather than lightweight async/virtual-thread semaphore bulkheads) switches execution threads, silently dropping thread-local OpenTelemetry trace spans, security principals, and tenant IDs unless explicit context decorators propagate them.
- **Cold Fleet Startup Slamming an Already Broken Upstream**: When 40 fresh pods scale out during an incident, every new pod starts with its circuit breaker **CLOSED** and `0` recorded calls—allowing $40 \times 20\text{ minCalls} = \mathbf{800\text{ simultaneous requests}}$ through before tripping open! Tight bulkhead concurrency caps (`max_concurrent: 5`) protect the upstream during that cold-window gap.
- **Partial Mutation Ambiguity on Client Deadline Abort**: Never abort and swallow a timeout on a **state-mutating** call (like charging a card or reserving stock) assuming it failed—the downstream server may commit 5 ms after your local timer fired! Mutating calls require [idempotency keys](/architecture/39-idempotency-and-retries) and asynchronous status reconciliation.
- **Global Per-Service Breaker Punishing Healthy Shards or Tenants**: If Downstream Service B is sharded across 10 database partitions and **only Shard #4** is deadlocked (`10%` of total calls failing, `100%` of Shard #4 calls failing), a single global breaker with a `50%` threshold **never opens** (letting Shard #4 hang workers!)—whereas a `10%` threshold opens globally and **breaks all 9 healthy shards**! Key circuit breakers per **upstream host / shard partition** rather than one blunt service-wide boolean whenever shards fail independently.

### Brownout Simulation Checklist (GameDay Verification)

Before trusting circuit breakers and graceful degradation in production, validate these four fault behaviors under live staging load:
1. **Silent Blackhole Hang (`100%` packet drop / `10s` delay via Toxiproxy)**: Verify optional Tier-2 bulkhead caps concurrent stuck slots at `≤ 6` per pod and trips the circuit **OPEN within `< 1 second`** without raising core checkout `p99` by more than `20 ms`.
2. **HTTP `200 OK` Slow Brownout (`78 ms` response on `80 ms` deadline)**: Verify `slowCallDurationThreshold` trips the circuit **OPEN** even when HTTP `5xx` error count is strictly `0`.
3. **Domain `4xx` Flood (`80%` invalid coupon `404`s)**: Verify the circuit breaker remains **100% CLOSED** and valid coupons continue succeeding without interruption.
4. **CDN Cache-Header Check During Degradation**: Inspect HTTP response headers while the circuit is OPEN and confirm `Cache-Control: no-store` prevents edge caches from persisting stripped fallback pages.

### Comparing Protection Layers: Timeout vs Bulkhead vs Circuit Breaker vs Load Shedding

Engineers frequently confuse these four resilience primitives or assume deploying one makes the other three redundant. In production, each primitive guards a distinct failure timescale and direction:

| Resilience Primitive | Direction Protected | Timescale of Reaction | Exact Failure Prevented | Why It Fails Alone Without the Others |
|---|---|---|---|---|
| **Propagated Deadline / Timeout** | Caller waiting on downstream | `40 – 600 ms` per call | Prevents a single hung socket from blocking a worker thread forever. | Under high RPS, `500 RPS × 80ms` still occupies `40` slots continuously and keeps hammering a dying service! |
| **Bulkhead (Semaphore / Pool Cap)** | Caller's internal sibling routes | **`0 ms` (Instantaneous)** | Guarantees an optional call can **never** consume more than `K` slots (e.g., `6` of `64`), saving core checkout on millisecond 1! | Without a circuit breaker, those `6` slots still sit 100% stuck timing out at `80 ms` instead of failing fast in `0.1 ms`. |
| **Circuit Breaker (`OPEN` State)** | Both Caller latency & Downstream recovery | `400 ms – 5 s` rolling window | Cuts caller overhead to **`0 ms` & `0` slots** while giving the broken downstream breathing room to finish GC/restarts. | Before `minimumNumberOfCalls` trips open (or on cold boot), a sudden 10× burst can exhaust pools unless a Bulkhead caps concurrency! |
| **Inbound Load Shedding (`HTTP 503/429`)** | Your **own** service when *you* are overloaded | `< 1 ms` at ingress queue | Drops low-priority background/Tier-2 requests based on queue wait (`CoDel` / lifo queue) so your core Tier-0 callers succeed within SLA. | Protects *you* from callers, whereas circuit breakers protect *you* from broken dependencies downstream. |

### Five Golden Metrics for Circuit-Breaker Dashboards

Wire every bulkhead and circuit breaker in your service mesh and application runtime into a unified SRE dashboard tracking:
1. **Breaker State Timeline (`0 = CLOSED, 1 = HALF_OPEN, 2 = OPEN`)**: Correlates exact second of trip/recovery against downstream deployment events.
2. **Bulkhead Utilization & Rejection Rate (`bulkhead_active_slots / bulkhead_max_slots`, `bulkhead_rejected_total`)**: Proves whether `K` slots is sized too tightly for normal bursts (`rejections > 0` while downstream latency is healthy `12 ms`!).
3. **Slow-Call Ratio vs Error Ratio**: Highlights creeping brownouts (`slow_call_rate` climbing toward `60%`) minutes before hard `504` timeouts appear.
4. **Business Fallback Share (`fallback_served_total / total_requests`)**: Alerts product and on-call owners whenever degraded UX persists past `5 minutes` even though HTTP 200 availability reads `99.99%`.

## 🧠 Spot the Architecture Flaw

A travel booking API (`120 ms` p99 SLA, **400 RPS** across **10 pods**, so **40 RPS per pod**) runs on a **32-thread worker pool per pod**. During checkout, each request calls:
1. `FlightSeatLock` (critical, `45 ms`, `100 ms` timeout)
2. `LoyaltyTierBadge` (optional UI badge, `20 ms` normal, **`500 ms` timeout**, **`2` retries**, Resilience4j circuit breaker set to trip at **`50% HTTP 5xx error rate`** over 50 calls—with **no slow-call threshold** and **no separate bulkhead**).
3. If `LoyaltyTierBadge` throws an exception or opens the circuit, the fallback queries the **primary User PostgreSQL database** running a 5-year flight-history `JOIN` aggregation (`90 ms` query CPU cost) to compute the badge on the fly!

Today, `LoyaltyTierBadge` suffers a garbage-collection thrash where **every request succeeds with `HTTP 200 OK` in `480 ms`** instead of `20 ms`. **Trace the exact two-stage catastrophe that brings down flight bookings.**

<details>
<summary>Check your reasoning</summary>

1. **Stage 1 — Brownout evades the error-only circuit breaker and starves all 32 checkout threads per pod**: Because `LoyaltyTierBadge` returns `HTTP 200 OK` in `480 ms` (just inside the `500 ms` timeout!), the HTTP 5xx error rate is **0%**, so a breaker lacking `slowCallDurationThreshold` **stays CLOSED**! By Little's Law, $40\text{ RPS/pod} \times 0.48\text{ s} = \mathbf{19.2\text{ threads}}$ are occupied by the badge alone, blowing the `120 ms` checkout SLA to `525+ ms`. Worse, the instant minor jitter pushes calls to `501 ms`, the **`2` retries** stretch hold time to `1,500 ms` ($40 \times 1.5 = \mathbf{60\text{ threads needed}} > 32$), locking 100% of pod threads in under 1 second!
2. **Stage 2 — Poisonous SQL fallback murders Primary User PostgreSQL**: Once timeouts eventually trip the circuit breaker **OPEN**, all 400 RPS hit the fallback—firing **400 heavy 5-year `JOIN` queries/second** against Primary User PostgreSQL ($400 \times 0.09\text{ s} = \mathbf{36\text{ continuous database CPU cores}}$), crashing the primary User DB and breaking login and flight booking site-wide!
3. **The Fix**: Cut `LoyaltyTierBadge` timeout to `40 ms` with `0` retries, isolate it inside a `3`-slot semaphore bulkhead, configure `slowCallDurationThreshold: 35ms`, and fall back to a cached Redis tier string or omit the badge (`badge: null`).

</details>
