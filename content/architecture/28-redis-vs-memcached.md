---
title: "Redis vs Memcached"
description: "Match cache features to failure semantics."
section: "Caching"
tags: ["caching", "app", "key router", "memory store", "expiration"]
---

# Redis vs Memcached

Imagine your media and gaming platform serves two very different hot reads at 80,000 requests per second: 4 KB rendered HTML article fragments that can be rebuilt from PostgreSQL whenever needed, and live per-user tournament leaderboards where scores change fifty times a second. A junior engineer puts both workloads into a single in-memory cache with least-recently-used (LRU) eviction turned on. Everything looks fast during quiet hours—until an evening news spike floods the cache with article fragments, silently evicts active tournament keys, and wipes out player rankings that had not yet been flushed to durable storage.

### Memory model decides the failure contract

A Principal Architect never asks "Which cache is faster?" in the abstract. Both Redis (and its open-source Linux Foundation fork Valkey) and Memcached answer simple key lookups in under half a millisecond over a local VPC network.

The real architectural split is **data model versus failure semantics**:

- **Memcached** is a multi-threaded, volatile slab allocator built strictly for disposable byte blobs. It has no persistence, no built-in replication, and no server-side data structures beyond strings and atomic integer increments.
- **Redis / Valkey** is an in-memory data-structure server with an atomic single-threaded command execution engine (assisted by multi-threaded network socket I/O), offering Sorted Sets, Hashes, Lists, Streams, HyperLogLogs, Bloom filters, Lua transactions, primary-replica failover, and configurable disk persistence (RDB snapshots and Append-Only Files).

Quick thought experiment before you inspect the production topology: if you store 10 million 100-byte JSON counters in Redis as individual keys with a 24-hour expiration, roughly how much physical RAM will those 1 GB of raw payloads consume once key names, dictionary pointers, expiration metadata, and memory allocator buckets are included?

<details>
<summary>Check your reasoning</summary>

Roughly **2.1 GB to 2.5 GB of resident memory** on a single node before replication or snapshot headroom. Every top-level Redis key carries a hash-table entry (`dictEntry`), a Redis object wrapper (`robj`), a string header (`sds`), a second pointer entry in the expiration dictionary, and `jemalloc` size-class rounding—adding **70 to 95 bytes of metadata overhead per key** on top of your key string and 100-byte payload. Small keys are dominated by metadata, not payload.

</details>

::request-flow{notes="Classify each value as disposable or durable.|Map a stable key to the appropriate cache owner.|Measure actual bytes including metadata and allocator overhead.|Ensure the original value can be reconstructed after eviction." actions="Lookup,Route,Evict,Route,Evict" fork="2" branch="Another server" reason="Different key owner" steps="App/Key router/Memory store/Expiration"}
::

::mask-matrix{title="Failure contracts when one shared cache hits stress" columns="Memcached (volatile blob tier), Redis (stateful data-structure tier)" rows="Node loses power,good;1/6th of keys remap via consistent hashing,bad;async replication drops the last acknowledged writes|Item grows past the limit,warn;the 1 MB default cap refuses the SET silently,bad;field 129 exits listpack and RAM jumps 300%|Engine memory near capacity,good;fixed slabs keep boundaries clear,warn;fork CoW adds 9.45 GB on a 32 GB VM at 84%"}
::

## Production Topology & Component Wiring

In production, you physically separate **disposable byte caches** from **stateful in-memory structures** so a surge in cheap cache misses can never evict or starve mutations on rich data structures:

### 1. Ingress & Connection Pooling Tier (Client → Envoy → Stateless App Fleet)
- Incoming HTTPS traffic terminates TLS 1.3 at Envoy and routes across **40 stateless application pods**.
- Each application pod maintains warm, persistent TCP connection pools to the cache tiers (typically 10–20 pooled sockets per cache host, guarded by `200 ms` connect timeouts and `500 ms` socket read/write timeouts).
- Never open a fresh TCP connection per cache lookup: doing so at 80,000 RPS exhausts the Linux `net.ipv4.ip_local_port_range` (`TIME_WAIT` socket starvation) within 2 seconds and adds `0.5 ms` of TCP three-way handshake latency to every key read.

