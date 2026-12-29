---
title: "Cache stampedes"
description: "Prevent synchronized misses from exhausting the origin."
section: "Caching"
tags: ["caching", "miss", "shared refresh", "origin", "waiting readers"]
---

# Cache stampedes

💡 **In plain English**: When a hot key expires, 8,000 simultaneous readers all miss and all query the database. Three layers fix it: (1) *Singleflight* coalesces hits within a pod, (2) *soft-TTL + refresh lease* lets one leader refresh in background while everyone else serves slightly stale bytes, and (3) TTL jitter spreads expirations across different keys. Together they cut DB load during an expiry by 100–1000×.

During the final two minutes of a championship match, your live scoreboard API serves **25,000 requests per second** with `1.8 ms` p99 latency and `7%` database CPU—because `99.99%` of reads hit a single Redis key (`scoreboard:match:9042`) configured with a 10-second TTL.

At `19:58:10.000`, that key expires and vanishes from Redis. Recomputing the scoreboard aggregates live player stats, commentary counters, and league standings across four PostgreSQL tables in **320 milliseconds**. Before the very first cache-miss request finishes running its SQL query and writes the refreshed JSON back to Redis at `19:58:10.320`, **8,000 additional requests** arrive across your API pods, every single one gets `NIL` from Redis, and all **8,000 simultaneously launch the exact same heavy 320 ms SQL query** against PostgreSQL!

Within half a second, PostgreSQL pins all cores at 100% CPU, buffer-lock contention stretches that 320 ms query to 14 seconds, connection pools hit 100% saturation, upstream Envoy proxies time out at 2 seconds and retry (doubling load to 50,000 req/s!), and the entire platform collapses—triggered by nothing more than one 10-second timer ticking down to zero.

### Four gates on every hot refill

A Principal Architect designs every hot read path knowing that **cache misses synchronize fatally under high concurrency**.

Defeating a cache stampede (also called *thundering herd* or *dog-piling*) requires governing **who is allowed to recompute an expired or missing key** through four complementary tools:
1. **In-Process Request Coalescing (`Singleflight`)** inside each application pod.
2. **Logical Soft TTLs + Distributed Background Refresh Leases (`Stale-While-Revalidate`)** in [Redis](/architecture/28-redis-vs-memcached).
3. **Probabilistic Early Expiration (XFetch)** to refresh hot keys *before* physical TTL expiry.
4. **TTL Jitter + Negative Caching** to prevent synchronized batch cliffs and nonexistent-key floods.

Quick thought experiment: if you add `±20%` random TTL jitter to every Redis write (so keys expire uniformly between 8.0 and 12.0 seconds instead of exactly 10.0 seconds), does that stop a cache stampede on `scoreboard:match:9042`?

<details>
<summary>Check your reasoning</summary>

**No—zero protection for a single hot key.** TTL jitter staggers the expiration timestamps of **many distinct keys** (such as 500,000 catalog items bulk-loaded together at midnight), preventing 500,000 different keys from expiring in the same second. For **one single celebrity key** taking 25,000 req/s, whether its random timer picks `8.3s` or `11.7s`, the instant that single timestamp passes, all **8,000 callers arriving during the next 320 ms** still collide on that exact missing key unless you coalesce or pre-refresh it!

</details>

::request-flow{notes="Identify all concurrent requests for the same expired key.|Choose one refresh owner with a bounded lifetime.|Fetch once per owner rather than once per waiting reader.|Share the result or return a bounded fallback." actions="Wait,Fetch,Share,Serve" fork="2" branch="Stale response" reason="Serve during refresh" steps="Miss/Shared refresh/Origin/Waiting readers"}
::

::scale-bars{title="Database load at one hot-key expiry (25k RPS)" bars="Naive hard TTL,100,8000 concurrent queries vs a 62.5 queries-s ceiling (128s drain)|Singleflight per pod,1,60 queries in 3 PgBouncer waves with a 960 ms tail|Soft TTL plus refresh lease,2,1 background query while readers serve in 1.5 ms"}
::

