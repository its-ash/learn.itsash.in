---
title: "Rate limiting and fairness"
description: "Give tenants predictable access during bursts."
section: "Security and isolation"
tags: ["security and isolation", "caller", "tenant bucket", "global gate", "worker"]
---

# Rate limiting and fairness

💡 **In plain English**: Rate limiting isn't just capping requests. It's allocating a shared limit across fair-tenant groups based on their contribution to revenue or priority, so one bursty tenant can't starve everyone else. Four layers: edge token bucket, Redis cluster window, per-tenant allowance, and per-API-key granularity.

At 09:00 AM Monday morning, one enterprise customer's newly deployed cron script launches a historical data sync firing 4,500 multi-table search queries per second against your shared SaaS API.
Without tenant-aware rate limiting and workload cost pricing, your load balancers treat every packet democratically: that single customer consumes 96% of worker threads and PostgreSQL IOPS, driving interactive dashboard clicks for your other 8,000 paying customers from `55 ms` to `15-second` timeouts.

Even worse, suppose a well-meaning developer adds a naive fixed-window counter allowing `"60,000 requests per minute, cost = 1 per request"`.
That noisy customer can still fire `60,000` brutal search queries in the final 400 milliseconds of `09:00:59` and *another* `60,000` queries in the opening 400 milliseconds of `09:01:00`—hitting your database with a **`120,000`-query sub-second sledgehammer** while staying 100% compliant with their per-minute quota!

A Principal Architect engineers admission control around three laws: **continuous burst smoothing via Token Buckets / GCRA, cost-weighted token pricing proportional to real backend work, and two-stage gating that pairs per-tenant fairness buckets with an adaptive global capacity gate**.
Per-tenant buckets guarantee a noisy neighbor can only ever throttle *themselves*; the global capacity gate guarantees your database survives even when 5,000 legitimate tenants all burst within their paid quotas at the exact same second.

::request-flow{notes="Identify the tenant and cost of the operation.|Charge its share against a bounded burst budget.|Protect fleet capacity even when every tenant is below quota.|Keep expensive tasks from blocking short interactive work." actions="Request,Charge,Admit,Delay" fork="2" branch="Retry later" reason="Insufficient tokens" steps="Caller/Tenant bucket/Global gate/Worker"}
::

::scale-bars{title="Burst and memory budgets at 100k RPS" bars="5 s burst window,21.4,150 unit requests|60 s full-minute spend,100,700 unit requests|Redis GCRA RAM,3,60 MB of 2 GB node"}
::

### Quick Thought Experiment

Your platform runs **10 stateless Envoy API Gateway pods** behind a round-robin load balancer.
To enforce a contractual limit of **`100 requests/second`** per tenant, an engineer configures an in-memory local token bucket of `100/s` inside each Envoy pod.
What is the actual maximum request rate a single tenant can push through to your backend?

<details>
<summary>Check your reasoning</summary>

**Up to `1,000 requests/second` (`10 pods × 100/s = 10×` the intended cap)—and even more if autoscaling adds pods!**

Because each Envoy pod maintains an isolated in-memory bucket and round-robin L4 balancing distributes a bursting client's packets evenly across all 10 pods, every pod admits `100/s` independently.
Worse, if CPU rises during an attack and Kubernetes HPA scales the gateway tier from `10` pods to `30` pods, your effective tenant limit silently balloons to **`3,000/s`** right when your backend is dying!
Distributed caps require either a **shared atomic store (Redis GCRA + local token leases)** or dynamically dividing local fallback shares by the active gateway pod count (`100 / N`).

</details>

## Production Topology & Component Wiring

A high-scale admission pipeline sheds excess and abusive load at the cheapest possible outer layer—long before touching application JSON parsers, ORM hydration, or database connection pools.

1. **Perimeter Volumetric & Unauthenticated IP Shield (Cloudflare + Envoy Local Bucket)**:
   - Unauthenticated, high-abuse routes (`/oauth/token`, `/login`, `/signup`, `/password-reset`) enforce tight **in-memory local token buckets** per client IP and per target username hash right inside Envoy (`e.g., 5 attempts/min, burst 10`) in nanoseconds with zero network hops—stopping credential stuffing cold without touching Redis or databases.