### 2. Path A — Disposable Byte-Blob Tier (Consistent Hashing → Memcached Fleet)
- For rendered HTML fragments and serialized catalog cards (2 KB–20 KB byte blobs), the app pod's client library hashes each key using **ketama consistent hashing** (160 virtual nodes per physical server on the `0..2^32-1` hash ring) directly to one of **6 stateless Memcached nodes**.
- There is zero inter-node gossip, zero primary-replica traffic, and zero disk I/O.
- If Memcached Node 3 loses power, consistent hashing remaps **only 1/6th (~16.7%)** of keys uniformly across the surviving 5 nodes rather than invalidating 100% of keys as naive `hash(key) % N` modulo routing would.
- PostgreSQL read replicas absorb that brief miss bump via [cache-aside](/architecture/27-cache-aside-and-invalidation) while preventing simultaneous rebuild storms with [stampede protection](/architecture/30-cache-stampedes).

### 3. Path B — Stateful Data-Structure & Coordination Tier (Hash-Slot Router → Redis / Valkey Cluster)
- For live tournament leaderboards (`ZADD` / `ZREVRANGE` on Sorted Sets), sliding-window [rate limiters](/architecture/60-rate-limiting-and-fairness), and active session hashes (`HSET` / `HGETALL`), app pods use a cluster-aware client that maps keys across **16,384 CRC16 hash slots**.
- Those 16,384 slots are partitioned evenly across **3 Redis Primary shards**, each paired with **1 asynchronous Replica** in a separate Availability Zone (6 nodes total).
- When a pod accidentally queries the wrong shard during a live slot migration, the shard replies with a lightweight `-MOVED <slot> <new_ip:port>` redirect so the client updates its cached slot map in sub-millisecond time without a central proxy bottleneck.
- Server-side atomic commands mutate individual elements in place—updating a player's 8-byte score inside a 100,000-player Sorted Set in `O(log N)` microseconds without dragging megabytes over the network to deserialize, sort, and re-upload a blob as Memcached would require.

### 4. System of Record Boundary (PgBouncer → PostgreSQL Primary + Read Replicas)
- Because Redis primary-to-replica replication is **asynchronous**, a hard primary crash can drop the last few milliseconds of acknowledged in-memory writes before replica promotion completes.
- Any state that must never be lost (completed match payouts, wallet deductions, or billing idempotency tokens) commits synchronously to PostgreSQL first (or streams reliably through an [outbox](/architecture/40-outbox-and-consumer-inbox)), treating Redis Sorted Sets as a fast, rebuildable real-time projection rather than the sole durable ledger.

## Technology Choices & Critical Parameters

Choosing between Memcached and Redis—and tuning the chosen engine—comes down to five concrete operational levers:

| Dimension / Parameter | Memcached (1.6+) | Redis 8 / Valkey 9 (Pure Cache Profile) | Redis 8 / Valkey 9 (Stateful Structure Profile) | Operational Limit & Failure Consequence |
|---|---|---|---|---|
| **Threading & CPU Scaling** | Multi-threaded worker pool (`-t 8` or `-t 16` threads sharing slab locks) | Single command-execution loop + `io-threads 4` for socket reads/serialization | Single atomic execution thread per shard; scale horizontally by adding Cluster shards | One Redis shard peaks at **80k–120k simple ops/s** (lower for `O(log N)` or Lua ops); Memcached scales vertically across 16 cores to **500k+ gets/s** on a single VM. |
| **Memory Allocator** | Pre-sliced Slab Allocator (`-f 1.25` chunk growth factor, `-I 4m` max item size) | `jemalloc` general arena allocator (`activedefrag yes`, `active-defrag-ignore-bytes 100mb`) | `jemalloc` with **35–40% free physical RAM** reserved for Copy-on-Write `fork()` pages | Memcached eliminates external heap fragmentation via fixed slabs but risks **slab calcification** if object sizes shift; Redis fragments when value sizes churn wildly. |
| **Eviction Policy** | Per-slab LRU + background `lru_crawler` thread reclaiming expired items | `maxmemory-policy allkeys-lfu` (frequency-aware) or `allkeys-lru` | `maxmemory-policy noeviction` (return explicit `OOM` write error rather than silently losing state) | Setting `volatile-lru` when some keys lack a TTL causes non-expiring keys to fill 100% of RAM until all writes fail and all cacheable reads miss. |
| **Durability & Disk I/O** | None (100% volatile RAM; host reboot = cold empty node) | Disabled (`save ""` and `appendonly no`) to eliminate disk IOPS and `fork()` spikes | `appendonly yes` + `appendfsync everysec` + hourly RDB base snapshots | `appendfsync always` stalls the main thread on every disk flush (cutting throughput 10×); `everysec` bounds power-loss exposure to **≤ 1 second** of writes. |
| **Replication & Backlog** | None built-in (use client consistent hashing or Mcrouter warm pools) | Optional 1 async replica per shard strictly to keep warm RAM during rolling patching | 1–2 async AZ replicas + `repl-backlog-size 512mb` + `min-replicas-to-write 1` | Leaving `repl-backlog-size` at its **`1mb` default** forces a costly **full RDB `fork()` resync** after a 2-second network hiccup under heavy writes! |