## Production Topology & Component Wiring

To guarantee mathematically that even a 100,000-RPS spike never triggers more than **1 concurrent database query per key**, production architectures wire four concentric defense rings between clients and the database:

### 1. Ingress Tier (CDN Edge → Envoy Ingress → 60 Stateless App Pods)
- Public anonymous reads are shielded first at the [CDN edge](/architecture/29-browser-caches-and-cdns) via `stale-while-revalidate` and Origin Shield request collapsing.
- Authenticated API calls, personalized response wrappers, and internal microservice fan-outs bypass public edge caching and land evenly across **60 stateless Go / Java / Node application pods**.

### 2. Ring 1 — Per-Pod In-Memory Coalescer (`Singleflight` + 250 ms L1 Micro-Cache)
- Inside every application pod, external cache and DB reads pass through an in-memory in-flight promise map keyed by `scoreboard:match:9042`.
- When 140 concurrent requests arrive on Pod 7 within the same window, **1 leader task** executes the network lookup while the **139 sibling tasks await the leader's in-memory result** (`0` extra Redis sockets, `0` extra DB calls).
- For extreme celebrity keys (`> 10,000 RPS`), each pod also keeps a tiny bounded **250 ms L1 RAM micro-cache** (e.g., 2,000 keys / 32 MB max storing immutable byte slices) so 99% of reads never even cross the VPC to Redis's single-threaded shard.

### 3. Ring 2 — Redis Soft-TTL Envelope + Atomic Refresh Lease (`SET NX PX`)
- Never rely on Redis's physical key deletion to signal refresh time on a hot key—deleting the key destroys your fallback bytes at the exact millisecond you need them most!
- Instead, store an envelope `{ payload, logical_expiry_ms: T + 10000 }` with a **physical Redis `PX` TTL of `60000 ms` (60 seconds—6× the logical TTL)**:
  - **Fresh (`now < logical_expiry_ms`)**: Every pod returns `payload` immediately in `1.2 ms`.
  - **Soft-Expired (`logical_expiry_ms <= now < physical_expiry`)**: The old bytes are *still sitting safely in Redis*! The first pod noticing soft expiry runs a single-command atomic lease: `SET lock:refresh:scoreboard:match:9042 <pod_uuid> NX PX 3000`.
  - **Winner (`OK`)**: Hands a refresh task to a bounded background worker pool (`max_workers = 12`) to query PostgreSQL and overwrite Redis with a fresh `T + 10000` envelope, while **immediately returning the 10-second-old `payload`** to its HTTP caller with zero stall!
  - **Losers (`NIL` on lock)**: Immediately return the 10-second-old `payload` from Redis in `1.2 ms`. Zero user threads block!

### 4. Ring 3 — Cold-Miss Cross-Pod Coalescing & PgBouncer Bulkhead
- On a genuine cold start (key never cached before, or idle > 60 seconds), `Singleflight` immediately cuts 8,000 callers across 60 pods down to **at most 60 pod leaders** (1 per pod).
- Those 60 pod leaders race on `SET lock:cold:scoreboard:match:9042 <pod_uuid> NX PX 3000`: **1 winner** queries PostgreSQL via [connection pools](/architecture/47-connection-pools) (**PgBouncer** capped at `pool_size = 25` server connections per replica) and publishes a Redis Pub/Sub `ready` wakeup (while the 59 losing leaders await Pub/Sub or poll every `25 ms` up to `400 ms`), keeping cold-start database concurrency strictly at **1**.

## Technology Choices & Critical Parameters