2. **Distributed Cost-Weighted Tenant Bucket (Envoy Rate-Limit Filter → Sharded Redis Cluster)**:
   - Once Envoy validates the lightweight JWT / API key signature in memory, it extracts `tenant_id`, subscription `tier`, and the matched route's **token cost weight** (`cost = 1` for primary-key `GET`, `cost = 15` for filtered list, `cost = 50` for full-text search or heavy aggregation).
   - For standard tenants, Envoy executes an atomic, single-key **GCRA (Generic Cell Rate Algorithm) Lua script (`EVALSHA`)** hashed by `{tenant_id}` on a sharded Redis Cluster (`< 0.5 ms` p99).
   - For ultra-high-throughput tenants (`> 2,000 RPS`), gateway pods use **batched local token leases** (checking out blocks of `100 tokens` at a time from Redis with a `100 ms` lease TTL), slashing Redis network RPCs by `90%+` while holding fleet-wide accuracy within a tiny bounded margin.
3. **Global Adaptive Concurrency Gate (Netflix Gradient2 / Envoy Adaptive Concurrency)**:
   - Passing a tenant's quota does **not** guarantee the downstream database has spare capacity right now!
   - Immediately behind the tenant limiter sits an **AIMD / Gradient2 Adaptive Concurrency Filter**.
     It continuously compares unloaded baseline round-trip latency (`min_RTT`, e.g., `6 ms`) against live rolling latency (`sample_RTT`).
     The moment internal queueing causes `gradient = min_RTT / sample_RTT` to drop below `0.75`, the gate automatically shrinks allowed in-flight concurrency—protecting PostgreSQL and worker pools from queueing collapse without brittle hardcoded magic numbers.
4. **Priority Shedding & Shuffle-Sharded Worker Bulkheads**:
   - Every request is tagged with a workload priority class: **`P0_CRITICAL`** (checkout, auth, health probes), **`P1_INTERACTIVE`** (live UI clicks), or **`P2_BATCH`** (bulk syncs, webhooks, analytics exports).
   - When the Global Gate tightens during a spike or single-AZ failure, `P2_BATCH` requests shed first with `HTTP 429` (tenant limit) or `HTTP 503` (global load shed) + jittered `Retry-After` + IETF `RateLimit` headers, and backend worker pools keep isolated thread/connection bulkheads so slow batch jobs never block `P0/P1` lanes.

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## Technology Choices & Critical Parameters

Selecting the wrong rate-limiting data structure can consume 50× more Redis RAM, double boundary burst traffic, or turn a 3-second Redis failover into a total site blackout.

| Algorithm / Component | Production Fit | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Token Bucket via GCRA** (Generic Cell Rate Algorithm) | Industry gold standard for smooth rate + bounded burst | `emission_interval = 1 / rate` (`100 ms` for `10/s`); `delay_tolerance` (`burst B = 100`); route `cost C` (`1..100`); stores **only ONE 64-bit `TAT` timestamp** per key! | Fixed-window counters (`INCR tenant:14:01`) permit **`2×` double-burst spikes** across minute boundaries; Sliding-Window Logs (`ZADD` every timestamp) use **`O(N)` RAM & `O(log N)` CPU**, exploding Redis memory on high-tier tenants! |
| **Redis Atomic Lua Engine** | Fleet-wide distributed quota state across `N` gateways | Single-key `EVALSHA` script calling **`redis.call('TIME')`** internally + `PEXPIRE` set to full bucket recharge time; Redis `maxmemory-policy volatile-lru`; client timeout **`12 ms`**. | Non-atomic client `GET` → check → `DECR` drops 50%+ of updates under concurrent races; passing pod wall clocks instead of `redis.call('TIME')` breaks math whenever two pods have `50 ms` NTP drift. |
| **Resilience Fallback Mode** | Surviving Redis shard failover or cross-AZ blip | `failure_mode_deny = false` (**fail-open to local Envoy fallback bucket** sized at `tenant_rate / num_gateways`); circuit-break Redis after `3` consecutive `12 ms` timeouts. | Setting `failure_mode_deny = true` (`fail-closed`) with a `2s` timeout means a routine 6-second Redis primary failover stalls every gateway thread and rejects **100% of paying customer traffic**! |
| **AIMD / Gradient2 Global Gate** | Dynamic downstream overload protection | `min_concurrency = 16`, `max_concurrency = 2000`, `rtt_tolerance = 1.5`, `sample_aggregate_percentile = p50/p90`, **LIFO / CoDel** short bounded queue (`max_wait = 50 ms`). | Deep FIFO queues during overload hold every request for `4.9s` until after the caller's `4.5s` timeout expires—burning **100% server CPU for 0% successful user responses** ("goodput collapse"). |
| **AI / LLM Token Rate Limiter** | Protecting GPU KV-cache & third-party LLM spend | Dual-bucket check: **RPM** (Requests/min) AND **TPM** (Tokens/min); reserve `prompt_tokens + max_completion_tokens` upfront, refund unused completion tokens at stream `EOS`. | Checking only HTTP RPM (`60 req/min`) lets one tenant send 60 requests containing `128,000-token` prompts (`7.68M tokens/min`), saturating GPU prefill latency and burning `$115/minute`! |