### Inside Redis Data-Structure Overhead: Why `MEMORY USAGE` Surprises Teams

Beginners calculate Redis RAM by summing string lengths; Principal Architects budget **internal C struct encodings** explicitly:

- **Top-Level Key Overhead (`~70–95 bytes/key`)**:
  - `dictEntry` (`24 B`: key pointer, value pointer, `next` hash-chain pointer)
  - `robj` (`16 B`: type, encoding, 24-bit LFU/LRU clock, reference count)
  - `sds` key header (`9+ B` plus key characters)
  - Expiration dictionary `dictEntry` (`24 B` + 8-byte millisecond timestamp whenever `EXPIRE` is set!)
  - `jemalloc` arena bucket rounding (`8–16 B` average padding across allocations).
- **Compact `listpack` vs Pointer-Heavy Encodings**:
  - A Redis Hash or Sorted Set below `hash-max-listpack-entries 128` (and `hash-max-listpack-value 64`) packs all fields contiguously into **one single flat byte array (`listpack`)** with zero interior pointers—saving **3× to 5× RAM**!
  - Adding the **129th field** silently converts that entire Hash in place from `listpack` into a full `hashtable` (`dictEntry` per field), jumping its RAM consumption by **300% instantly** on a single `HSET`!

### Essential Production Checklist Before Going Live

1. **Linux Kernel Tuning on Redis Nodes**:
   - `vm.overcommit_memory = 1` (prevents `fork()` failing with `ENOMEM` when used RAM exceeds 50% even if zero pages are dirtied).
   - `net.core.somaxconn = 65535` paired with Redis `tcp-backlog 65535` (prevents SYN drops during app pod deployments).
   - `/sys/kernel/mm/transparent_hugepage/enabled = never` (eliminates 2 MB Copy-on-Write latency spikes during background snapshots).
2. **Client Timeout & Circuit-Breaker Discipline**:
   - A cache must accelerate your database, never stall longer than querying the database directly!
   - Enforce aggressive client socket timeouts (`connect = 100 ms`, `read/write = 150–250 ms`), bounded connection pools (never unbounded socket creation on timeout!), and fail-open / load-shed policies when a shard becomes unreachable.

## Capacity & Sizing Math

Never size an in-memory cluster by multiplying `item_count × raw_json_bytes` alone. Let us walk through the exact production RAM, node count, and bandwidth math for **30,000 peak requests/s** on rendered page fragments alongside **15,000 ops/s** on sessions and leaderboards:

### Workload A: 4,000,000 Rendered Page Fragments in Memcached
1. **Per-Item Footprint**: `2,048 B` compressed HTML payload + `56 B` Memcached item header + `36 B` key string = **`2,140 bytes`**.
2. **Raw Data Volume**: `4,000,000 items × 2,140 B =` **`8.56 GB`**.
3. **Slab Rounding Multiplier**: With `-f 1.25` slab class progression, items round up to the nearest chunk boundary (~15–20% internal waste): `8.56 GB × 1.20 =` **`10.27 GB`**.
4. **N+1 Node Survival Fleet**: Provision **4 × 4 GB Memcached instances (`16 GB` total RAM)**. If 1 node fails during peak traffic, the remaining 3 nodes still provide `12.0 GB > 10.27 GB`, preventing an eviction cascade.
5. **Network Check**: `30,000 hits/s × 2,048 B = 61.4 MB/s (491 Mbps)` total → **`123 Mbps` per node** (under 2% of a standard 10 Gbps cloud NIC).

### Workload B: 10,000,000 User Sessions + 50,000 Tournament Leaderboards in Redis Cluster
1. **Session Hashes**: `10,000,000 keys × (240 B fields + 85 B top-level dictEntry/robj/TTL/jemalloc overhead) =` **`3.25 GB`**.
2. **Sorted Sets (`50,000` boards × `200` players = `10,000,000` ranked entries)**: Each Sorted Set entry maintains *both* a hash-table node (member → score) and a skiplist node (ordered score pointers), costing ~`110 bytes/member`: `10,000,000 × 110 B =` **`1.10 GB`**.
3. **Combined Raw Working Set**: `3.25 GB + 1.10 GB =` **`4.35 GB`**.
4. **Allocator Fragmentation (`× 1.25`)**: `4.35 GB × 1.25 =` **`5.44 GB`** resident `used_memory_rss`.
5. **Copy-on-Write Fork & Buffer Headroom (`÷ 0.60` maxmemory rule)**: Because `BGSAVE` / AOF rewrites invoke Linux `fork()` while score mutations dirty memory pages—and we must also hold `512 MB` `repl-backlog-size` plus client output buffers—cap `maxmemory` at **60% of host RAM**: `5.44 GB / 0.60 =` **`9.07 GB` minimum primary host RAM**.
6. **High-Availability Cluster Topology**: Deploy **3 Shards × (1 Primary + 1 AZ Replica) on `4 GB` instances** (`12 GB` total primary capacity across 3 shards > `9.07 GB` required; `24 GB` total fleet RAM across 6 VMs), setting `maxmemory 2400mb` per node.

| Sizing Metric | Workload A (Memcached Fleet) | Workload B (Redis / Valkey Cluster) |
|---|---|---|
| **Raw Payload Bytes** | 8.19 GB | 3.30 GB |
| **With Metadata & Slab / Allocator Overhead** | 10.27 GB | 5.44 GB |
| **Required Primary Fleet Host RAM (with Fork / N+1 Margin)** | 16.0 GB (4 × 4 GB nodes) | 12.0 GB primaries + 12.0 GB replicas (6 × 4 GB nodes) |
| **Peak Network Egress per Node** | ~123 Mbps | ~25 Mbps client + ~8 Mbps replication |

## Failure Modes: What Happens When You Skip This

### 1. Linux Kernel OOM Kill During Redis `BGSAVE` or Replica Full Resync
- **Trigger**: You pack `27 GB` of data into a `32 GB` Redis VM (`84%` full) under a write-heavy leaderboard workload, and either a scheduled RDB snapshot runs or a reconnecting replica requests a full synchronization (`fork()`).
- **Exact Cascade**: When Linux forks `redis-server`, parent and child initially share physical 4 KB RAM pages via Copy-on-Write. While the child takes 45 seconds streaming 27 GB to disk or network, live player writes mutate 35% of active memory pages—forcing the kernel to allocate an extra `9.45 GB` of duplicated pages (`27 GB + 9.45 GB = 36.45 GB > 32 GB`). The Linux OOM killer immediately sends `SIGKILL` to the Redis primary, dropping active connections and triggering an emergency cold failover.
- **Architectural Fix**: Cap Redis `maxmemory` at **60–65% of physical VM RAM** whenever persistence or replication is enabled, set `vm.overcommit_memory = 1` in `/etc/sysctl.conf`, disable Transparent Huge Pages (`madvise` or `never`), and size `repl-backlog-size` to at least **2–5 minutes of peak write throughput** so transient network blips perform fast partial `PSYNC`s instead of full forks.