| Stampede Defense Technique | Exact Mechanism & Tuning Knobs | Origin DB Queries (25k RPS, 60 Pods, 320 ms Query) | Reader Tail Latency During Refresh | Ideal Use Case & Hard Boundary |
|---|---|---|---|---|
| **TTL Jitter** (`base_ttl × uniform(0.85, 1.15)`) | Add `±10–20%` random variance to physical `EXPIRE` on every write | **8,000** (on 1 hot key!) / De-correlates 1M batch keys | Total DB collapse on 1 hot key | Mandatory for batch warming & catalog imports; **never sufficient alone** for hot keys. |
| **In-Process `Singleflight`** (Go `x/sync/singleflight`, Java Caffeine `AsyncCache`, Node `Map<key, Promise>`) | Coalesce concurrent identical lookups inside 1 OS process; `detached_timeout = 1500ms`, `max_waiters = 500` | **≤ 60** (1 per app pod) | Cold waiters block for `~320 ms` (1 DB query duration) | Zero network lock overhead; slashes load 100×+, and composes cleanly with every other pattern. |
| **Soft TTL + Distributed Refresh Lease** | `logical_ttl = 10s`, `physical_ttl = 60s`, atomic lease `SET lock:<k> <tok> NX PX 3000` | **1** across entire 60-pod fleet | **`~1.5 ms`** (zero blocking; serves slightly stale data) | Production default for feeds, scoreboards, dashboards, and catalogs where 1–5s staleness is legal. |
| **Probabilistic Early Recomputation (XFetch)** | Refresh synchronously/async when `now - (compute_ms × β × ln(rand())) >= expiry`, `β = 1.0` | **1–2** statistically *before* physical TTL expires | **`~1.5 ms`** for 99.99% of readers | Stateless (`O(1)` math, zero lock keys in Redis!); hotter traffic mathematically triggers refresh slightly earlier before expiry. |
| **Negative Caching + Bloom Filter** | Cache `__NULL_SENTINEL__` for `15–60s` when DB returns `0 rows`; optional edge Cuckoo/Bloom filter | **1** per 30s per missing key (instead of thousands/s) | `~1.5 ms` after initial miss | Stops **Cache Penetration** where attackers or buggy loops query nonexistent IDs (`coupon:FAKE999`) that otherwise miss cache forever. |

### How XFetch Probabilistic Early Expiration Works Under the Hood

Why does the academic **XFetch algorithm** (Vattani, Chierichetti & Lowenstein, VLDB) work without distributed Redis locks?

- Whenever a worker recomputes a key, it stores three values together in Redis: `(payload, delta_ms, physical_expiry_ms)`, where `delta_ms` is how long the database actually took to compute that specific key (e.g., `320 ms` for a heavy scoreboard versus `4 ms` for a simple user profile).
- On every cache read, the caller draws a uniform random number `r` between `0` and `1` (whose natural logarithm `ln(r)` is negative, following an exponential tail!) and checks: `now_ms - (delta_ms × beta × ln(r)) >= physical_expiry_ms`.
- Two magical properties emerge automatically:
  1. **Cost-Proportional Lead Time**: Keys that take `320 ms` to rebuild start rolling positive refresh triggers ~1–1.5 seconds before expiry, whereas cheap `4 ms` keys wait until the final 20 milliseconds!
  2. **Traffic-Proportional Triggering**: A cold key read once an hour never wastes background refreshes; a celebrity key hit `25,000 times/s` takes 25,000 random draws per second, guaranteeing with >99.99% probability that **one caller triggers an early rebuild** with plenty of time to overwrite Redis *before* `physical_expiry_ms` ever reaches zero!

### Choosing Staleness Contracts by Domain Invariant

Not every key in your system can serve stale bytes during a refresh:
- **Stale-Safe (`Soft TTL / SWR` Approved)**: Match scoreboards, article view counts, product recommendations, public catalogs, search autocomplete, and dashboards (1–15 seconds of staleness is invisible to humans and saves 99.99% of DB spikes).
- **Stale-Forbidden (Cold-Coalesced Authoritative Only)**: Flash-sale inventory reservation (see [Shopify and flash sales](/architecture/81-shopify-and-flash-sales)), wallet ledger balances, permission revocations, and one-time authentication nonces (must never serve stale affirmative state; coalesce via `Singleflight` or query primary/atomic store directly).

## Capacity & Sizing Math

Using **Little's Law (`L = λ × W`, concurrent in-flight work = arrival rate × service time)**, let us trace the exact queue dynamics on an **8-vCPU PostgreSQL Read Replica** across three designs:

- **System Constants**:
  - Peak arrival rate on `scoreboard:match:9042`: **`λ = 25,000 req/s`** evenly distributed across **`P = 60` app pods** (`416.7 req/s` per pod).
  - Uncontested SQL rebuild latency: **`W_db = 0.320 s` (320 ms)** using `40%` of 1 vCPU core → maximum sustainable throughput of the 8-core DB replica for this heavy query = `8 cores / (0.320 s × 0.40) =` **`62.5 queries/s`** (`PgBouncer default_pool_size = 25`).

1. **Design 1 — Naive Hard TTL (`EXPIRE 10`), No Coalescing**:
   - Requests arriving during the 320 ms gap while Redis returns `NIL`: `L = 25,000 req/s × 0.320 s =` **`8,000 concurrent DB queries`**.
   - Overload ratio against the 25-connection DB pool: `8,000 / 25 =` **`320× instantaneous overload`**!
   - Time required just to drain that single 320 ms burst at `62.5 queries/s`: `8,000 / 62.5 =` **`128.0 seconds`**!
   - Because Envoy/client timeouts fire at `2.0 s` and issue 1 automatic retry, effective arrival rate jumps to `50,000 req/s`, trapping PostgreSQL in **metastable failure** (0% goodput even hours later after championship traffic drops to 2,000 req/s!).

2. **Design 2 — Hard TTL + Per-Pod `Singleflight` Only**:
   - Each of the 60 pods collapses its `416.7 × 0.320 ≈ 133` concurrent callers into **1 pod-level DB request**.
   - Peak concurrent queries arriving at PgBouncer drops from **`8,000` → `60`** (**133× reduction**).
   - PgBouncer executes 25 queries in Wave 1 (`0–320 ms`), 25 in Wave 2 (`320–640 ms`), and 10 in Wave 3 (`640–960 ms`). Database CPU peaks briefly for under 1 second without crashing, though viewer p99 latency spikes to **~960 ms** every 10 seconds.

3. **Design 3 — Per-Pod `Singleflight` + Redis Soft TTL (`10s` / `60s`) + `SET NX PX 3000` Lease**:
   - At `t = 10.000 s`, Pod 19 wins the `3,000 ms` lease and dispatches **1 background SQL query** (`1 of 25` PgBouncer slots = `4%` pool usage, `0.1 QPS` average load).
   - All **8,000 user requests** arriving between `10.000 s` and `10.320 s` receive the warm soft-expired scoreboard from Redis in **`1.5 ms` p99**.

| Architecture | Concurrent DB Queries at Expiry | Time to Drain DB Queue | Viewer p99 Latency at Expiry | Outcome |
|---|---|---|---|---|
| **Naive Hard TTL** | 8,000 | 128.0 seconds (melts down) | `504 Gateway Timeout` | Total outage + metastable retry loop |
| **Per-Pod `Singleflight` Only** | 60 (1 per pod) | 0.96 seconds (3 waves in PgBouncer) | ~960 ms spike every 10s | Survivable; noticeable tail-latency sawtooth |
| **`Singleflight` + Soft TTL + Lease** | **1** | **0.32 seconds (background)** | **~1.5 ms flat** | Zero DB spike, zero user latency bump |

## Failure Modes: What Happens When You Skip This

### 1. First-Caller Context Cancellation Aborting 400 Coalesced Peers (`Singleflight` Cancellation Trap)
- **Trigger**: Request #1 arrives on Pod 4 (`GET /scoreboard`), misses cache, enters `singleflight.Do(key, fn)`, and passes its own HTTP `req.Context()` into the PostgreSQL driver call. Fifty milliseconds later, User #1 closes their mobile app (`TCP RST`), while Requests #2 through #400 have joined that `singleflight` group.
- **Exact Cascade**: Canceling `req.Context()` immediately aborts the in-flight PostgreSQL query with `context.Canceled`—and `singleflight` broadcasts that `context.Canceled` error simultaneously to **all 399 healthy waiting users**, returning `500 Internal Server Error` to 399 people because 1 person closed a tab! Worse, the very next arrival starts the heavy DB query all over again from scratch.
- **Architectural Fix**: Always execute shared `singleflight` callbacks using a **detached background context with an independent fixed deadline** (e.g., `context.WithTimeout(context.WithoutCancel(ctx), 1500*time.Millisecond)`), while letting individual waiting HTTP handlers `select` on *either* the shared result channel *or* their own caller deadline independently.