## Capacity & Sizing Math

Let us verify the **Burst Envelope Math**, **Little's Law Global Concurrency Ceiling**, and **Redis Cluster Sizing** for an API serving **100,000 peak RPS** across **250,000 active tenants** behind **20 Envoy gateway pods**:

| Sizing Calculation | Mathematical Formula & Overhead | Concrete Production Numbers |
| :--- | :--- | :--- |
| **1. Tenant Burst Window Math** | Bucket capacity `B = 100 tokens`, continuous refill `r = 10 tokens/s` → Max tokens spendable over window `T` is **`M(T) = B + (r × T)`** | Over `T = 5s`: **`150` unit requests** (`100 + 50`), or just **`3` heavy searches** (`cost = 50` each); over `T = 60s`: **`700` unit requests** |
| **2. Little's Law Global Gate (`L = λ × W`)** | Downstream App + Postgres safely sustains `λ = 40,000 unit-equiv RPS` at healthy p95 latency `W = 0.020 s` (`20 ms`) → `L = 40,000 × 0.020 = 800` active requests | Cap fleet-wide in-flight concurrency around **`1,040` (`1.3×` margin, `52/gateway pod`)**; Gradient2 auto-throttles if `W` rises above `30 ms` |
| **3. Redis GCRA Memory Footprint** | `250,000 active tenants × 2 buckets` (`interactive` + `batch`) = `500,000 live keys` × (`36 B` key + `8 B` TAT value + `76 B` Redis `dictEntry`/`robj`/TTL/jemalloc overhead = **`120 bytes/key`**) | **`60 MB` raw RAM** (`~150 MB` with fragmentation & replication buffers)—fits trivially inside any `2 GB` Redis node! |
| **4. Redis Throughput & Lease Batching** | Raw `100,000 RPS` on 1 single-threaded Redis core hits the `~85,000 EVALSHA/s` CPU ceiling! Deploying **3 Redis primary shards** (`+ 3 replicas`) + `100 ms` local lease batching on top 5% hot tenants cuts Redis ops by `70%` | **`30,000 EVALSHA/s` total (`~10,000 ops/s` per Redis primary shard)** → `< 12%` Redis CPU utilization and **`< 0.45 ms` p99** admission latency |

## Failure Modes: What Happens When You Skip This

1. **Synchronized Retry Stampede From Unjittered `Retry-After` Headers**:
   - *Trigger*:
     A sudden webhook burst pushes 12,000 partner clients over quota simultaneously at `10:00:00`, and the API gateway responds to every rejected request with `HTTP 429` and a static header `Retry-After: 10`.
   - *Exact Cascade*:
     All 12,000 polite partner SDKs sleep for *exactly* `10.000 seconds` and fire simultaneously at `10:00:10.000`, colliding with live traffic to trigger an even bigger `429` spike at `10:00:20`, `10:00:30`, and `10:00:40`—creating a self-sustaining resonant shockwave across the ingress tier!
   - *Architectural Fix*:
     Compute `Retry-After` dynamically from each tenant's exact GCRA `TAT` recovery offset **plus uniform server-side random jitter** (`+ random(0, 2500ms)`), and implement **exponential backoff with full jitter** inside all official client SDKs.