### 2. Memcached Slab Calcification Starving Evolved Payloads
- **Trigger**: For two months after startup, your API caches `1.1 KB` product JSON blobs, causing Memcached to allocate 92% of its 1 MB memory pages permanently to Slab Class 11 (`1.28 KB` slots). A new release adds localized pricing fields, growing cached blobs to `2.6 KB` (Slab Class 14).
- **Exact Cascade**: Because all 1 MB pages are already locked into Slab Class 11, Slab Class 14 only owns a few dozen megabytes. Newly written `2.6 KB` blobs evict each other within 3 seconds of being cached—crashing your hit ratio from 98% down to 18% and slamming PostgreSQL with a 40× read surge even though 14 GB of Slab Class 11 memory sits dead and unused!
- **Architectural Fix**: Run Memcached with modern automated slab rebalancing enabled (`-o modern` or explicit `slab_reassign,slab_automove=1`), monitor `evictions` broken down *per slab class* (not just aggregate memory), and compress payloads above 1 KB with LZ4 or Zstandard so minor schema additions rarely jump slab boundaries.

### 3. Single-Threaded Head-of-Line Freeze via `O(N)` Redis Commands
- **Trigger**: A developer runs `KEYS user:session:*` in a diagnostic script—or calls synchronous `DEL` on a mega-Set holding 4 million items—against a live Redis primary.
- **Exact Cascade**: Because Redis executes commands serially on one main event loop, scanning millions of entries freezes **100% of reads and writes on that shard for 1,200–3,000 milliseconds**. Upstream app pods breach their `500 ms` socket timeouts, exhaust connection pools on retries, and Redis Sentinel / Cluster gossip misinterprets the unresponsive primary as dead (`cluster-node-timeout`), initiating a disruptive failover while the node is merely busy scanning!
- **Architectural Fix**: Block `KEYS`, `FLUSHALL`, and `FLUSHDB` in production via Redis ACLs (`-@dangerous -keys`), iterate keyspaces exclusively in small non-blocking cursors (`SCAN 0 MATCH user:* COUNT 200`), and free big collections asynchronously on background bio-threads via `UNLINK` instead of `DEL` (alongside `lazyfree-lazy-eviction yes` and `lazyfree-lazy-expire yes`).

### 4. Split-Brain Lost Writes During Async Redis Failover
- **Trigger**: A team uses Redis as a non-evictable job queue (`LPUSH`) or billing lock manager, and an Availability Zone network partition isolates Primary A along with 6 local app pods while Cluster/Sentinel promotes Replica B in AZ-2.
- **Exact Cascade**: For 5 to 15 seconds before Primary A detects it lost majority contact, those 6 partitioned app pods continue pushing jobs and acquiring locks on Primary A—receiving `OK` acknowledgments. When the partition heals, Primary A steps down as a follower of B and **wipes its divergent write log**, silently destroying every job and lock acknowledged during the split!
- **Architectural Fix**: Configure `min-replicas-to-write 1` and `min-replicas-max-lag 5` to shrink the unprotected window, never trust Redis leases alone for financial invariants (attach monotonic fencing tokens verified by your database), and route durable work queues to PostgreSQL or [Kafka / RabbitMQ](/architecture/34-kafka-vs-rabbitmq).

### 5. Client Output Buffer Explosion from Unbounded Pub/Sub or `MONITOR`
- **Trigger**: An engineer attaches a `redis-cli MONITOR` debugging session during peak traffic, or a slow Pub/Sub subscriber stops reading from its socket while publishers push 20 MB/s into the channel.
- **Exact Cascade**: Redis buffers every unconsumed reply inside the primary's `client-output-buffer-limit` RAM—eating gigabytes in seconds until `used_memory` breaches `maxmemory`, triggering emergency key evictions across your actual cache or OOM-crashing the instance!
- **Architectural Fix**: Enforce strict `client-output-buffer-limit pubsub 32mb 8mb 60` (disconnecting any subscriber exceeding 32 MB immediately or 8 MB sustained for 60s), block `MONITOR` in production ACL profiles, and prefer bounded Redis Streams (`MAXLEN ~`) over unbounded Pub/Sub buffers.

