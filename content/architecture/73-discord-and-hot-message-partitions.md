---
title: "Discord and hot message partitions"
description: "Control read bursts during a storage migration."
section: "Case studies"
tags: ["case studies", "channel", "time bucket", "data service", "message store"]
---

# Discord and hot message partitions

Imagine a massive gaming server on Discord with 900,000 online members waiting for a seasonal expansion launch. At `16:00:00 UTC`, a community manager posts `@everyone Server maintenance is over — Patch 4.0 notes inside!` in `#announcements`. Within 150 milliseconds, mobile push notifications and WebSocket gateway events wake up hundreds of thousands of devices simultaneously, and **60,000 clients immediately fire `GET /channels/{id}/messages?limit=50`** for the exact same channel and the exact same latest message page.

If those 60,000 requests pass straight through stateless HTTP API pods into Apache Cassandra or PostgreSQL, all 60,000 queries land squarely on the **exact same 3 storage nodes** (and in shard-per-core engines, the **exact same single CPU core**) owning that one partition! Even while the other 147 database nodes in your cluster sit idle at 6% CPU, those 3 unlucky nodes drown under 60,000 identical SSTable reads per second. In JVM-backed wide-column stores like Cassandra, young-generation heap allocations explode, a `600 ms` Stop-the-World Garbage Collection pause freezes a replica, coordinator latency spills over onto *every other innocent chat channel* hosted on those 3 nodes, and chat grinds to a halt across the platform.