2. **Corporate NAT / Mobile CGNAT Collateral Blackout**:
   - *Trigger*:
     After seeing a scraper hit an authenticated catalog endpoint, an engineer enables a global IP rate limit of `60 requests/minute per source IP` across `/api/v1/*`.
   - *Exact Cascade*:
     Five minutes later, your largest `$500,000/year` enterprise hospital customer—where **1,800 clinicians** share **one corporate firewall NAT egress IP** (alongside thousands of commuters sharing mobile carrier CGNAT IPs)—gets completely locked out with `429 Too Many Requests` at 3% of normal workday usage!
   - *Architectural Fix*:
     Apply tight per-IP rate limits **only to unauthenticated endpoints** (`/login`, `/signup`, `/forgot-password`) and volumetric L3/L4 DDoS ceilings (`e.g., > 5,000 RPS/IP`).
     Key all authenticated API limits strictly by verified **`tenant_id`** (for org fairness) and **`user_id`** (so one runaway employee script inside Acme Corp doesn't lock out Acme's CEO!).

3. **Expensive Application-Layer Rejections ("Death by 429 Generation")**:
   - *Trigger*:
     Rate-limiting middleware runs *inside* a Django/Rails/Node controller *after* parsing a 1 MB JSON body, opening a database transaction, and running `SELECT * FROM users JOIN organizations ...` to look up the user's plan tier.
   - *Exact Cascade*:
     A buggy partner integration fires `25,000 RPS` in an infinite `while(true)` loop ignoring `429` responses.
     Even though every request returns `429`, generating `25,000` database-backed rejections/sec saturates **100% of PgBouncer connections and app CPU**, causing a full site outage anyway!
   - *Architectural Fix*:
     Embed the tenant's quota tier claim (`tier: "pro_100"`) inside the signed edge JWT / cached Phantom Session so **stateless Envoy workers reject excess traffic at the network perimeter** for `< 0.05 ms` CPU and **zero database touches**—and auto-escalate persistent `> 10×` over-quota offenders to a temporary 60-second local Envoy/WAF blocklist!

4. **Polluting Platform Availability SLOs With Per-Tenant `429`s**:
   - *Trigger*:
     Prometheus availability alerts compute `good_requests / total_requests` treating `HTTP 429` as a failed request—or, after getting paged at 3 AM by a free-tier user's scraper, the team swings the other way and excludes *both* `429` and `503` load-shed errors from SLOs.
   - *Exact Cascade*:
     Including per-tenant `429`s lets any external customer intentionally page your on-call team at 3 AM just by running `wrk` against their own free-tier API key!
     Excluding global `503` load-shed responses makes your SLO graph read `100.0% green` while your overloaded global gate is dropping 60% of legitimate customer checkouts!
   - *Architectural Fix*:
     Return **`429 Too Many Requests`** *exclusively* when an individual caller breaches their contractual per-tenant/per-IP quota (**excluded** from platform error budget, tracked on a separate *Throttled Demand / Sales Upsell* metric), and return **`503 Service Unavailable`** whenever the **Global Capacity Gate** sheds a tenant who was *within* their paid quota (**counted 100% against platform error budget**!).

## 💡 Tips & Tricks

- **Fairness (Shuffle Sharding)**: Combine rate limiting with **Shuffle Sharding** across shared worker pools or edge nodes.
  With `N = 16` worker queues, assigning each tenant a deterministic pseudo-random subset of **`k = 3` queues** creates `16 choose 3 = 560` distinct virtual shards (`64 choose 4 = 635,376` at larger scale!).
  Even if a tenant exploits an unpriced zero-day query that completely wedges all 3 of their assigned queues, **`99.8%` of other tenants share at most 2 of those queues** and continue routing seamlessly through their untouched 3rd queue!