## 💡 Tips & Tricks

- **Sizing**: Run `MEMORY USAGE <sample_key>` against realistic staging data before finalizing instance types; packing related user attributes into a single compact Redis Hash (`hash-max-listpack-entries 128`) cuts per-field dictionary overhead by **65–75%** compared to storing 6 separate top-level String keys.
- **Latency**: Group multi-key lookups using `MGET` or **pipelining** (writing 25 commands into one TCP packet and reading 25 replies in a single round trip); remember that in Redis Cluster, multi-key commands require keys to co-locate on the same hash slot via curly-brace **hash tags** (e.g., `user:{9042}:profile` and `user:{9042}:badges`).
- **Cost**: Switch pure cache clusters from `allkeys-lru` to **`allkeys-lfu`** (Least Frequently Used); LFU uses a logarithmic Morris counter with decay (`lfu-log-factor 10`, `lfu-decay-time 1`) so a one-off SEO crawler scanning 2 million cold archive pages won't flush your genuinely popular homepage and active catalog items out of RAM.
- **Operations**: Enable `lazyfree-lazy-eviction yes`, `lazyfree-lazy-expire yes`, and `lazyfree-lazy-server-del yes` in `redis.conf` / `valkey.conf` so implicit overwrite or TTL deletions of large Hashes/Sorted Sets free pointers on background threads without micro-stalling the main command loop.
- **Isolation**: Deploy **physically separate clusters** for evictable caches (`allkeys-lfu`, persistence off) versus non-evictable operational state (`noeviction`, AOF `everysec` for sessions/rate-limits). Sharing one cluster guarantees noisy cache growth eventually starves critical state.
- **Observability**: Alert on **`mem_fragmentation_ratio > 1.4`** (fragmented heap needing `activedefrag yes` or rolling replica failover), **`mem_fragmentation_ratio < 1.0`** (critical danger—Linux has swapped Redis RAM out to slow disk!), **`evicted_keys` rate spikes**, and **`rejected_connections > 0`**.

## ⚠️ Edge Cases & Gotchas

- **Transparent Huge Pages (THP) Latency Bombs**: When Linux THP is set to `always`, mutating a single 24-byte counter during a Redis `BGSAVE` fork triggers a **2 MB Copy-on-Write page duplication** instead of a 4 KB page copy—inflating fork memory spikes and p99 latency by up to 500×! Always set `/sys/kernel/mm/transparent_hugepage/enabled` to `never` (or `madvise`) on Redis hosts.
- **Hot-Slot CPU Skew in Redis Cluster**: Sharding across 24 Redis primaries will not save you if 45% of fleet reads hit a single global key `config:feature_flags`—all 45% route to the **1 single hash slot** owning that key, pinning 1 primary at 100% CPU while 23 shards idle. Cache ultra-hot read-mostly keys in a 500 ms local in-process pod memory layer or replicate across salted keys (`config:feature_flags:1..8`).
- **Hash-Tag Mega-Slot Imbalance**: Overusing curly-brace hash tags like `tenant:{enterprise_whale}:item:1..500000` forces **all 500,000 keys for that tenant onto 1 single Redis shard**, breaking uniform CRC16 distribution and OOM-killing that shard while sibling shards sit half empty! Only co-locate keys that strictly execute together inside one atomic `MULTI`/`EXEC` or Lua script.
- **Serverless `maxclients` Exhaustion**: Autoscaling 4,000 AWS Lambda or Cloud Run workers that each open 4 Redis connections instantly breaches the default `maxclients 10000` ceiling, failing new functions with `ERR max number of clients reached`. Front Redis with an Envoy connection multiplexer or enforce strict concurrency caps on serverless consumers.
- **Memcached `1 MB` Default Value Rejection**: By default (`-I 1m`), Memcached refuses to store any serialized object larger than **1,048,576 bytes**. If application code swallows the failed `set` return status, every subsequent request silently misses cache and hits the database forever! Compress large items, split keys, or offload multi-megabyte assets to S3 + [CDN](/architecture/29-browser-caches-and-cdns).
- **Lua Script Non-Determinism & Infinite Loops**: A Redis Lua script blocks the entire shard until it returns (`lua-time-limit 5000`). While `SCRIPT KILL` can abort a stuck read-only Lua loop, **once a Lua script executes even 1 write command, `SCRIPT KILL` is refused** to preserve atomicity—leaving `SHUTDOWN NOSAVE` (hard crash!) as the only escape if a loop hangs! Keep Lua scripts under 20 lines with strictly bounded loops.
- **Synchronized Nightly TTL Cliffs**: Warming 1 million catalog entries in a batch script with a fixed `EXPIRE 3600` schedules a massive active-expiration CPU spike and an origin [cache stampede](/architecture/30-cache-stampedes) exactly 60 minutes later; always multiply batch TTLs by a random `0.90–1.10` jitter factor.