[Discord's engineering deep dive into storing trillions of messages](https://discord.com/blog/how-discord-stores-trillions-of-messages) demonstrates how Principal Architects tame both **unbounded historical partition growth** and **extreme `@everyone` hot-partition stampedes**: combine **Snowflake-derived `(channel_id, 10_day_bucket)` composite partitioning** with an intermediate **consistent-hashed Rust Data Service executing singleflight request coalescing**, backed by a shard-per-core C++ **ScyllaDB** cluster migrated live with zero downtime from 177 Cassandra nodes.

> **Quick Thought Experiment**: Suppose you partition your `messages` table by `(channel_id, 10_day_bucket)` instead of just `channel_id`. Does adding `10_day_bucket` to the partition key spread that `60,000 RPS` `@everyone` announcement burst across multiple database nodes?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No — `0%` spread on live bursts!** Time bucketing bounds the **maximum byte size of historical partitions on disk** (so a 7-year-old busy channel doesn't swell into an uncompactable `25 GB` single partition), *not* concurrent live demand. At `16:00:00 UTC`, 100% of new messages and 99.9% of readers opening `#announcements` target the **single newest bucket `(channel_id, current_bucket)`** — which still hashes to one single 3-replica group! You *must* pair time bucketing with upstream **request coalescing** to survive simultaneous read bursts.
>
> </details>

::request-flow{notes="Scope message retrieval to a conversation.|Locate the latest window and remember the previous boundary.|Share identical in-flight reads during an announcement burst.|Seek by message ID and check for missing boundary records." actions="Locate,Fetch,Read,Fetch,Read" fork="2" branch="Older bucket" reason="Continue pagination" steps="Channel/Time bucket/Data service/Message store"}
::

::mask-matrix{title="How each layer shields the hot channel" columns="Time buckets, Hash ring, Coalescing, ScyllaDB shards" rows="60000 RPS same-channel burst,warn;caps disk size not live demand,warn;1 pod owns the channel,good;1 read serves 5000 waiters,warn;one hot vCPU per channel|Unbounded channel growth over years,good;seals 10-day buckets near 20 MB,idle,idle,good;compaction never starves reads|JVM GC pauses during stampedes,idle,idle,warn;fewer reads mean fewer GC storms,good;no GC pauses in Seastar"}
::

## Production Topology & Component Wiring

A trillion-message real-time chat storage architecture coordinates four specialized layers from client edge down to bare-metal NVMe:

### 1. Client Edge, Stateful Gateways & Time-Sortable Snowflake IDs
**Client App → Cloudflare / Envoy Edge → Stateful Elixir WebSocket Gateways + Stateless HTTP API Fleet**
- Connected clients receive live real-time message pushes over persistent WebSockets from stateful Elixir Gateway nodes, while opening a channel, reconnecting from background mobile suspension, or scrolling upward through chat history sends `GET /channels/{id}/messages` through Envoy to stateless HTTP API pods.
- Every message is assigned a **64-bit Snowflake ID**: `[42-bit ms since Discord Epoch | 5-bit datacenter | 5-bit worker | 12-bit sequence]`.
- Because timestamps sit in the most-significant 42 bits, Snowflake IDs sort chronologically as plain 64-bit integers (`BIGINT`) *and* let any service compute the exact 10-day storage bucket via pure bit-shift integer math (`timestamp_ms = (snowflake_id >> 22) + DISCORD_EPOCH`) with zero secondary index lookups!

### 2. Bounded Composite Time-Bucketed Partitioning
**Logical Query → `((channel_id, bucket), message_id DESC)` Schema**
- Partitioning solely on `channel_id` lets active community or bot-logging channels accumulate tens of millions of messages (`> 15 GB` in a single wide row), crashing LSM compaction and making node replacement streams fail.
- Instead, every message deterministic maps to a **10-day time bucket**:
  $$\text{bucket} = \left\lfloor \frac{\text{timestamp\_ms}}{10 \times 86,400 \times 1,000} \right\rfloor$$
- Defining the wide-column primary key as **`PRIMARY KEY ((channel_id, bucket), message_id) WITH CLUSTERING ORDER BY (message_id DESC)`** guarantees:
  1. Every partition seals permanently after 10 days (typically `< 20 MB`, hard-bounded even in busy channels), allowing old SSTables to compact once and remain immutable forever.
  2. Fetching the latest 50 messages (`WHERE channel_id = ? AND bucket = ? AND message_id < ? LIMIT 50`) executes a fast sequential reverse slice from the very head of the partition!

### 3. Consistent-Hashed Rust Data Service (Singleflight Coalescing)
**Stateless HTTP API Pods → Consistent-Hash Ring (`channel_id`) → Rust `tokio` Coalescing Service**
- Crucially, the 300+ stateless HTTP API pods **never** talk to ScyllaDB directly, and **never** route round-robin to the Data Service!
- Instead, API pods maintain a **consistent-hash ring keyed on `channel_id`** (via gRPC custom balancer / Envoy ring-hash), ensuring *every* read and write for `#announcements` across all 300 API pods lands on **one specific Rust Data Service pod**.
- Inside that Rust pod sits an asynchronous **in-flight request coalescer (`singleflight` / broadcast map)** keyed by `(channel_id, bucket, query_cursor, limit)`:
  - At `t = 0.0 ms`, Viewer #1's request arrives and misses the in-flight map; the Rust pod spawns **1 detached `tokio` task** to query ScyllaDB (`~4 ms` NVMe read).
  - Between `t = 0.1 ms` and `t = 3.9 ms`, Viewers #2 through #5,000 arrive asking for the exact same latest 50-message page. Instead of firing 4,999 duplicate CQL queries, **all 4,999 tasks subscribe to Viewer #1's pending broadcast channel in Rust RAM**!
  - At `t = 4.0 ms`, ScyllaDB returns the 50 rows once; Rust serializes the buffer into a shared reference-counted `Arc<Bytes>` slice and fans it out zero-copy to all 5,000 waiting gRPC streams simultaneously!

### 4. Shard-Per-Core C++ Storage Engine & Zero-Downtime Migration Bus
**Rust Data Service → ScyllaDB NVMe Cluster (`RF = 3`, `LOCAL_QUORUM`)**
- Beneath the Rust Data Service sits a **72-node ScyllaDB cluster** (replacing 177 JVM Cassandra nodes).
- Built on the C++ Seastar **shared-nothing, shard-per-core** framework, ScyllaDB pins each vCPU core to its own dedicated slice of RAM, TCP sockets, and NVMe DMA queues — eliminating OS page-cache lock contention and **100% of JVM Garbage Collection pauses** while enforcing userspace I/O scheduling shares (guaranteeing background LSM compaction never starves foreground `LOCAL_QUORUM` message reads).

## Technology Choices & Critical Parameters

| Tier / Mechanism | Production Technology | Critical Operational Parameters | Failure / Misconfiguration Behavior |
| :--- | :--- | :--- | :--- |
| **Time-Bucket Granularity** | **Composite `(channel_id, 10_day_bucket)`** + Snowflake `BIGINT` Clustering | `bucket_size = 10 days` (`864,000,000 ms`); channel metadata tracks **`last_message_id`**; partition target `< 50–100 MB` | `bucket_size = 1 hour` forces sparse private DMs (1 message/month) to sequentially query hundreds of empty 1-hour partitions just to fill a 50-message scroll! Unbucketed `channel_id` grows multi-GB partitions that OOM during repair/compaction. |
| **Coalescing & Routing Tier** | **Custom Rust Service** (`tokio` + `tonic` gRPC + Consistent Hash Ring) | Consistent hash on `channel_id` (`128–256 vnodes`); detached leader fetch task; max waiters per key `15,000`; optional `50–100ms` write-invalidated hot micro-cache | Placing a **Round-Robin** load balancer in front of 60 Data Service pods fractures coalescing `60×`, blasting 60 parallel hot queries per 4ms window straight into 1 ScyllaDB CPU core! |
| **Wide-Column Storage** | **ScyllaDB** (C++ Seastar, direct `O_DIRECT` AIO NVMe) vs **Cassandra** (JVM) | `RF = 3` across 3 AZs; `CL = LOCAL_QUORUM` (`R = 2, W = 2`); `Incremental / Time-Window Compaction`; foreground vs compaction I/O scheduler shares (`1000 : 200`) | In JVM Cassandra, reading partitions with recent message deletions (tombstones) + heavy SSTable allocations triggers `300–900 ms` G1GC pauses; two overlapping GC/compaction pauses break `LOCAL_QUORUM` tail latency. |
| **Live Trillion-Row Migrator** | **Rust Token-Range Migrator** + Dual-Write / Shadow Dual-Read in Data Service | Preserve source CQL cell timestamp via **`USING TIMESTAMP <orig_micros>`**; checkpointed token ranges; shadow read diff verification (`0.1% → 100%`) | Migrating historical rows without explicit `USING TIMESTAMP` stamps old messages with `now()`, **overwriting live message edits and resurrecting GDPR-deleted messages** written during the migration window! |

## Capacity & Sizing Math

Let us calculate the **exact disk footprint, node count, NIC egress, migration throughput, and single-core coalescing survival math** for a platform storing **4 trillion historical messages**, ingesting **150,000 new messages/sec**, and absorbing an `@everyone` hot-channel burst of **60,000 reads/sec on one channel**.

### Step-by-Step Storage, Single-Core & Migration Math

1. **Why `RF = 3` LSM Storage Requires a `1.35×` Free-Space Compaction Multiplier**:
   - Wide-column LSM engines (`ScyllaDB` / `Cassandra`) never overwrite SSTables in place — background compaction reads multiple immutable SSTables and streams out newly merged SSTables *before* unlinking the old files.
   - If you size disks past `80–85%` capacity, large partition compactions run out of temporary scratch blocks and throw `No space left on device`, wedging node writes even with gigabytes nominally "free"! Keeping fill `<= 74%` (`1.35×` multiplier) guarantees smooth `Incremental / Time-Window Compaction` headroom.
2. **Sizing the Live 4-Trillion-Message Migration Window**:
   - How fast can you copy `616 TB` of compressed logical records (`4 trillion rows`) without impacting live chat?
   - Streaming at a throttled **`800 MB/sec` aggregate cluster migration rate** (`~3,000,000 migrated rows/sec` across parallel Rust token-range workers, `< 12 MB/s` per target ScyllaDB node):
     $$616,000,000\text{ MB} \div 800\text{ MB/sec} = 770,000\text{ seconds} \approx \mathbf{8.9\text{ days}}$$
   - Completing a 4-trillion-row cutover in **9 days** with checkpointed token-range progress and live dual-writes turns a terrifying "big-bang weekend downtime" into a calm, reversible background operation!

| Resource / Bottleneck | Step-by-Step Sizing Calculation | Production Provisioned Result |
| :--- | :--- | :--- |
| **Logical Dataset Size** | $4 \times 10^{12}\text{ messages} \times 280\text{ bytes}$ (`snowflake_id`, `author_id`, ~140B text, embed metadata, flags) | **`1,120 TB` (`1.12 PB`)** raw logical chat data |
| **Compressed & Replicated NVMe** | $1,120\text{ TB} \times 0.55$ (LZ4/Zstd SSTable compression) $= 616\text{ TB} \times 3$ (`RF = 3`) $\times 1.35$ (LSM compaction scratch headroom — never exceed `~74%` NVMe fill!) | **`~2,495 TB` (`2.5 PB`)** total cluster NVMe |
| **ScyllaDB Cluster Node Count** | High-density bare-metal/cloud storage instances (`64 vCPUs`, `512 GB RAM`, `30–35 TB local RAID-0 NVMe` per node): $2,500\text{ TB} \div 34.7\text{ TB/node}$ | **`72–84 ScyllaDB nodes`** (`24–28 per AZ`) — down from `177+` JVM Cassandra nodes! |
| **Steady Cluster Ingestion Write Load** | $150,000\text{ messages/sec} \times 3\text{ replicas} = 450,000\text{ replica writes/sec} \div 72\text{ nodes}$ | **`6,250 writes/sec` per 64-core node** (`< 100 writes/sec` per vCPU shard — effortless!) |
| **Uncoalesced Hot-Core Collapse (Why Raw ScyllaDB Still Needs Rust)** | In shard-per-core ScyllaDB, `(channel_X, bucket_N)` maps to **1 single vCPU core** on each of its 3 replica nodes. At `60,000 RPS` & `LOCAL_QUORUM (2)`: each of the 3 owning cores gets **$40,000\text{ 50-row CQL reads/sec}$**! | **1 single CPU core saturates around `~18,000` 50-row reads/sec $\rightarrow$ `2.2×` single-core overload & multi-second queue stall!** |
| **With Rust Singleflight Coalescing** | All `60,000 RPS` hit **1 Rust pod**. ScyllaDB answers 1 read in `4 ms` $\rightarrow$ max serial fetches $= 1,000\text{ ms} \div 4\text{ ms} = \mathbf{250\text{ DB reads/sec}}$ (or `10 DB reads/sec` with a `100 ms` write-invalidated hot micro-cache!) | **`240×` to `6,000×` hot-core DB load reduction!** (`60,000 × 14 KB = 840 MB/s / 6.7 Gbps` zero-copy egress from 1 Rust pod on a `25 Gbps` NIC) |

## Failure Modes: What Happens When You Skip This

### 1. The Empty-Bucket Backward-Scan Death Spiral (Dormant DMs & Old Threads)
- **Trigger**: A user clicks on an old direct-message conversation where the last message was sent **3.5 years ago** (`128` ten-day buckets in the past), or scrolls upward across a 2-year silent hiatus in a seasonal esports channel.
- **Exact Cascade**: If the Data Service starts at `current_bucket` (today) and naively loops `for b = current_bucket down to 0` querying ScyllaDB until it collects 50 rows, **opening one dormant DM fires 128 sequential `LOCAL_QUORUM` database round-trips**! At `3 ms` per round-trip, a single user click stalls for **`384 ms`** and burns **256 NVMe/replica queries** scanning empty space. When thousands of users search or scroll old DMs simultaneously, empty-bucket probes consume more database IOPS than live chat!
- **Architectural Fix**: Persist **`last_message_id`** directly on the lightweight `channels` metadata record (cached in memory): initial channel open extracts `start_bucket = bucket_of(channel.last_message_id)` and jumps **straight to the exact non-empty bucket in 1 hop (`O(1)`)**! For mid-history multi-year gaps, either stop backward scans at `bucket_of(channel_id)` (a channel cannot have messages older than its own Snowflake creation timestamp!) and maintain a compact per-channel **non-empty bucket bitmap / sparse index** for channels spanning many buckets.

### 2. Moderation Bulk-Delete Tombstone Bomb
- **Trigger**: A spam raid floods `#general` with `25,000` phishing messages over 10 minutes. An automated moderation bot deletes all `25,000` messages individually (`DELETE FROM messages WHERE channel_id = ? AND bucket = ? AND message_id = ?` × 25,000), writing **25,000 individual row tombstones** right at the newest head of `(channel_id, current_bucket)`. Immediately afterward, 15,000 human members click `#general` to chat.
- **Exact Cascade**: Because clustering order is `message_id DESC`, fetching the latest `50` live messages forces ScyllaDB/Cassandra to scan sequentially through all **25,000 dead tombstones in memory and SSTables** before finding live row #1! Read latency spikes from `3 ms` to `180 ms` (widening the singleflight window, pinning shard CPU at `100%`), and if individual tombstones cross `100,000`, Cassandra's `tombstone_failure_threshold` aborts queries completely — **permanently locking everyone out of `#general`!**
- **Architectural Fix**: For contiguous bulk purges, issue **CQL Range Deletes** (`DELETE FROM messages WHERE channel_id = ? AND bucket = ? AND message_id >= :min_id AND message_id <= :max_id`), which writes **1 single tiny `Range Tombstone` marker** (`O(1)` scan skip) instead of 25,000 individual tombstones; pair singleflight with a `100 ms` write-invalidated hot-head page cache in the Rust Data Service for verified mega-channels (`> 50,000` online members).

### 3. Singleflight Leader Cancellation Poisoning 5,000 Waiters
- **Trigger**: Inside the Rust Data Service, Request #1 arrives for `#announcements`, becomes the singleflight leader driving the `async` ScyllaDB query future, and 4,999 subsequent requests await Request #1's shared result. At `t = 2.5 ms` (while ScyllaDB is mid-read under heavy load), Viewer #1's mobile subway connection drops, causing `tonic`/Hyper to **drop Request #1's HTTP handler future**!
- **Exact Cascade**: A classic Rust async footgun: if the ScyllaDB socket query executes *inline inside Request #1's handler future* rather than inside an independent detached task, dropping Request #1 **cancels the in-flight ScyllaDB query**, waking all 4,999 waiters with an abrupt cancellation error (or forcing all 4,999 to stampede into a retry loop simultaneously)!
- **Architectural Fix**: Always spawn the singleflight upstream database fetch onto an **independent `tokio::spawn` background task** owned by the coalescer map entry (with its own fixed `500 ms` upstream timeout), completely decoupled from the HTTP connection lifecycle of whichever caller happened to arrive first!

### 4. Consistent-Hash Cascading Domino Crash on Extreme Celebrity Events
- **Trigger**: A global pop-culture event drives **350,000 concurrent reads/sec** onto a single channel (`350,000 × 15 KB response ≈ 42 Gbps` serialized egress), exceeding the `25 Gbps` NIC or memory buffer ceiling of the **1 single Rust Data Service pod** owning that `channel_id` on the consistent-hash ring, causing that pod's OOM-killer or Kubernetes liveness probe to fail!
- **Exact Cascade**: As soon as Pod #14 dies and drops off the consistent-hash ring, 100% of that `42 Gbps` firehose instantaneously shifts clockwise onto neighbor **Pod #15** — crashing Pod #15 in 2 seconds, then shifting onto **Pod #16**, domino-killing the entire 60-pod Rust Data Service fleet one pod at a time!
- **Architectural Fix**: Use **Bounded-Load Consistent Hashing** (or **2-choice / `K`-virtual-cohort hashing** for channels flagged as `mega_guild` / exceeding `50,000 RPS`): hashing a mega-channel across a deterministic **4-pod cohort** divides the `42 Gbps` fan-out egress cleanly across 4 NICs (`10.5 Gbps` each) while still capping ScyllaDB load to at most **4 concurrent coalesced reads (`15,000×` reduction)** instead of `350,000`!

## 💡 Tips & Tricks

- **Monitoring**: In shard-per-core systems like ScyllaDB (and single-threaded Redis shards), **never alert solely on node-wide average CPU**! On a 64-core ScyllaDB server, `1` core pinned at **`100%` queue saturation** plus `63` cores at `8%` reports a placid **`9.4%` node CPU** on naive dashboards while 1/64th of your platform's hot partitions are timing out! Always alert on **`max(cpu_utilization_per_core_shard)`** and per-shard CQL reactor queue depth.
- **Zero-Copy Fan-Out**: When 5,000 singleflight waiters share one 50-message response in Rust or Go, serialize the Protobuf/JSON payload **once into an immutable reference-counted byte buffer (`bytes::Bytes` / `Arc<[u8]>`)** before broadcasting to waiters. Cloning 50 heap-allocated structs and running `serde_json::to_vec` 5,000 separate times burns `100%` of all 16 Rust vCPUs on redundant UTF-8 formatting!
- **Pagination Stitch**: When a 50-message fetch near the start of Bucket `1982` returns only `14` messages (because the 10-day boundary rolled over two hours ago), have the Rust Data Service transparently fetch the remaining `36` messages from Bucket `1981` in the same call (checking `channel.created_bucket` first). Clients always receive a clean 50-item page without needing knowledge of server-side 10-day bucket math.
- **Migration Safety**: During live multi-petabyte database migrations, follow the **4-step Zero-Downtime Cutover Ladder**: (1) Dual-write live traffic (`old_db` primary, `new_db` async/best-effort) $\rightarrow$ (2) Backfill historical token ranges using **`WRITETIME` preservation (`USING TIMESTAMP`)** $\rightarrow$ (3) Enable **Shadow Dual-Reads** in the Data Service comparing `old_db` vs `new_db` byte-for-byte mismatches down to `0.0000%` $\rightarrow$ (4) Flip authoritative reads to `new_db` while keeping `old_db` dual-writes hot for 48 hours as an instant 1-flag rollback safety net!

## ⚠️ Edge Cases & Gotchas

- **Message Edits & Pinning Updates Across Old Time Buckets**: Because `bucket` is part of the partition key `((channel_id, bucket), message_id)` and `bucket` is computed deterministically by bit-shifting `message_id >> 22`, editing or deleting a 6-month-old message requires **zero index lookup** — `message_id` itself tells you the exact 10-day partition where that row lives! *Never* pass a mutable `updated_at` timestamp into bucket derivation or edited messages will duplicate across two buckets!
- **Clock Skew on Snowflake ID Generators**: If an API worker VM's NTP daemon steps the system clock *backward* by `150 ms` while minting Snowflake IDs, two fatal bugs strike: newly minted messages sort *above* older messages in chat, and worker sequence numbers can collide (`duplicate 64-bit primary key overwrite!`). Snowflake generators must bind to a **monotonic clock offset**, stall/borrow sequence bits on minor `< 5 ms` backward steps, and refuse to mint IDs (fencing the pod) if wall clock steps backward past a safe threshold.
- **Rolling Deploy Ring Churn**: Restarting 60 Rust Data Service pods too aggressively during a CI/CD rollout reshuffles consistent-hash ring ownership every 3 seconds, causing temporary split-brain coalescing (`2×` DB queries during handoff) and breaking warm gRPC HTTP/2 streams from 300 API pods. Use graceful gRPC `GOAWAY` connection draining and slow rolling surge waves (`maxUnavailable = 5%`).
- **Large Rich-Embed Fan-Out Memory Spikes**: If a channel's latest 50 messages contain maximum-sized rich link embeds, code blocks, and poll metadata (`50 × 8 KB = 400 KB` page), holding 10,000 slow cellular HTTP readers open waiting to drain `400 KB` TCP send buffers can pin `4 GB` of kernel socket buffer RAM if slow-client read timeouts aren't isolated behind Envoy/API edge buffers! Keep the Rust Data Service speaking fast internal datacenter gRPC (`< 2 ms` LAN drain to API pods), letting outer edge proxies buffer slow cellular client downloads.
- **Write Invalidation Race on Optional Micro-Caches**: If you enable a short `100 ms` hot-page RAM cache inside the Rust Data Service in addition to singleflight coalescing, route **all new message writes and deletes for `channel_id` through that exact same consistent-hashed Rust pod** so it can evict or append to its local page cache atomically on write — guaranteeing users never miss a message they just posted (`read-your-own-writes` consistency)!
- **Compaction Strategy Selection (`TWCS` vs `ICS`)**: Pure `TimeWindowCompactionStrategy (TWCS)` excels on immutable append-only telemetry, but because chat users edit and delete old messages across older 10-day buckets, pairing **10-day partition keys** with **`Incremental Compaction Strategy (ICS)`** (in ScyllaDB) reclaims tombstones cleanly inside older partitions without re-compacting the entire cluster.

### Snowflake Bit-Layout & Bucket Derivation Reference

| Bits (64-Bit Signed/Unsigned Int) | Field Purpose | Example Production Usage |
| :--- | :--- | :--- |
| **Bits `63..22` (`42 bits`)** | Milliseconds since custom platform epoch (`~139 years` range) | `(id >> 22) + EPOCH_MS` gives exact timestamp; divide by `864,000,000` for **10-day `bucket`**! |
| **Bits `21..17` (`5 bits`)** | Datacenter / Region ID (`0..31`) | Prevents cross-region coordination during active-active message ingestion |
| **Bits `16..12` (`5 bits`)** | Worker / Pod Slot ID (`0..31` per DC, or `10-bit` combined node ID) | Lock-free local ID generation at line rate |
| **Bits `11..0` (`12 bits`)** | Per-millisecond monotonic counter (`0..4,095` IDs/ms/worker) | Allows **`4,096,000` unique time-ordered IDs/sec per single worker**! |

## 🧠 Spot the Architecture Flaw

A real-time chat company implements Discord's `PRIMARY KEY ((channel_id, 10_day_bucket), message_id)` schema on a **48-node ScyllaDB cluster** (`32 vCPUs` per node, `RF = 3`, `LOCAL_QUORUM`). Between their **250 Node.js HTTP API pods** and ScyllaDB, they deploy a **50-pod Go Data Service** using `singleflight.Group` keyed by `channel_id:bucket:cursor` — placed behind a standard **Kubernetes `ClusterIP` Service (`kube-proxy` iptables random/round-robin load balancing)** over persistent HTTP/2 connections!

Later, during a live Cassandra $\rightarrow$ ScyllaDB backfill of 500 billion historical messages, their background Go migrator reads batches from Cassandra (`SELECT channel_id, bucket, message_id, content FROM messages`) and inserts them into ScyllaDB (`INSERT INTO messages (channel_id, bucket, message_id, content) VALUES (?, ?, ?, ?)`).

**Identify three severe production bugs in this architecture — two that break hot-partition protection under a `100,000 RPS` announcement burst, and one that corrupts user data during the migration.**

<details>
<summary>Check your reasoning</summary>

1. **`ClusterIP` Random Load Balancing + HTTP/2 Connection Pinning Shatters Singleflight (`50×` Leak!)**:
   - First, routing `channel_id` randomly across all **50 Go Data Service pods** instead of via **consistent hashing on `channel_id`** means all 50 Go pods miss their local `singleflight.Group` simultaneously and fire **50 concurrent queries per `4 ms` window** (`12,500+ hot CQL reads/sec`) into the **1 single ScyllaDB vCPU shard** owning that partition!
   - Bonus Kubernetes gotcha: `kube-proxy` L4 `ClusterIP` only load-balances at **TCP connection establishment**, not per HTTP/2 stream — causing wild uneven connection skew across Go pods during scaling events!
2. **Shard-Per-Core Hot VCPU Saturation**:
   - `12,500+` uncoalesced 50-row quorum reads/sec plus concurrent live writes hammer a **single vCPU core** on each of the 3 owning ScyllaDB nodes toward 100% reactor queue saturation, stalling every other channel sharing that core while cluster-wide average CPU looks below `10%`.
3. **Missing `WRITETIME` (`USING TIMESTAMP`) Resurrects Deleted & Unedited Messages**:
   - Executing plain `INSERT INTO messages ... VALUES (...)` without extracting `WRITETIME(content)` from Cassandra and appending **`USING TIMESTAMP <original_microseconds>`** causes ScyllaDB to assign the migrator worker's **current wall-clock `now()`** to 2-year-old messages. Any message edited or deleted by a user via dual-writes *earlier that morning* (`t_morning < t_migrator_now`) gets **silently overwritten by the 2-year-old unedited/undeleted text**!

**The Fix**:
- Replace `ClusterIP` L4 round-robin with **client-side / Envoy ring-hash consistent-hash gRPC routing keyed on `channel_id`** (with bounded-load 2–4 pod cohort splitting for `> 50k RPS` mega-channels) so bursts collapse `1,000×+` before touching ScyllaDB.
- Always migrate wide-column cells with explicit **`SELECT ..., WRITETIME(col) ...` $\rightarrow$ `INSERT/UPDATE ... USING TIMESTAMP ?`** so live dual-writes strictly win every timestamp tie.

</details>

### Zero-Downtime Storage Migration Checklist

| Migration Phase | Read Authority | Write Path | Safety Verification Gate Before Advancing |
| :--- | :--- | :--- | :--- |
| **Phase 1: Dual-Write Setup** | `100%` Old Cluster (Cassandra) | Synchronous to Old + Async/Quorum to New (ScyllaDB) | Zero write error regression; verify live writes preserve Snowflake `WRITETIME` |
| **Phase 2: Historical Backfill** | `100%` Old Cluster | Live Dual-Writes + Throttled Token-Range Migrator (`USING TIMESTAMP`) | `100%` token ranges checkpointed; target NVMe compaction backlog `< 15%` |
| **Phase 3: Shadow Dual-Reads** | Old Cluster returns to user; `1% → 100%` async compare vs New | Dual-Writes active | Mismatch rate `< 0.0001%`; p99 read latency on New Cluster verified under full `@everyone` burst |
| **Phase 4: Cutover & Burn-In** | **`100%` New Cluster (ScyllaDB)** | Dual-Write kept warm for `48–72 hours` | Instant single-flag rollback tested; decommission Old Cluster only after 72-hour clean burn-in |

### Architectural Takeaways for Hot-Partition Workloads

- **Bound Disk Size With Buckets, Shield Load With Coalescing**: Composite `(entity_id, time_bucket)` keys solve LSM partition size bloat, while consistent-hashed singleflight services solve simultaneous traffic bursts — you need *both*!
- **Jump Over Empty History**: Persist `last_message_id` and creation Snowflake bounds on channel metadata so opening dormant threads takes `1` database hop instead of `100+` empty sequential bucket scans.
- **Detach Coalesced Upstream Tasks**: Spawn shared database reads onto independent background tasks using reference-counted `Bytes` buffers so a single disconnecting client never cancels 5,000 waiting subscribers.
- **Watch Per-Core Metrics**: In shard-per-core databases (ScyllaDB) and single-threaded shards (Redis), alert on **maximum single-core reactor utilization** and **tombstones scanned per read**, never cluster-wide CPU averages.
- **Use Range Tombstones for Moderation Purges**: Delete contiguous Snowflake spans in one CQL range statement (`message_id >= A AND message_id <= B`) instead of issuing tens of thousands of point tombstones.

**Related lessons** · [Sharding vs partitioning](/architecture/24-sharding-vs-partitioning) · [Cache stampedes](/architecture/30-cache-stampedes) · [Schema migration without downtime](/architecture/53-schema-migration-without-downtime) · [Real-time chat](/architecture/88-real-time-chat)