- **Headers**: Emit the standard **IETF `RateLimit` HTTP headers** (`RateLimit-Policy: 100;w=10`, `RateLimit: limit=100, remaining=42, reset=6`, plus `Retry-After` on `429`).
  Giving well-written partner integrations live visibility into `remaining` tokens lets them self-throttle smoothly at `remaining < 10` instead of slamming into hard `429` walls and retrying.
- **GraphQL & Batch Costing**: For GraphQL or bulk batch endpoints (`POST /v1/items/batch` accepting up to 100 items), **never charge 1 token per HTTP call**!
  Charge `1 base token + (1 token × batch_item_count)` for REST batches, and for GraphQL, compute static **AST query cost** before execution (or reserve max estimated cost upfront and refund `reserved - actual_resolver_hits` post-execution).
- **Concurrency vs. RPS**: For expensive, variable-duration operations (PDF rendering, report compilation, webhook fan-out), enforce a **Per-Tenant In-Flight Concurrency Semaphore** (e.g., `max 5 concurrent active reports per tenant`) *in addition* to an RPS token bucket!
  A tenant firing `1 report/sec` sounds tiny—unless each report takes `45 seconds` to run, leaving **45 concurrent heavy queries** permanently pinned on your database!
- **Operations**: Always ship a **Dynamic Emergency Override Config** (backed by Redis/xDS, taking effect in `< 2 seconds` without redeploying) so an Incident Commander can halve an abusive tenant's bucket or tighten a specific newly discovered expensive endpoint's `cost` weight from `1` to `100` live during an incident.

## ⚠️ Edge Cases & Gotchas

- **Hot-Key Redis Shard Saturation on Mega-Tenants**: Even in a 12-shard Redis Cluster, storing Tenant A's bucket under `rl:{tenant_A}` hashes **100% of Tenant A's traffic onto a single Redis primary CPU core**.
  If strategic partner `tenant_A` legitimately sends `80,000 RPS` (plus `40,000 RPS` rejected spikes = `120,000 RPS`), that one tenant saturates Shard #3's single thread and causes timeouts for 20,000 smaller tenants co-located on Shard #3!
  Use **local gateway token-lease batching** (each Envoy pod checks out 500-token blocks every `50–100 ms`, reducing `120,000 RPS` to just `20 pods × 10/s = 200 Redis ops/sec`!).
- **Refunding Tokens on `5xx` Poison-Pill Loops**: It seems fair to refund a customer's tokens when your server throws `HTTP 500`.
  **Trap**: If that tenant's malformed request payload is the *exact poison pill* causing the unhandled exception (`500` in `3 ms`), refunding their tokens lets their automated retry client hammer your crashing endpoint at **`20,000 RPS` infinitely**!
  Never auto-refund tokens on `4xx` or `5xx` responses.
- **TCP Connection Churn When Closing `429` Sockets**: Do **not** drop/close the client's TCP/TLS connection on normal `HTTP 429` responses (unless mitigating an active L7 DDoS flood)!
  Tearing down the TLS socket forces legitimate throttled SDKs to perform a fresh **TLS 1.3 asymmetric handshake** (`10×` higher Envoy CPU cost than returning an HTTP/2 `429` frame over the existing warm connection!).
- **Multi-Region Quota Multiplication**: If you run Active-Active across `us-east-1`, `eu-west-1`, and `ap-southeast-1` with regional Redis clusters (avoiding a `120 ms` cross-ocean Redis round-trip on every request!), a global tenant hitting all 3 regions gets `3×` their quota unless accounted for.
  Allocate regional quota slices dynamically based on observed 60-second regional traffic weights (e.g., `70% US / 20% EU / 10% APAC` synced asynchronously every `5–10 seconds`), keeping hot-path checks 100% local (`< 0.5 ms`)!
- **Webhook Egress Rate Limiting (Reverse Direction)**: Rate limiting isn't only for *inbound* callers!
  When your platform delivers 50,000 outbound webhooks to a small customer's brittle single-VM endpoint, firing all 50,000 concurrently DDoSes your own customer!
  Enforce a **per-destination outbound token bucket + AIMD concurrency cap** on webhook delivery workers so slow customer endpoints degrade gracefully without exhausting your shared egress worker pool.