### 2. Wedged Refresher Freezing All Waiters Until Pod OOM
- **Trigger**: A `singleflight` leader calls a downstream service without a hard socket read timeout (or acquires a Redis lock using non-atomic `SETNX` followed by `EXPIRE`, crashing right before `EXPIRE`).
- **Exact Cascade**: In `singleflight`, every new arrival for that key parks its goroutine and HTTP request buffer in RAM waiting on the hung leader; at 417 req/s per pod, 12,500 suspended request buffers accumulate in 30 seconds and OOM-crash the pod. With a leaked `SETNX` lock lacking `PX`, every pod across the cluster sees the lock stuck forever and refuses to refresh!
- **Architectural Fix**: Combine **single-command atomic leases (`SET key token NX PX 3000`)**, hard downstream timeouts (`1,500 ms`), a per-key waiter ceiling (`max_waiters = 500`, shedding excess fast with stale fallback or `503`), and `singleflight.Forget(key)` after a soft threshold (`800 ms`) so one hedged retry can unstick a stalled leader.

### 3. Cache Penetration Flood on Nonexistent IDs
- **Trigger**: An external scraper or broken link fires `12,000 req/s` for `GET /api/users/999999999` (an ID that does not exist in PostgreSQL).
- **Exact Cascade**: Every lookup misses Redis, queries PostgreSQL (`SELECT ...` returns `0 rows`), and because naive cache-aside code writes to Redis `only if user != nil`, **Redis remains permanently empty for `999999999`**. Wave after wave punches straight through to PostgreSQL 24/7.
- **Architectural Fix**: Store an explicit **Negative Cache Sentinel** (`{"_not_found": true}`) in Redis with a short **`15–60 second` TTL** whenever PostgreSQL returns `0 rows` (and delete or overwrite the sentinel if that key is later created). For random-UUID scraping attacks probing millions of distinct fake keys (which would bloat Redis RAM with sentinels), reject unknown IDs upfront using a compact **Bloom or Cuckoo Filter** (~1.5 MB RAM per million valid IDs!).

### 4. Cold-Cluster Restart Metastable Meltdown ("The Empty-Cache Death Spiral")
- **Trigger**: All 6 Memcached nodes reboot simultaneously after a cloud maintenance event during peak evening load (`90,000 total RPS` across 8 million distinct catalog/user keys, where a 97% hit ratio normally sends only `2,700 QPS` to PostgreSQL).
- **Exact Cascade**: Because requests span *millions of distinct keys*, single-key `singleflight` barely coalesces anything—PostgreSQL suddenly receives **`90,000 QPS` (33× its max capacity)**! Every SQL query times out at 2 seconds *before* completing and writing back to the cache. Because timed-out queries never populate the cache, the hit rate stays pinned at **0% forever** even after traffic drops below normal!
- **Architectural Fix**: Never reboot an entire cache tier simultaneously; drain and patch one shard/replica at a time. When recovering from a disaster cold start, **pre-warm the top 10,000 Zipfian hot keys** offline from a snapshot/analytics view first, and ramp traffic gradually (`5% → 20% → 50% → 100%`) behind [backpressure and admission control](/architecture/20-backpressure-and-admission-control) (`HTTP 503` fast-reject at PgBouncer/app boundary) so admitted DB queries finish fast and actually populate the cache!

## 💡 Tips & Tricks

