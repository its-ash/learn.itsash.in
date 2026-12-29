---
title: "Cache-aside and invalidation"
description: "Balance freshness against repeated database work."
section: "Caching"
tags: ["caching", "reader", "cache lookup", "database on miss", "cache fill"]
---

# Cache-aside and invalidation

💡 **In plain English**: A cache is an **uncoordinated, eventually consistent, distributed replica with no MVCC, no locks, and no versioning**. Every cached copy is a lie about current state — the question is *how dangerous* that lie is. Cache-aside is the pattern where you read cache first, miss, then read DB, then fill cache — but every refill can race concurrent writers unless you version-stamp payloads and refuse stale writes.

### From steady state to dual catastrophe

Imagine running a high-traffic retail storefront serving 40,000 product page views per second. Because product descriptions and localized prices change only a few times a day, your team places a Redis cluster in front of PostgreSQL using the classic **cache-aside** pattern—achieving a 98.5% cache hit ratio and keeping your single PostgreSQL Read Replica humming comfortably at 600 queries/s.

Then two seemingly routine Monday afternoon events trigger a dual catastrophe: first, a merchandiser fixes a pricing typo (`$19.99 → $199.99`), your API updates PostgreSQL and immediately executes `DEL product:8821:en`, yet for the next **6 full hours** every shopper continues buying the $199.99 jacket for **$19.99**!

Second, at midnight, 50,000 catalog items imported in a single batch job twenty-four hours earlier hit their exact `TTL = 86400s` expiration simultaneously—unleashing **38,000 cache misses/s** directly onto PostgreSQL, exhausting PgBouncer in 400 milliseconds, and taking down checkout across the entire company.

Beginners think cache-aside is five trivial lines of pseudocode: check Redis, query SQL on miss, `SET` with a TTL, and `DEL` after write. A Principal Architect knows a cache is an **uncoordinated distributed replica lacking transactional MVCC isolation**—meaning concurrent read-miss refills race out-of-order against writer `DEL` calls, hot-key expirations cause **thundering-herd stampedes**, non-existent keys allow attackers to pierce straight through to disk (**cache penetration**), and a misconfigured `maxmemory-policy` or `BGSAVE` copy-on-write fork silently OOM-kills your Redis primary under load.

::request-flow{notes="Ask for a product description in a specific language.|Include version and locale in the key and check freshness.|On a miss, retrieve the authoritative revision.|Prevent a late refresh from replacing a newer value." actions="Check,Miss,Refill,Hit" fork="2" branch="Cached response" reason="Hit skips the database" steps="Reader/Cache lookup/Database on miss/Cache fill"}
::

::scale-bars{title="Sizing layers for 25M cached entries (per primary then full fleet)" bars="Raw payload + key bytes,38,9.15 GB logical|Real Redis footprint,52,12.5 GB after jemalloc + expiry overhead|Fragmentation + replicas headroom,65,15.63 GB cluster maxmemory|Fork CoW failover rating,100,24.05 GB primary VM RAM|Fleet with cross-AZ replicas,100,48 GB across 3 primaries + 3 replicas"}
::

<details>
<summary>Check your reasoning: Quick thought experiment before diving in</summary>

**Scenario**: When updating a product price, Developer A insists on **deleting the Redis key *before* committing to PostgreSQL** (`DEL cache` → `UPDATE db`) so nobody ever reads stale cache after commit. Developer B insists on **committing to PostgreSQL first, then deleting Redis** (`UPDATE db` → `DEL cache`). Under normal high-read traffic (1,000 reads/s, 1 write/hour), which order causes near-100% guaranteed multi-hour stale cache corruption, and can *the other* order still go stale too?

**Answer**:
- **Developer A (`DEL` before `UPDATE`) breaks almost 100% of the time!** At 1,000 reads/s, another request arrives `1 ms` after `DEL`, sees a cache miss while PostgreSQL's `UPDATE` (`5 ms`) hasn't committed yet, reads the **old** value from PostgreSQL, and writes the stale value right back into Redis with a fresh 6-hour TTL!
- **Developer B (`UPDATE` then `DEL`) is vastly safer, *but can STILL go stale*** in a subtle race: Reader 1 misses an empty/expired cache at `T = 0` and queries PostgreSQL (`old v1`), stalls in a 15-ms GC/CPU schedule pause, Writer commits `v2` (`T = 4 ms`) and runs `DEL` (`T = 5 ms`), and Reader 1 wakes up at `T = 16 ms` and executes `SET product:8821 = old_v1`! Completely closing that race requires **version-guarded cache writes** (Lua monotonic version check, lease tokens, or embedding the version in the key!).