## 🧠 Spot the Architecture Flaw

A B2B analytics platform deploys **12 Envoy gateway pods** in front of a **3-primary Redis Cluster** and a **PostgreSQL primary** capable of sustaining **15,000 point-lookup queries/sec** (`2 ms` each) or **300 heavy OLAP rollup queries/sec** (`100 ms` CPU each).
The platform serves **2,000 enterprise tenants**, each contractually entitled to **`50 req/s` (`burst 200`)**.

The engineering team configures:
1. A distributed Redis Sliding-Window Log limiter (`ZREMRANGEBYSCORE` + `ZCARD` + `ZADD` + `EXPIRE` on every request), charging **`cost = 1`** for every API endpoint.
2. `failure_mode_deny: true` (`fail-closed`) with a `3,000 ms` Redis timeout so no tenant can ever sneak past their limit.
3. **No global concurrency gate**, arguing *"every single tenant is already strictly capped at 50 req/s."*

At 09:00 AM Monday morning, PostgreSQL pins at 100% CPU, PgBouncer queues explode, and a subsequent 4-second Redis shard failover drops 100% of company revenue for 3 minutes.
Prove the **three exact mathematical flaws** and redesign the pipeline.

<details>
<summary>Check your reasoning</summary>

1. **Flat `cost = 1` Pricing Lets 7 Tenants (`0.35%` of Customers) Melt PostgreSQL**:
   - Because a `2 ms` lookup and a `100 ms` heavy OLAP rollup both cost **`1 token`**, a *single* tenant bursting `200` rollup queries in 1 second consumes **67% of the entire database's `300 rollup/s` capacity**!
     Just **7 tenants** opening Monday dashboards at their legal `50 req/s` sustained rate (`7 × 50 = 350 heavy QPS > 300 max`) drive PostgreSQL to **100% CPU collapse** while `1,993` tenants sit at `0%` usage!
   - *Fix*: Price routes by backend resource cost (`cost = 1` for point read, **`cost = 50`** for OLAP rollup—capping each tenant to `1 rollup/s` sustained, `4` burst), add a **per-tenant concurrency semaphore (`max 2 in-flight rollups`)**, and route rollups to isolated read-replica worker bulkheads.

2. **Sum of Quotas (`100,000 RPS`) Exceeds Fleet Capacity (`15,000 RPS`) by `6.7×`**:
   - `2,000 tenants × 50 req/s = 100,000 RPS` legal sustained demand (`400,000` legal burst tokens!) sitting in front of a database capable of **`15,000 RPS`**.
     Even if every tenant stays well below `50 req/s` (`e.g., 15 req/s` during Monday 09:00 AM peak = `30,000 RPS`), aggregate legal demand hits **`2×` total DB capacity** with nothing shedding the excess!
   - *Fix*: Place an **AIMD / Gradient2 Global Concurrency Gate** behind per-tenant buckets (`max_concurrency ≈ 15,000 × 0.004s × 1.3 ≈ 80–100` active DB workers) that sheds `P2_BATCH` traffic first with `HTTP 503` + jittered `Retry-After` whenever DB RTT exceeds `1.5×` baseline.

3. **`ZSET` Sliding-Window Amplification + Fail-Closed (`3,000 ms` Timeout) Outage**:
   - Storing every individual request timestamp in a Redis `ZSET` (`4` commands, `O(log N)` CPU, kilobytes per active tenant) wastes **20–50× more Redis CPU/RAM** than a single-key **GCRA `EVALSHA` Lua script** (`O(1)`, `120 bytes/key` using `redis.call('TIME')`).
     And setting `failure_mode_deny: true` with a `3,000 ms` timeout stalls all 12 Envoy pods for 3 full seconds during any Redis failover and rejects 100% of paid traffic!
   - *Fix*: Switch to atomic **GCRA Lua + local lease batching**, drop the Redis timeout to **`12 ms`** with fast circuit breaking, and **fail open to a divided local Envoy bucket (`50 / 12 ≈ 4.2 req/s` per pod)** during Redis failovers.

</details>