- **Performance**: Put a tiny **200–500 ms in-process L1 LRU cache** (e.g., 2,000 keys max, storing immutable byte slices) in front of Redis inside your API pods; for a viral celebrity post or global feature-flag bundle, it drops network calls to that single Redis shard from `80,000/s` down to `120/s` (`60 pods × 2 refreshes/s`).
- **Elegance**: Implement **XFetch probabilistic early expiration** (`now - (delta_ms * beta * ln(rand())) >= expiry_ms` with `beta = 1.0`) when refactoring value schemas for soft-TTL envelopes isn't practical; storing just `[payload, last_compute_duration_ms]` lets probability wake up 1 caller slightly early to refresh hot keys seamlessly before physical deletion.
- **Observability**: Track four distinct Prometheus counters on every cached endpoint: `cache_hit_fresh`, `cache_hit_stale`, `cache_miss_leader`, and `cache_miss_coalesced`. Healthy stampede protection shows `cache_miss_coalesced >> cache_miss_leader` during cold spikes and `cache_miss_leader <= 1 / logical_ttl` steady-state.
- **Bulkheads**: Run asynchronous soft-TTL background refreshes inside a **bounded worker pool** (e.g., max 12 concurrent background DB refreshes per pod); never spawn unbounded `go refresh()` / detached promises, or a simultaneous logical expiry across 5,000 keys will still flood your DB pool!
- **Warming**: Thanks to Zipfian power-law distributions in real user traffic, pre-loading just the **top 2% most requested keys** typically captures **75–85% of all read hits**, letting you survive cold failovers smoothly.
- **Push-Driven Refresh**: For ultra-critical small datasets (such as active tournament scoreboards, currency FX rates, or feature flags—only a few thousand keys total!), invert the model completely: have an event consumer or cron worker **push updated values proactively into Redis with a long 24-hour physical TTL** so user read threads **never** trigger a database query on miss!

## ⚠️ Edge Cases & Gotchas

- **Mutating the Shared `Singleflight` Object Reference (Cross-User Data Race!)**: In Go, Java, and Node.js, `singleflight` / shared-promise maps hand the **exact same in-memory pointer/object** to all 200 concurrent callers on that pod! If Handler A decorates the returned struct/dict in place (`board.viewerIsSubscribed = true` or `delete user.internalNotes`), it mutates memory concurrently while Handler B is serializing JSON—causing panics or **leaking User A's personalized flags to User B**! Always return **immutable pre-serialized `[]byte` / frozen objects** or deep-clone before per-user decoration.
- **Lock Release Deleting the Next Pod's Lock**: If Pod A acquires `SET lock:k <uuid_A> NX PX 3000`, suffers a 3.5-second JVM GC pause (so the lock auto-expires at `3.0s` and Pod B acquires `lock:k` with `<uuid_B>`), and Pod A wakes up and runs an unconditional `DEL lock:k`, Pod A just deleted Pod B's active lock! Always release locks via an atomic Lua compare-and-delete check (`if redis.call("get",KEYS[1]) == ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end`).
- **Unnormalized Composite Cache Keys Defeating Coalescing**: Building cache keys from raw query maps (`"search:" + req.RawQuery`) means `?lang=en&page=1` and `?page=1&lang=en` (or `?page=1&_t=1735...`) create **distinct `singleflight` keys**—letting 5,000 semantically identical queries bypass coalescing and slam Postgres! Canonicalize and sort key parameters strictly before entering `singleflight`.
- **Stale-Read Boundary Violations on Inventory / Ledger Balances**: Serving 10-second stale data via Soft TTL is wonderful for leaderboards, article counts, and recommendations—and **catastrophic** for seat availability, wallet balances, or auth revocation! Explicitly classify which domain invariants forbid `stale-while-revalidate` and force those reads through cold-coalesced authoritative paths or atomic DB transactions.
- **Caching Transient Downstream Empty/Partial Responses**: If a downstream microservice returns an empty list `[]` because *its* internal circuit breaker tripped with a swallowed error, caching `[]` under a 60s physical soft-TTL envelope hides real user items for a full minute! Only write cache envelopes when every mandatory upstream dependency reports explicit success.
- **Panic Propagation Inside `Singleflight`**: In Go's standard `x/sync/singleflight`, if the leader function `panic`s (e.g., nil pointer on malformed row), `singleflight` re-panics across **all 200 waiting goroutines simultaneously**, crashing the entire pod process even if individual HTTP handlers had outer recovery middleware! Always place an explicit `recover()` converting panics into returned `error` values *inside* the `singleflight.Do` closure.