</details>

## Production Topology & Component Wiring

A resilient production cache-aside topology protects both freshness and database survival under cache failures:

1. **Edge & Stateless API Pool**:
   - Requests pass through Cloudflare/NGINX to stateless API pods (for example, 60 pods). Each pod maintains persistent multiplexed TCP connections to **Redis Cluster** (or Valkey Cluster) and a separate transaction-pooled connection path to **PgBouncer → PostgreSQL**.
   - **L1 Tiny In-Pod Hot-Key Micro-Cache (`100–500 ms` TTL)**: For extreme celebrity/homepage hot keys (`> 50,000 reads/s` on a single key, which can saturate 1 single-threaded Redis shard's network/CPU!), each pod keeps a tiny 32 MB bounded W-TinyLFU local memory cache (`TTL = 250 ms`), capping Redis load per key at `60 pods × 4 req/s = 240 req/s`!
2. **L2 Distributed Cache Tier (Redis / Valkey Cluster)**:
   - **16,384 Hash Slots** partitioned across `M` Primary shards, each paired with **1 Replica shard in a separate AZ** (`M × 2` nodes total).
   - Structured versioned keys: `prod:v3:{8821}:en` (using `{8821}` hash tags *only* when multi-key Lua operations for the same entity must share one slot, compressed via Zstandard/MessagePack when payloads exceed `1 KB`).
3. **Stampede-Protected Miss Path (Singleflight + Lease / Soft-TTL)**:
   - On an L2 Redis miss, the pod first coalesces concurrent in-process requests via **in-memory `Singleflight`** (so 80 concurrent requests inside Pod #1 share **1** Redis/DB lookup instead of 80!), and acquires a short **distributed Redis fill lease** (`SET lock:prod:8821 <token> NX PX 1500`) or serves a **soft-TTL stale payload** while **exactly 1 background thread** queries PgBouncer → PostgreSQL (`statement_timeout = 2s`).
4. **Reliable Invalidation Path (Synchronous Best-Effort + Async CDC Safety Net)**:
   - On a price edit, the writer commits `version = version + 1` inside PostgreSQL (alongside an `outbox` / WAL change), immediately deletes or advances the cache entry via a **Lua monotonic-version upsert/delete script** (`only overwrite if incoming_db_version > cached_version`), and **Debezium CDC** tails the PostgreSQL WAL to replay idempotent invalidations within `50–150 ms`—guaranteeing that even if the API pod crashed 1 microsecond after `COMMIT` (before reaching Redis!), the stale key is still evicted automatically!

## Technology Choices & Critical Parameters

Every Redis/Memcached operational parameter directly controls whether a memory spike causes graceful LRU eviction, sudden write failures, or kernel OOM termination:

| Cache Engine & Policy | Memory & Threading Model | Best Workload Fit | Critical Tuning Parameters | Catastrophic Failure When Misconfigured |
| :--- | :--- | :--- | :--- | :--- |
| **Redis / Valkey (`allkeys-lfu` / `allkeys-lru`)** | Single-threaded command loop + background I/O threads (`io-threads 4`), jemalloc allocator | Pure read-through / cache-aside layer where **100% of keys are reconstructible** from SQL | `maxmemory` (**65–70% of VM RAM!**), `maxmemory-policy allkeys-lfu`, `activedefrag yes`, `lazyfree-lazy-eviction yes`, `timeout 300` | Leaving default `maxmemory-policy noeviction` causes Redis to throw **`OOM command not allowed`** errors on every cache refill once memory hits 100%, breaking miss recovery or freezing mixed workloads! |
| **Redis Mixed Store (`volatile-lru` Trap!)** | Same Redis instance mixing ephemeral cache keys (with TTL) + permanent locks/queues (no TTL) | **Anti-pattern**—avoid sharing cache and durable state! | `volatile-lru` / `volatile-lfu` only evicts keys that have an `EXPIRE` set | If permanent non-TTL keys grow to 100% of `maxmemory`, `volatile-lru` finds zero evictable keys and reverts to hard `OOM` write errors across the entire instance! Always isolate **Pure Cache Redis** (`allkeys-lfu`, persistence `save ""` disabled!) from **State/Queue Redis** (`noeviction` + AOF `everysec`). |
| **Memcached** | Multi-threaded slab allocator (`1 MB` default max item, configurable `-I`) | Massive multi-core pure key-value string/blob caching (`100 GB+` per node, zero fork CoW risk!) | `-m` memory cap, slab growth factor `-f 1.25`, `-o modern` (slab rebalance + Segmented LRU) | Lacks server-side data structures, Lua atomic version compare, pub/sub, and built-in replication (cold empty node on crash unless warmed via Mcrouter shadow traffic). |

### Hidden Redis Memory & Persistence Parameters Pros Tune First
- **Disable RDB/AOF on Pure Cache Clusters (`save ""` and `appendonly no`)**: A pure cache whose source of truth is PostgreSQL often shouldn't run periodic `BGSAVE` RDB snapshots! Why? Because `BGSAVE` calls Linux `fork()`. Under heavy write churn (cache refills + TTL updates), **Copy-on-Write (CoW)** duplicates mutated 4 KB memory pages, suddenly **doubling Redis RSS memory from 24 GB to 48 GB** and triggering the Linux OOM-Killer! (Note: full replication resync still uses fork unless diskless/sufficient headroom exists—hence capping `maxmemory` at **65–70% of physical VM RAM**!).
- **`repl-diskless-sync yes` & `repl-backlog-size 256mb`**: Streams replica full-resync snapshots directly over sockets without hitting disk IOPS, while a generous **`256 MB` replication backlog ring buffer** ensures brief 30-second cross-AZ network blips recover via fast incremental **PSYNC** instead of triggering an expensive full-memory `fork()` resync!
- **`lazyfree-lazy-eviction yes` & `lazyfree-lazy-expire yes`**: Unlinks giant keys asynchronously on a background bio thread (`UNLINK` semantics) instead of blocking the single-threaded Redis event loop for 80 ms freeing a 500,000-element hash!

### Caching Topologies Compared: Cache-Aside vs Read-Through vs Write-Through vs Write-Behind

| Pattern | Read Flow | Write Flow | Consistency & Failure Trade-Off | Best Real-World Use Case |
| :--- | :--- | :--- | :--- | :--- |
| **Cache-Aside (Lazy Loading)** | App checks Cache → on miss queries DB → App populates Cache | App commits to DB → App + CDC invalidates (or version-updates) Cache | **Resilient to cache failure** (falls back to DB if rate-limited); only caches actually requested keys; requires version guard against stale miss refills | **90% of general web OLTP** (product catalogs, user profiles, permissions, rendered views) |
| **Read-Through / Refresh-Ahead** | Cache proxy/library owns DB fetch transparently + refreshes hot keys before `soft_ttl` expires | Same as Cache-Aside (`DB commit → invalidate`) | Eliminates tail-latency spikes & thundering herds on hot keys via background single-leader refresh | Homepage feeds, feature-flag configs, token JWKS public keys |
| **Write-Through** | App reads directly from Cache | App writes synchronously to Cache + DB together | **Dangerous without DB-version fencing**: out-of-order concurrent writers leave Cache & DB diverged; fills RAM with write-once keys nobody ever reads! | Strict read-heavy pipelines backed by single-writer serialized partitions |
| **Write-Behind (Write-Back)** | App reads & mutates Cache in RAM (`0.3 ms`) | Cache flushes batched dirty state asynchronously to DB every `N` seconds | **`RPO > 0` data loss risk** if Redis shard + replica lose power before DB flush! Never use for money or orders! | Ephemeral high-velocity counters: video view counts, typing/presence heartbeats, API rate-limit buckets |

## Capacity & Sizing Math

Beginners size Redis by multiplying payload bytes by key count (`25M × 340B = 8.5 GB` → *"buy a 12 GB node!"*) and crash in production at 55% logical capacity. Let us do the **real Principal Architect jemalloc + dict-entry + fragmentation + failover math**.

| Memory / Capacity Layer | Formula | Exact Byte / Cluster Calculation | Why Beginners Miss It |
| :--- | :--- | :--- | :--- |
| **1. Raw Logical Payload + Key** | `25M × (340B val + 26B key)` | **`9.15 GB`** | What naive back-of-the-envelope math stops at |
| **2. Redis `dictEntry` + `robj` + `expires` + `jemalloc` Rounding** | `25M × ~500B` actual slab allocation (`+86B` metadata + rounding) | **`12.50 GB`** (`+36.6%` overhead!) | Every TTL key allocates 2 hash-table entries + `redisObject` + power-of-2 bucket pointers |
| **3. Fragmentation + Replica Output Buffers (`1.25×`)** | `12.50 GB × 1.25` | **`15.63 GB` cluster `maxmemory`** | Variable payload sizes fragment jemalloc arenas + `256 MB` replication backlog |
| **4. Linux `fork()` Copy-on-Write Headroom (`/ 0.65`)** | `15.63 GB / 0.65` | **`24.05 GB` Primary VM RAM** | Replica resync `fork()` duplicates mutated 4 KB pages under live write churn |
| **5. High-Availability Cross-AZ Replicas (`× 2`)** | `3 Primaries (8 GB) + 3 Replicas (8 GB)` | **`48.0 GB` total fleet (`6 × 8 GB` nodes)** | Instant `< 5s` warm failover without cold-cache database meltdown! |

### Defense-in-Depth Stampede & Freshness Architecture

To make a `60,000 RPS` cache tier immune to thundering herds, stale overwrites, and cold restarts simultaneously, combine four cooperating mechanisms:

1. **Layer 1 — In-Pod `Singleflight` Coalescing**: Deduplicates simultaneous misses for the same key *inside* each Go/Node/Rust process so 200 goroutines waiting on `prod:8821` share a single outbound Redis/SQL call.
2. **Layer 2 — Logical Soft-TTL + Distributed Single-Leader Refresh**: Embed `soft_expire_at = now + 3600s` inside the payload while setting Redis physical `EX 7200` (with `±15%` jitter). Once `now > soft_expire_at`, callers immediately return the slightly stale value in `< 0.5 ms` while **1 winner** of `SET lock:refresh:8821 1 NX PX 2000` queries Primary/Replica SQL in the background and advances the cache!
3. **Layer 3 — Monotonic Version-Fenced Refills (Lua CAS)**: Every cached payload carries `db_version` (or Primary WAL `lsn`). Both writer invalidations (writing a `60s` version tombstone `v = 19`) and reader miss-refills execute an atomic Lua compare that **refuses to overwrite Redis whenever `cached_version >= candidate_version`**.
4. **Layer 4 — Database Concurrency Bulkhead**: Wrap the SQL fallback client in a hard semaphore (`max_concurrent_misses = 40` per pod) so even a total Redis cluster loss sheds excess cold misses cleanly (`503` / degraded static shell) instead of cascading into a PgBouncer/PostgreSQL death spiral.

### Workload Assumptions
- **Active cached keyspace**: **25,000,000 cached items** (20M localized product payloads + 5M short-TTL negative-cache / category entries).
- **Average serialized payload**: `340 bytes` compressed JSON/MsgPack; average key name (`prod:v1:01932a8f:en-US`): `26 bytes`.
- **Traffic**: **`60,000 reads/s`** peak, target **`98.5%` hit ratio**.
- **PostgreSQL Read Pool Ceiling**: Primary + 2 Read Replicas can survive at most **`4,500 complex catalog queries/s`** before CPU hits 85% and checkout latency degrades.

### Step-by-Step Sizing Calculation

1. **True Per-Key Redis Memory Footprint (Payload + Internal Overhead)**:
   - Every Redis key with a TTL carries internal C metadata on 64-bit Linux:
     - Top-level `dictEntry` (key/val/next pointers): `24 bytes`
     - `expires` dictionary `dictEntry` + 64-bit ms timestamp: `24–32 bytes`
     - `redisObject` (`robj` type, encoding, LFU bits, refcount, ptr): `16 bytes`
     - Two `sds` headers (key string + value string) + hash-table bucket pointer slots (`~1.5×` power-of-2 hash table load factor): `~22 bytes`
     - **Subtotal metadata overhead ≈ `~86 bytes` per key** before a single byte of key or payload!
   - Raw per-key bytes = `340B (payload) + 26B (key) + 86B (metadata)` = `452 bytes` → **jemalloc rounds `340B + sds` up to the `384B` or `448B` size class**, bringing actual allocated footprint to **`~500 bytes per key`**.
2. **Cluster RAM With Fragmentation & Fork Headroom**:
   - Raw allocated memory across 25M keys = `25,000,000 × 500 bytes` = **`12.5 GB`**.
   - Apply **`1.25×` allocator fragmentation + replication client output buffer (`client-output-buffer-limit replica`)** = **`15.6 GB` `maxmemory`**.
   - Apply **`0.65` CoW fork headroom rule** (so replica resync `fork()` never hits Linux OOM-Killer): `15.6 GB / 0.65` = **`24.0 GB` physical Primary RAM**!
   - **Topology**: Provision **3 Shards × (1 Primary + 1 Cross-AZ Replica) = six `8 GB` RAM instances** (`24 GB` total Primary RAM, `maxmemory 5.2gb` per node). Losing 1 Primary shard promotes its hot Replica in `< 5s` with **100% warm cache**; even losing an entire shard pair only misses `33%` of keys instead of `100%`!
3. **Database Blast-Radius & Hit-Ratio Math**:
   - At `98.5%` hit ratio: `60,000 × (1 - 0.985)` = **`900 DB queries/s`** (`20%` of PostgreSQL's `4,500 QPS` ceiling—healthy!).
   - Notice the nonlinear cliff: a seemingly tiny **6.5% drop in hit ratio** from `98.5%` down to **`92.0%`** multiplies database load **5.3×** (`60,000 × 0.08` = **`4,800 DB queries/s` → total PostgreSQL saturation!**). Always monitor **absolute miss RPS (`misses/sec`)**, never just hit percentage!
4. **TTL Jitter Spread Against Synchronized Batch Expirations**:
   - Setting uniform `TTL = 3600s` on 50,000 keys pre-warmed at `00:00:00` expires all 50,000 keys inside a 2-second window at `01:00:00`. Adding **±15% uniform random jitter** (`TTL = 3600 + random(-540, +540)` seconds) spreads those 50,000 expirations across a **1,080-second (18-minute) window** → cutting background refill rate from **`25,000 misses/s` down to `46 misses/s`** (**540× reduction**)!

## Failure Modes: What Happens When You Skip This

1. **Hot-Key Expiration Stampede (Thundering Herd)**:
   - **Trigger**: Your homepage hero banner or viral flash-sale product receives `18,000 reads/s`. At `T = 3600.000s`, its single Redis key `prod:hero` expires. The underlying SQL rebuild query takes `45 ms` (joining 4 catalog/inventory/promo tables).
   - **Exact Cascade**: During the `45 ms` it takes the very first miss to query PostgreSQL and refill Redis, **`18,000 req/s × 0.045 s = 810 concurrent requests`** all miss Redis simultaneously and **all 810 slam PgBouncer with the exact same heavy 4-table SQL join**! All 150 PostgreSQL connections block at 100% CPU, query latency balloons from `45 ms` to `4,000 ms` (allowing `72,000` more misses to pile on!), and the database collapses completely over a single expired key.
   - **Architectural Fix**: Combine **in-pod `Singleflight` request coalescing** (collapses 810 misses across 60 pods down to at most `60`—1 per pod!) with **Logical Soft-TTL + Early Probabilistic / Lease Refresh (`stale-while-revalidate`)**: store `{ data, soft_exp: T+3600 }` with a physical Redis `EX 7200`. When `NOW() > soft_exp`, **1 pod** wins `SET refresh:prod:hero 1 NX PX 3000` to refresh from SQL asynchronously while the other 809 callers immediately receive the cached response in `0.4 ms`!
2. **Cache Penetration Attack (Querying Millions of Non-Existent IDs)**:
   - **Trigger**: A scraper or buggy partner integration hammers `GET /v1/products/{random_uuid}` at `12,000 req/s` using IDs that **do not exist** in PostgreSQL.
   - **Exact Cascade**: Every lookup misses Redis (`nil`), queries PostgreSQL (returning `0 rows`), and because naive cache-aside code runs `if (row != null) redis.set(...)`, **nothing gets cached**! All `12,000 req/s` bypass Redis permanently and hammer PostgreSQL B-trees at 100% miss rate.
   - **Architectural Fix**: First, reject malformed ID formats at the API edge before touching Redis. Second, **negative-cache misses** by writing a compact sentinel (`"__NULL__"`) into Redis with a **short TTL (`30–60 seconds` + jitter)** so repeated lookups hit Redis, optionally guarded by a memory-resident **Cuckoo / Counting Bloom Filter** of valid product IDs when random-UUID cardinality could pollute `allkeys-lfu`.
3. **Stale Refill Overwrite Race (Late Reader Clobbering Fresh Invalidation)**:
   - **Trigger**: Pod A misses an uncached key (`T = 0`), reads `price = $19.99 (version = 4)` from an async Read Replica (`30 ms` lag), pauses for `25 ms` on CPU scheduling, while Pod B commits `price = $199.99 (version = 5)` on Primary (`T = 5 ms`) and deletes Redis (`T = 6 ms`). Pod A wakes up at `T = 26 ms` and calls `SET prod:8821 '{"price":19.99,"v":4}' EX 21600`.
   - **Exact Cascade**: The deleted stale value resurrects inside Redis with a full **6-hour TTL**—and because nobody edits the product again, it stays poisoned for 6 hours! (Reading cache misses from an **async lagging Read Replica** widens this race window from `5 ms` to **`50–500 ms`**, making stale refills routine under load!)
   - **Architectural Fix**: Store `(version, payload)` in Redis and perform cache writes/invalidations via a **4-line atomic Lua check**: on write/invalidation, instead of plain `DEL` (which erases version history!), either write a short-TTL **tombstone marker holding `v = 5`** (`SET prod:8821 tombstone:v5 EX 60`) or directly publish `(v = 5, new_payload)`—and require every reader miss-refill Lua script to **abort `SET` if `existing_version >= incoming_version`**!
4. **Full-Cluster Cold Cache Avalanche After Power/Deployment Reset**:
   - **Trigger**: A buggy Terraform change recreates the Redis subnet (or an operator runs `FLUSHALL` in production), dropping hit ratio from `99%` to **`0%`** instantaneously while `60,000 req/s` live user traffic is flowing.
   - **Exact Cascade**: Even with healthy databases, PostgreSQL sized for `1,000 QPS` suddenly receives `60,000 QPS`. Every SQL query times out (`statement_timeout`), meaning **zero API pods ever succeed in refilling Redis**! Even after engineers fix Redis, the site stays trapped in a **metastable death spiral**: Redis stays empty because DB times out, and DB times out because Redis is empty!
   - **Architectural Fix**: Enforce **concurrency circuit breakers / adaptive load shedding** around the DB miss path (e.g., max `2,500` total concurrent in-flight DB cache-miss fetches across pods; excess misses fail fast `503 Retry-After: 2` or serve static fallback rather than killing PostgreSQL!), letting those `2,500` queries succeed in `4 ms` and **re-warm the top 95% Zipf hot keys inside 10–15 seconds**!

## 💡 Tips & Tricks

- **Invalidation Golden Rule**: Prefer **immutable versioned keys** whenever a parent manifest knows the version (`catalog_manifest` points to `prod:8821:v5`), and when key names must stay stable (`user_profile:42`), combine **synchronous post-commit Lua versioned invalidation** with a **Debezium WAL/CDC async invalidator** so pod crashes after DB `COMMIT` never leave permanently orphaned stale cache entries.
- **Sizing**: Benchmark serialized value sizes! Switching plain verbose JSON (`1.8 KB` with repeated field names) to **MessagePack/Protobuf + Zstandard dictionary compression** routinely shrinks Redis values by **65–80%**, cutting both RAM node count and 10GbE NIC egress bandwidth in a single deploy.
- **Operations**: **Never run `KEYS prod:*` in production Redis** (it scans all 25 million keys on the single main thread, freezing *every* client command across the shard for hundreds of milliseconds!). If you must invalidate a whole tenant or category (`10,000` keys), avoid `SCAN + UNLINK` loops too—instead maintain a tiny **namespace generation counter** (`tenant:acme:gen = 14`) embedded into child keys (`prod:{acme}:g14:8821`): incrementing `INCR tenant:acme:gen` invalidates all 10,000 keys in **`O(1)` (`0.1 ms`)** while `allkeys-lfu` lazily reclaims old `g13` keys!
- **Latency**: Use **Redis Pipelining / `MGET`** whenever a list endpoint checks 30 items at once—30 serial `GET` calls pay `30 × 0.4 ms = 12 ms` of socket round trips, whereas one pipelined batch grouped by Cluster hash slot finishes in **`0.6 ms`**.
- **Observability**: Instrument and alert on four separate metrics per cache key family (`prod:*`, `sess:*`, `perm:*`): **Miss RPS** (absolute queries hitting SQL!), **Evictions/sec** (`evicted_keys` jumping means working set outgrew `maxmemory`), **Redis Main-Thread CPU %** (remember 1 Redis core = 100% saturation even on an 8-vCPU VM!), and **Memory Fragmentation Ratio** (`mem_fragmentation_ratio > 1.4` or `< 1.0` indicating swap!).
- **Cost**: Use `allkeys-lfu` (Least Frequently Used, Redis 4.0+ Morris logarithmic counter with decay `lfu-decay-time 1`) instead of `allkeys-lru` whenever batch crawlers or one-time scans sweep cold catalog pages—`LRU` lets a one-time crawler flush hot homepage items out of RAM, whereas `LFU` protects high-frequency keys from scan pollution!

### Production Cache Architecture Sign-Off Checklist

Before routing user traffic through a new Redis/Valkey cache tier, verify all four failure boundaries:

- **Pure Cache vs Durable State Separation**: Does this Redis cluster store *strictly* disposable cached copies (`allkeys-lfu`, `save ""`, `appendonly no`, `maxmemory <= 65%` VM RAM), completely isolated from rate-limiters, locks, or BullMQ/Sidekiq job queues?
- **Jitter + Singleflight + Soft-TTL**: Does every `EXPIRE` include `±10–20%` random jitter, and are hot keys protected by in-pod `Singleflight` plus single-leader background refresh so an expired key never triggers 500 identical SQL joins?
- **Version-Fenced Refills**: Can a lagging async Read Replica or paused reader thread ever overwrite a newer database version inside Redis after an invalidation?
- **Cold-Cache Survival Bulkhead**: If Redis returns `100%` connection errors or `0%` hits right now at peak RPS, does an application semaphore shed excess miss queries before PgBouncer and Primary PostgreSQL collapse?

## ⚠️ Edge Cases & Gotchas

- **Schema Deployment Deserialization Poisoning ("Cached v1 Crash")**: Pod `v2` deploys expecting a new non-null field `currency_code` inside cached JSON written 10 minutes ago by Pod `v1` (during rolling Kubernetes deploy, *both* `v1` and `v2` pods read and write the exact same Redis cluster simultaneously!). If `v2` fails to deserialize `v1` payloads—or `v1` crashes reading `v2` payloads—rolling deploys trigger cascading `500` errors! Embed a **cache schema prefix** (`prod:s2:8821`) whenever breaking serialization formats, or enforce backward/forward-compatible optional field defaults.
- **Single Hot Key Defeating a 30-Node Redis Cluster**: Sharding across 30 Redis primaries gives `~3,000,000 ops/s` aggregate capacity, **but 1 single Redis key maps to 1 single hash slot on 1 single single-threaded primary (`~120,000–180,000 ops/s` ceiling, or much lower with 15 KB payloads saturating 1 node's NIC!)**. If a celebrity post hits `400,000 reads/s`, that 1 Redis shard hits 100% CPU while 29 shards sit idle! Mitigate with **L1 in-pod 250-ms micro-caching** or **read-replica key salting (`key#0..#3`)**.
- **`Write-Through` Without DB Transaction Atomicity Lies About Consistency**: Updating Redis synchronously inside your app *alongside* updating PostgreSQL creates a dual-write race: if Thread 1 (`v1`) commits to PG first and Thread 2 (`v2`) commits to PG second, Thread 2 can hit Redis *first* (`SET v2`) and Thread 1's delayed network packet overwrites Redis *second* (`SET v1`)! Always guard direct cache writes with the database's authoritative `version` / WAL LSN via Lua compare-and-set.
- **BigKey Serialization & NIC Saturation Trap**: Stuffing an entire 4 MB nested category tree into one Redis key `category:tree` and reading it at `3,000 req/s` generates **`3,000 × 4 MB = 12 GB/s` (`96 Gbps`!)** of outbound network traffic from a single Redis VM—instantly saturating a 10 Gbps NIC at just `310 req/s`! Keep individual Redis values **`< 10–50 KB`** (split large collections or cache above the HTTP edge CDN).
- **Negative-Caching Transient Database Errors (`500` Cached as `404`!)**: Watch your `try / catch` block on cache misses! If PgBouncer throws a transient `query_wait_timeout` exception during a 2-second blip and your catch handler returns `null` to the cache wrapper, **negative caching writes `"__NULL__"` into Redis**, turning a 2-second DB hiccup into false `404 Product Not Found` errors for valid products! Only negative-cache confirmed `0-row` authoritative SQL responses, never exceptions.

## 🧠 Spot the Architecture Flaw

An e-commerce platform runs **80 Go API pods** connected to a **single-primary 16 GB Redis instance** (`maxmemory 15.5gb`, `maxmemory-policy noeviction`, `save 300 100` RDB snapshots enabled) in front of a Primary + 1 Async Read Replica PostgreSQL setup (`max 2,000 QPS` read capacity).

Their product catalog holds **18 million cached JSON items** (`600 bytes` raw JSON each, `TTL = 7200s` fixed—populated every 2 hours by a catalog sync job at `:00` of even hours). On a cache miss, pods query the **Async PostgreSQL Read Replica** (average replication lag `120 ms`) and execute `SET prod:{id} <json> EX 7200`. When a merchant edits a price, the write handler commits to **Primary PostgreSQL** and immediately runs `DEL prod:{id}`.

At **2:00:00 PM** during a high-traffic sale (`45,000 product reads/s`), **three separate production incidents detonate within the same 90 seconds**:
1. The Linux kernel **OOM-kills the Redis `redis-server` process** even though `maxmemory` was set below the 16 GB VM limit!
2. Even before the OOM kill, merchants complain that **price updates made during busy traffic revert back to the old price 40% of the time** for the next 2 hours!
3. At `2:00:01 PM`, PostgreSQL Read Replica CPU hits `100%` and crashes PgBouncer queues across the entire site.

Diagnose the exact root cause + math behind all three failures and give the complete Principal Architect fix.

<details>
<summary>Check your reasoning</summary>

1. **Incident 1 — Why Linux OOM-Killed a `15.5 GB` `maxmemory` Redis on a `16 GB` VM**:
   - First, `18,000,000 keys × (600B payload + ~110B key/dict/TTL/jemalloc overhead) × 1.2× fragmentation` ≈ **`15.3+ GB`**, pushing Redis right up against `maxmemory 15.5gb` (where `noeviction` immediately starts failing every `SET` with `OOM command not allowed`!).
   - Second, `save 300 100` triggered a **`BGSAVE` `fork()`** during peak refill churn! With only **`0.5 GB` free RAM** (`16 GB - 15.5 GB`) on the VM, mutating just `4%` of memory pages during the RDB snapshot duplicated **`~620 MB+` via Linux Copy-on-Write** (on top of OS/replication buffers), blowing past `16 GB` physical RAM and forcing the Linux OOM-Killer to `SIGKILL` `redis-server`!
   - **Fix**: Disable RDB/AOF (`save ""`, `appendonly no`) on pure cache nodes, switch to `maxmemory-policy allkeys-lfu`, compress JSON payloads, shard across **3 × (Primary + Replica) 8 GB nodes**, and cap `maxmemory` at **`<= 65%` of physical VM RAM** (`5.2 GB` per 8 GB node).
2. **Incident 2 — Why 40% of Price Edits Reverted for 2 Hours (`120 ms` Async Replica Lag vs `DEL`)**:
   - Writer commits new price `v2` on **Primary** at `T = 0` and runs `DEL prod:99` at `T = 1 ms`.
   - For the entire **`120 ms` replication lag window** (`T = 1 ms` to `T = 120 ms`), the hot product still receives reads—the very next read at `T = 3 ms` sees a cache miss, queries the **lagging Async Read Replica** (which still holds old price `v1`!), and writes **`v1` straight back into Redis for `7,200 seconds` (2 hours)**!
   - **Fix**: Store monotonic `version` (or Primary WAL LSN) inside the cached entry; on write commit, have the writer/CDC write a **versioned value or tombstone (`v2`) via atomic Lua** (`reject any refill where incoming_v < cached_v`), or route post-invalidation miss refills to Primary when version/LSN lags!
3. **Incident 3 — Why `2:00:01 PM` Melted PostgreSQL (Synchronized `TTL = 7200s` Batch Cliff + Missing Stampede Guard)**:
   - Because the batch sync job wrote millions of keys at `12:00:00 PM` with a uniform `EX 7200`, millions of keys expired simultaneously at `2:00:00 PM`, dropping hit rate instantly and sending **`20,000–45,000 misses/s`** (`10–22×` PostgreSQL's `2,000 QPS` ceiling!) with zero request coalescing.
   - **Fix**: Add **`±15%` random TTL jitter** (`7200 ± 1080s`), wrap miss fetches in **in-pod `Singleflight` + soft-TTL single-leader lease refresh (`stale-while-revalidate`)**, and place a **concurrency bulkhead circuit breaker (`max 1,500` global in-flight DB cache misses)** in front of PostgreSQL!

</details>