### Key Takeaways for Production Reviews
1. Choose **Memcached** when you need a simple, multi-core, zero-persistence slab cache for uniform `1 KB–100 KB` byte blobs where any node failure is trivially absorbed by consistent hashing.
2. Choose **Redis / Valkey** when you need in-place server-side mutations (`Sorted Sets`, `Hashes`, `Streams`, atomic Lua rate limits), active replication, or AOF durability—and always budget **+75–95 B per key** plus **40% Copy-on-Write fork RAM headroom**.
3. Never mix `noeviction` durable state and `allkeys-lfu` disposable cache entries inside the same physical cluster.

## 🧠 Spot the Architecture Flaw

A payments team runs a **single 32 GB Redis primary + 1 async replica** (`maxmemory 28gb`, `maxmemory-policy volatile-lru`, `appendonly yes`, `repl-backlog-size 1mb`) serving two workloads together:
1. **Merchant catalog cache**: `18 GB` of JSON entries written with a 2-hour TTL (`SETEX`).
2. **Webhook idempotency ledger**: `9.5 GB` of processed payment IDs written **without a TTL** (`SET payment:idemp:<id> 1`) so duplicate retries are never double-charged.

At `14:00 UTC`, an hourly RDB snapshot triggers while catalog updates run at `12,000 writes/s` (dirtying ~35% of memory pages before the snapshot finishes). Meanwhile, steady growth is pushing the non-expiring idempotency keys toward `28 GB`. Identify **two catastrophic failures** baked into this setup and explain your exact redesign.

<details>
<summary>Check your reasoning</summary>

1. **Immediate Kernel OOM Crash During `fork()` + Endless Resync Loop**: Setting `maxmemory 28gb` on a `32 GB` VM leaves only `4 GB` free (`87.5%` utilization). When `BGSAVE` forks, dirtying 35% of `27.5 GB` allocates **~9.6 GB** of Copy-on-Write pages (`27.5 GB + 9.6 GB = 37.1 GB > 32 GB`), causing the Linux OOM killer to terminate `redis-server`. Worse, leaving `repl-backlog-size` at `1mb` (under 100 ms of `12,000 writes/s`) guarantees that every reconnect triggers a **full RDB resync fork**, repeating the OOM crash loop!
2. **Total Cache Eviction Followed by Complete Write Outage & Duplicate-Charge Risk**: Because `volatile-lru` only evicts keys *with* a TTL, as the non-expiring idempotency keys grow toward `28 GB`, Redis first evicts **100% of the merchant catalog cache** (crushing PostgreSQL with misses) and then rejects every new write with `OOM command not allowed`. And because async Redis replication loses recent writes on primary failover, acknowledged idempotency locks can vanish—causing **double charges**!

**The Fix**: Move the payment idempotency ledger into **PostgreSQL** (`UNIQUE` constraint on time-partitioned monthly tables so old partitions drop cleanly with ACID durability). Dedicate Redis strictly to the catalog cache with `maxmemory` capped at **60% of physical RAM** (`19 GB` on a `32 GB` host), switch to `allkeys-lfu`, disable primary RDB disk snapshots if running pure cache, and raise `repl-backlog-size` to **`512mb`**.

</details>