### Key Takeaways for Production Reviews
1. **TTL jitter** spreads batch expirations across distinct keys; **`Singleflight` + Soft TTL / XFetch** protects single hot keys from synchronized rebuild storms.
2. Always run coalesced leader queries on a **detached timeout context**, return **immutable bytes**, and cap **database concurrency with PgBouncer + load shedding** so cold restarts never enter a metastable timeout loop.
3. Guard nonexistent-ID lookups with **short-TTL negative caching (`15–60s`)** or a front-door Bloom filter.

## 🧠 Spot the Architecture Flaw

A live sports-betting API serves championship odds at **40,000 requests/s** across **50 Go pods** backed by Redis and an 8-core PostgreSQL database (maximum sustainable odds-calculation throughput: **80 queries/s**; single query duration: **`150 ms`**). After suffering an expiry outage last Sunday, the team deploys two fixes:
1. Every pod writes `odds:championship:main` to Redis with **`10s ± 10%` random TTL jitter** (expiring randomly between `9.0s` and `11.0s`).
2. Whenever a pod gets `NIL` from Redis, it tries an atomic lock: `SET lock:odds:main <pod_id> NX PX 2000`. If it **wins** the lock, it queries PostgreSQL and writes to Redis. If it **loses** the lock (`NIL`), it immediately queries PostgreSQL directly anyway *"so losing pods never block user requests waiting on another pod."*

Calculate the exact number of concurrent queries that will hit PostgreSQL the very next time `odds:championship:main` expires, explain why both fixes fail, and give the correct production design.

<details>
<summary>Check your reasoning</summary>

1. **Exact Math — `6,000` Concurrent Queries (`500×` Database Overload!)**:
   - First, `±10%` TTL jitter accomplishes **nothing** for a single hot key (`odds:championship:main`); whether the random TTL lands on `9.3s` or `10.8s`, at that exact millisecond the key physically disappears from Redis for all 50 pods simultaneously.
   - During the `150 ms` (`0.150 s`) window while the 1 lock-winning request computes odds in PostgreSQL, `40,000 req/s × 0.150 s =` **`6,000 requests`** arrive at Redis and see `NIL`.
   - Request #1 wins `SET NX PX 2000` and queries PostgreSQL (`1` query). Requests #2 through #6,000 fail `SET NX`—and because the fallback queries PostgreSQL directly, **all 5,999 losers immediately query PostgreSQL too**! PostgreSQL gets hit with **`6,000` concurrent queries (`40,000 QPS` rate)** against an `80 QPS` ceiling, melting down instantly.

2. **The Production Fix**:
   - Store `odds:championship:main` using a **Soft TTL envelope** (`logical_ttl = 2s..5s`, `physical_ttl = 15s`) with an explicit `generated_at` timestamp; the single pod winning `SET lock:odds:main <uuid> NX PX 1000` refreshes odds in the background while readers serve the current copy in `1.5 ms` (and if `now - generated_at > 6s` max-staleness safety cap for betting risk, temporarily suspend bet acceptance with `503 Odds Refreshing` rather than stampeding Postgres!).
   - Wrap every pod's lookup in **per-pod `singleflight`** (with detached `context.WithoutCancel` + `500 ms` timeout and immutable byte return slices) so even on a true cold start, 6,000 callers collapse to at most 50 pod leaders.
   - On a true cold miss when `SET NX` loses, **never fall back to querying PostgreSQL directly**—wait up to `250 ms` on a Redis Pub/Sub wakeup / `20 ms` backoff poll for the lock winner to populate Redis, or shed excess load cleanly with `503`.

</details>
