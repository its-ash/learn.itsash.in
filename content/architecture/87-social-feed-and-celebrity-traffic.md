---
title: "Social feed and celebrity traffic"
description: "Bound fan-out without delaying high-profile posts."
section: "Design challenges"
tags: ["design challenges", "author", "post store", "feed candidates", "reader"]
---

# Social feed and celebrity traffic

Imagine running a global social network during the World Cup final: a superstar striker scores the winning goal in the 92nd minute and publishes a photo to **35 million followers** while 120 million fans refresh their home timelines every few seconds. If your architecture uses pure **fan-out-on-write** (pushing every new post into every follower's precomputed inbox), that single celebrity post spawns **35 million database/cache writes**—clogging your async queues for 15 minutes so ordinary users cannot even see updates from their closest friends. Conversely, if you use pure **fan-out-on-read** (querying the latest posts across the 600 accounts each user follows on every timeline load), `400,000` timeline reads/second trigger **240 million scatter-gather storage queries/second**, melting your database tier in seconds.

A Principal Architect tames power-law social graphs with **Hybrid Push-Pull Fan-Out** paired with **Thin Reference Hydration & Live Visibility Enforcement**. Ordinary authors (`<25,000` active followers) fan out thin 16-byte `(post_id, author_id)` pointers into their active followers' bounded Redis timeline lists asynchronously on write. High-follower "celebrity/VIP" accounts skip follower inbox writes completely: their posts append once to a tiny per-celebrity outbox ring buffer, and the Timeline Mixer merges a reader's precomputed inbox with the handful of VIP outboxes they follow in memory at read time—hydrating canonical post records and enforcing deletions, blocks, and privacy flips *before* returning a single byte to the client.

### Design Challenge Brief

Design a social home feed serving **80 million Daily Active Users (DAU)** (`400,000` peak timeline reads/second, `12,000` peak new posts/second):

- **Extreme Power-Law Skew**: 99.8% of authors have `50–2,000` followers (median `200`), while `50,000` verified/VIP creators have `25,000` to `40 million` followers.
- **Immediate Takedowns & Privacy Flips**: When an author deletes a post, locks their account Private, or blocks a viewer, that post must disappear from **all** subsequent timeline reads globally within `<2 seconds`—even if its ID was already pushed into millions of caches.
- **Viral Hot-Key Storms**: Hundreds of thousands of readers hydrating and liking the exact same viral post every second must not overload the single Redis or database shard owning `post:88412099`.
- **Dependency Removal Exercise**: Sketch both the publish fan-out path and read-time timeline assembly path, define write ownership across Post Store, Social Graph, and Timeline Inboxes, calculate Redis RAM and throughput, and remove one dependency (such as the ML Ranking Service or a Redis Inbox Cache shard) to prove graceful degradation and fast recovery.

### Quick Thought Experiment

Before opening the reference design, ask yourself: **If an author deletes a post and your API immediately deletes the authoritative row in the Post database, is that alone enough to prevent cached copies from appearing in followers' timelines?**

<details>
<summary>Check your reasoning</summary>

Only if follower timelines store **thin ID pointers** *and* your read-time hydration layer invalidates both L2 Redis and pod-local L1 post caches (while filtering out missing/tombstoned IDs and checking current author privacy/block status)! If follower timelines cached pre-rendered post JSON blobs—or if Edge CDN / pod L1 caches kept serving `post:88412099` for 10 minutes without an invalidation broadcast—deleted posts and newly private accounts would continue leaking to millions of readers long after the database row was deleted.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Publish under the author’s current visibility policy.|Keep the authoritative post and revision together.|Merge ordinary inbox references with high-fan-out authors.|Check current visibility before displaying a cached reference." actions="Publish,Distribute,Render,Pull,Merge" fork="2" branch="Celebrity feed" reason="Merge on read" steps="Author/Post store/Feed candidates/Reader"}
::

::mask-matrix{title="Fan-out and cache behavior during a takedown storm in Chapter 87" columns="Author type, Inbox writes, Post cache, Takedown latency" rows="Standard author,good;Chunk LPUSH + LTRIM,bad;Stale L1 without invalidation,warn;Priority policy topic,good|VIP author,good;No inbox writes at all,good;Outbox merge on read,good|Deleted post,good;Hydration gate strips tombstones,good;Global cache flush under 500 ms,good"}
::

### Reference Architecture Walkthrough

1. **Authoritative Post Commit & Graph Classification**: When an author publishes a post, the Write API mints a time-ordered 64-bit Snowflake/UUIDv7 `post_id`, writes the canonical record (`post_id`, `author_id`, `visibility_policy`, `body`, `media_keys`, `revision`) to **ScyllaDB**, seeds the Post Cache (`post:{id}`), appends to the author's own outbox (`author_posts:{author_id}`), and emits a `PostPublished` event via transactional outbox to Kafka.
2. **Adaptive Hybrid Fan-Out Router**: Fan-out workers check the author's `is_vip` status (hysteresis threshold: promote at `>=25,000` active 14-day followers, demote at `<=18,000`):
   - **Standard Author (`is_vip = false`)**: Workers read active 14-day follower IDs in chunks of `5,000` and execute pipelined `LPUSH` + `LTRIM 0 799` of compact 16-byte `(post_id, author_id)` structs into each active follower's Redis Inbox (`inbox:{follower_id}`).
   - **Celebrity / VIP Author (`is_vip = true`)**: Zero follower-inbox writes! The post sits solely in `vip_outbox:{author_id}` (last `200` post IDs), completing in `<1 ms` whether the celebrity has 50 thousand or 50 million followers.
3. **Read-Time Candidate Merge & Live Hydration Gate**: When Reader `U` loads their feed, the **Timeline Mixer** pulls `inbox:{U}` (`<=800` ordinary pointers) plus `vip_outbox:{V}` for each VIP `V` in `followed_vips:{U}` (typically `5–40` accounts, served `95%+` from pod-local L1 RAM!), merges and deduplicates by `post_id`, ranks the top window, batch-hydrates `post:{id}` + `author_policy:{author_id}`, and strips any post that is tombstoned, private-unauthorized, or blocked in either direction.
4. **Dependency Removal & Recovery (Removing ML Ranker or Losing an Inbox Cache Shard)**:
   - **Failure Detection**: ML Ranker p99 latency `>45 ms` trips an Envoy/gRPC circuit breaker; a Redis Inbox shard failure surfaces immediately on health probes and miss-rate metrics.
   - **Blast Radius Control**: When the ML Ranker trips, Timeline Mixer instantly falls back to **reverse-chronological Snowflake ID sort** over the exact same merged candidates (`0%` feed downtime). When a user's Redis inbox is cold/evicted, `singleflight` rebuilds it asynchronously from followed authors' outboxes while immediately returning a fast **VIP + Recent Friends Fallback Page**.
   - **Verified Recovery**: Rebuilt inboxes stamp a freshness epoch and deduplicate by `post_id` on read, ensuring zero missing or duplicated posts once normal operation resumes.

</details>

## Production Topology & Component Wiring

### 1. Edge CDN & API Gateway (Cloudflare CDN → Envoy Ingress Fleet)
- Images and video clips upload directly from clients to **S3 / R2** via presigned URLs and serve directly from CDN edge caches (`98%+` bandwidth offload); JSON feed requests terminate at Envoy with per-user rate limits and cursor signature validation.

### 2. Post Service & Two-Tier Hot-Key Cache (In-Process L1 + Redis L2 + ScyllaDB)
- **ScyllaDB (24-Node Cluster)**: Stores canonical `posts_by_id` and `posts_by_author` (`RF = 3`, `LOCAL_QUORUM`, `<2.5 ms` p99).
- **Redis L2 Post Cache (`16` Shards)**: Caches hydrated immutable post objects (`post:{id}`, 48h sliding TTL) **without** rapidly mutating engagement counts.
- **Pod-Local L1 Hot Cache + Singleflight (`75 MB` per Timeline Mixer Pod)**: Caches the hottest `50,000` posts for `2–5 seconds` inside every API pod's RAM (with instant `<300 ms` NATS/Pub-Sub delete invalidation) so a viral post viewed `300,000` times/second never melts a single Redis shard!

### 3. Social Graph & Relationship Tier (Graph Cache + ScyllaDB)
- Stores bidirectional adjacency lists: `outbound_follows` (including cached `followed_vips:{user_id}`), `inbound_active_followers` (bucketed by last-active date so dormant zombie accounts are skipped during write fan-out), and `bidirectional_blocks_and_mutes:{user_id}`.

### 4. Dual-Lane Kafka Fan-Out Backbone
- **`takedown-and-policy-priority` Topic**: Carries post deletions, account privacy locks, and block updates to flush L2/L1 caches globally in `<500 ms`—never queued behind bulk post fan-out.
- **`standard-fanout-chunks` Topic**: Splits a 20,000-follower post into four `5,000-follower` chunk tasks distributed across 64 partitions so no single worker stalls behind a medium-large creator.

### 5. Warm Timeline Inbox Redis Cluster & Sharded Engagement Counters
- **Redis Inbox Cluster (`40` Nodes)**: Stores `inbox:{user_id}` (`<=800` 16-byte binary entries, 14-day sliding TTL) exclusively for warm active users.
- **Engagement Counter Cluster**: Stores `likes`, `reposts`, `replies`, and `views` in separate sharded Redis hash counters flushed asynchronously to ScyllaDB every `5 seconds`, plus a compact bloom/set check for `viewer_has_liked`.

### Write Ownership Summary

| State Artifact | Single Authoritative Writer | Storage Engine | Deletion / Staleness SLA |
| :--- | :--- | :--- | :--- |
| **Canonical Post & Tombstone** | Post Write Service | ScyllaDB (`LOCAL_QUORUM`) | Immediate synchronous tombstone |
| **Author Privacy & Block Edges** | Social Graph Service | ScyllaDB + Relationship Redis | `<500 ms` L1/L2 invalidation broadcast |
| **Standard Follower Inbox** | Async Fan-Out Worker Pool | Redis Cluster (`16B` pointers) | Thin pointer only; checked at read hydration |
| **Celebrity Outbox (`>=25k`)** | Post Write / VIP Worker | ScyllaDB + Redis + Pod L1 Ring | Read-time merged (`0` follower writes) |
| **Like / Repost / View Counts** | Engagement Counter Service | Sharded Redis → Async ScyllaDB | `2–5s` eventual (instant local overlay for actor) |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Canonical Post/Graph DB** | ScyllaDB (Shard-per-Core C++) | `RF = 3`, `CL = LOCAL_QUORUM`, `IncrementalCompactionStrategy`, speculative retry `p99` | `CL = ONE` lets deleted posts resurrect from stale replicas; wide unbucketed partitions stall compaction. |
| **Timeline Inbox Cache** | Redis 7 Cluster | `16-byte` binary entries (`post_id + author_id`), `LTRIM 0 799`, `14-day` `EXPIRE`, pipelined `100` cmds/batch | Storing `1.8 KB` full JSON per post across 120M inboxes requires `>100 TB` RAM (`112×` bloat!) and breaks delete revocation. |
| **Viral Hot-Key Shield** | Pod-Local L1 LRU + `singleflight` | `50,000` posts (`~75 MB/pod`), `3s` max TTL + active NATS delete purge, `singleflight` miss coalescing | Without L1, `300,000 RPS` on 1 celebrity post pins one single-threaded Redis primary at 100% CPU (`~120k RPS` ceiling) and triggers failover. |
| **VIP Cutover Logic** | Hysteresis Controller | Promote to Pull VIP at `>= 25,000` active followers; demote to Push at `<= 18,000`; `24h` dual-mode overlap on promotion | Single-threshold cutoff (`25,000`) causes oscillating accounts to drop posts during push/pull mode transitions. |
| **ML Feed Ranker** | Stateless C++/Rust Inference Pool | Strict `45 ms` gRPC deadline, circuit breaker opens at `>5%` timeouts, automatic chronological fallback | Hard dependency on ML ranking turns a GPU/feature-store hiccup into a `500 Internal Server Error` blank home screen. |

## Capacity & Sizing Math

Let us run the exact math for **80M DAU** (`120M` 14-day warm users), **400,000 peak timeline reads/s**, and **12,000 peak new posts/s**:

| Sizing Dimension | Formula & Multiplier Breakdown | Concrete Production Target |
| :--- | :--- | :--- |
| **Naive Full-Push Disaster** | `11,950 std posts/s × 200` + `50 VIP posts/s × 2,000,000 followers` | **`102.39 million` inbox writes/s (Queue collapse)** |
| **Hybrid Fan-Out Write Rate** | `11,950 std posts/s × 200 warm followers` + `50 single-key VIP outbox writes/s` | **`2.39 million` writes/s (`97.7%` write reduction!)** |
| **Pipelined Redis Inbox RPCs** | `2.39M LPUSH+LTRIM ops/s ÷ 100 ops/pipeline` across 20 Redis primary shards | **`~1,200` pipelined network calls/s per shard** |
| **Per-User Inbox Memory** | `800` max items × `16 bytes` (`post_id + author_id`) + `~160B` Redis key/listpack header | **`~13.0 KB` max per warm active user** |
| **Total Inbox Cluster RAM** | `120M` warm users × `13 KB` = `1.56 TB` raw × `1.25` frag × `2` (primary+replica) × `1.25` fork headroom | **`4.88 TB` → `40 × r7g.4xlarge` (`128 GB`) Redis nodes** |
| **Global VIP Outbox Working Set** | `50,000` VIPs × `200` recent `8-byte` post IDs (fits 100% inside every API pod's L1 RAM!) | **`80 MB` total! (`0` network hops for VIP merge)** |
| **Read Hydration Breakdown** | `400,000 feeds/s × 30 posts/page = 12M lookups/s` (`65%` L1 hit, `34%` Redis L2, `1%` ScyllaDB) | **`120,000` ScyllaDB reads/s (`5,000/s` per node)** |

### Worked Read-Time Timeline Assembly & Latency Budget (`p99 <= 85 ms`)

Trace what happens inside those `85 milliseconds` when Reader `U` (following `450` standard friends and `18` global celebrities) pulls down to refresh their home feed:

| Stage | Parallel Operation | Cache / Store Hit | Latency Budget |
| :--- | :--- | :--- | :--- |
| **1. Fetch Candidate IDs** | `LRANGE inbox:{U} 0 399` (Redis) **in parallel with** `followed_vips:{U}` + `18` VIP rings (Pod L1 RAM) | `99%` Redis + `100%` Pod L1 | `2.5 ms` |
| **2. Merge & Deduplicate** | Merge `400` inbox pointers + `~160` recent VIP pointers, strip `seen_root_posts` bloom hits → `150` unique IDs | In-process CPU | `0.8 ms` |
| **3. Optional ML Ranking** | Score `150` candidate IDs via gRPC Ranker (`45 ms` hard circuit-breaker timeout → chronological fallback) | Stateless Inference Pool | `22.0 ms` (`45 ms` cap) |
| **4. Live Hydration & Gate** | Batch hydrate top `30` `post:{id}` (`65%` Pod L1, `34%` Redis L2, `1%` Scylla) + filter tombstones/blocks/private | Multi-tier Cache + Scylla | `4.5 ms` |
| **5. Counter Overlay** | Pipelined `MGET counts:{post_id}` + viewer's `liked_set` overlay → serialize compressed JSON | Sharded Counter Redis | `2.2 ms` |
| **Total Timeline Assembly** | **Zero follower-write delay on VIP posts + instant `<500 ms` delete enforcement** | **End-to-End Server Time** | **`~32 ms` p50 / `<75 ms` p99** |

### Worked Fan-Out Queue Latency Proof
- In the original naive push design, a **single 20-million-follower post** executing at `100,000 inbox writes/second` monopolizes a fan-out pipeline for **`200 full seconds`** (`3.3 minutes` of lag)—and ten celebrities tweeting during a live halftime show stack up **33 minutes of timeline delay**!
- With the `25,000`-follower hybrid ceiling, that exact 20-million-follower post writes **1 outbox entry in `0.8 milliseconds`** and becomes visible to all 20 million followers on their very next refresh (`0 ms` queue backlog), while the `2.39M/s` ordinary-user pushes drain continuously across 20 Redis shards in `<150 ms` p99.

## Failure Modes: What Happens When You Skip This

### 1. Ghost Deleted Posts & Private-Account Leaks
- **Trigger**: A journalist or teenager accidentally publishes a private address, deletes the post 8 seconds later, and switches their account to `Private`.
- **Exact Cascade**: Systems that store full denormalized post JSON (`author_name`, `text`, `image_url`) inside 15,000 follower inbox lists cannot purge all 15,000 lists atomically; failed async scrub retries leave deleted/private content visible in timelines for hours or days, triggering regulatory and safety incidents.
- **Architectural Fix**: Store **only 16-byte `(post_id, author_id)` references** in follower inboxes. Delete/tombstone the single canonical `post:{id}` record synchronously, broadcast a high-priority NATS invalidation message to evict pod L1 caches in `<300 ms`, and verify live `author.visibility_policy` + bidirectional blocks during read-time hydration.

### 2. Single-Key Celebrity Shard Meltdown (`Hot-Slot Collapse`)
- **Trigger**: A head of state or pop icon publishes breaking news; within 2 seconds, `300,000 readers/second` refresh their feeds and hydrate `post:99102834`.
- **Exact Cascade**: In Redis Cluster, `post:99102834` maps to **one single hash slot on one single primary CPU core** (`ceiling ~120,000 GET/s`). All 150 Timeline Mixer pods bombard that one Redis node with `300,000 GET/s`, pinning its single thread at 100% CPU, timing out every unrelated key on that shard, and triggering a cluster failover storm!
- **Architectural Fix**: Combine a **`2–5 second` in-process L1 LRU cache** inside every Timeline Mixer pod with **`singleflight` in-flight request coalescing** (capping each pod to `1` Redis fetch per `3 seconds` for any hot `post_id` → collapsing `300,000 RPS` down to **`50 RPS`** on Redis!) and keep rapidly mutating `like_count` integers in separate sharded counter keys.

### 3. Push-to-Pull VIP Promotion Blind Spot
- **Trigger**: A rising creator goes viral and crosses `25,000` active followers (`24,800 → 26,100`) in 4 minutes while live-posting an event thread.
- **Exact Cascade**: The fan-out router stops pushing new posts to follower inboxes as soon as `is_vip` flips `true`, **but** existing followers' cached `followed_vips:{reader_id}` sets haven't refreshed to include this newly minted VIP yet—causing the creator's climax posts to vanish completely for their first 24,800 followers!
- **Architectural Fix**: Use a **24-hour dual-transition state (`PROMOTING_VIP`)**: populate `vip_outbox:{author_id}` immediately, keep pushing to standard follower inboxes while background workers add `author_id` to followers' `followed_vips` caches, and deduplicate by `post_id` at read merge time before disabling write fan-out.

### 4. Breaking-News Push Notification Cold-Inbox Stampede
- **Trigger**: A breaking-news mobile push notification wakes up **5 million dormant users** (inactive `>14 days`, so their Redis timeline inboxes expired) within 45 seconds.
- **Exact Cascade**: 5 million simultaneous cold-inbox cache misses trigger massive 400-followee scatter-gather rebuild queries against ScyllaDB (`2 billion` row reads in 45 seconds), saturating storage NVMe queues and degrading live active users.
- **Architectural Fix**: Protect cold-inbox rebuilds behind a **token-bucket concurrency limiter + `singleflight`**. When rebuild slots saturate, return an instant **Fast-Start Feed** assembled purely from in-memory L1 VIP outboxes + regional trending posts in `<8 ms` while queueing the user's background inbox warm-up asynchronously.

## 💡 Tips & Tricks

- **Binary Struct Packing**: Encode `(post_id, author_id)` as raw 16-byte big-endian binary inside Redis listpacks rather than verbose ASCII JSON strings (`56+ bytes`). That single serialization choice shrinks your Timeline Inbox Redis fleet from `140` large nodes down to `40` nodes.
- **Author Read-Your-Own-Writes**: Async fan-out and ML candidate indexing take `100–800 ms`, yet every human immediately checks their own timeline 100 ms after tapping **Post**! Always merge the viewer's own `author_posts:{viewer_id}` (`last 5 items`) at read time so authors see their own newly created posts instantaneously.
- **Cursor Pagination Over Offsets**: Live feeds mutate constantly; `OFFSET 20 LIMIT 20` shifts down whenever new posts arrive, rendering duplicate posts as users scroll. Use **Snowflake `max_post_id` cursors** for chronological feeds and short-lived **server-cached ranked window cursors (`session_feed:{uuid}`, 10m TTL)** for ML-ranked feeds.
- **Counter Overlay Trick**: When User `U` taps the Like heart on `post:991`, write the durable edge asynchronously/batched, return `200 OK` immediately, and overlay `viewer_has_liked = true` (`displayed_likes = max(cached_count, 1)`) so the user feels instant zero-latency feedback even though global counter aggregation flushes every `5 seconds`.
- **Dormant Follower Filtering**: Partition `inbound_followers` in ScyllaDB into **warm (`active <= 14d`)** vs **cold (`inactive > 14d`)** buckets. Skipping cold followers during write fan-out typically eliminates `55–70%` of wasted Redis writes and RAM on mature social networks.

## ⚠️ Edge Cases & Gotchas

- **Bidirectional Block & Quote-Post Leaks**: When Alice blocks Bob, filtering `post.author_id == Bob` isn't enough—if Charlie **quote-posts** or embeds Bob's post, naive hydration renders Bob's quoted text right inside Alice's timeline! Always check bidirectional block/mute rules against **both** `post.author_id` **and** `post.embedded_root_author_id` during hydration.
- **Viral Repost Echo Chambers**: If 18 people you follow all repost the same viral joke within two hours, showing it 18 times ruins feed quality. Maintain a compact per-user **Recently Seen Root Post Bloom/Ring Filter** (`last 400 rendered root_post_ids`, 24h TTL) in the Timeline Mixer to collapse duplicate reposts into `"Reposted by Dana and 17 others"`.
- **Mention & Reply Thread Hot Partitions**: A celebrity post receiving `200,000` replies creates a hot wide partition if replies are keyed solely by `parent_post_id`. Bucket reply storage by `(parent_post_id, time_bucket_or_shard_0..15)` and precompute a cached `top_ranked_replies:{post_id}` slice refreshed asynchronously every `3 seconds`.
- **Snowflake Backward Clock Skew**: Time-sortable 64-bit Snowflake IDs embed a `41-bit millisecond timestamp` in the high bits so chronological sorting equals integer sorting. If `chrony/NTP` steps a pod's system clock backward by `50 ms`, naive generators mint out-of-order or colliding IDs—enforce monotonic logical clock pinning (refusing/stalling pod startup if backward skew `>100 ms`).
- **Edit History vs Immutability**: When allowing post edits (within a 30-minute window), increment `post.revision` and keep previous revisions attached in an expandable `edit_history` array so embedded quotes or fact-check notes attached to `Rev 1` cannot be bait-and-switched into endorsing completely altered text in `Rev 2`.

## 🧠 Spot the Architecture Flaw

A social startup stores pre-hydrated post JSON objects (`1.8 KB` per post: author bio, avatar URL, post text, media URLs, and live `like_count`) directly inside each follower's Redis timeline list (`LPUSH timeline:{user_id} <1.8KB JSON>`, `LTRIM 0 499`) for **30 million active users**. Furthermore, every time someone likes a post, a worker updates `like_count` in PostgreSQL and fans out an `LSET` update across every follower's Redis timeline list so the like count stays accurate.

Identify **three catastrophic flaws** with exact math that will destroy this system the moment a single user with `500,000` followers posts a popular photo that gets `100,000` likes.

<details>
<summary>Check your reasoning</summary>

1. **RAM Explosion (`27 TB` Raw vs `240 GB` Raw)**: Storing `500 posts × 1.8 KB = 900 KB` of duplicated JSON per user across `30 million` active users consumes `30,000,000 × 900 KB = 27 TB` of raw Redis payload (`>65 TB` with replication and allocator overhead)—whereas 16-byte `(post_id, author_id)` pointers for the exact same `30M × 500` lists require just **`240 GB` raw** (`112×` smaller!).
2. **Quadratic Like-Update Amplification (`50 Billion` Redis List Scans!)**: When that `500,000`-follower post receives `100,000` likes, updating `like_count` across every follower's cached timeline triggers `500,000 followers × 100,000 likes = 50,000,000,000` (`50 billion`!) Redis `O(N)` list scans/mutations for **one single photo**—instantly locking up the entire Redis cluster for hours.
3. **Unrevokable Deletions, Avatar Updates & Blocks**: When an author deletes a post, changes their display handle, or locks their account private, millions of stale duplicated JSON blobs remain frozen inside followers' timeline lists with no `O(1)` way to revoke them.
- **The Fix**: Store **only 16-byte `(post_id, author_id)` pointers** in standard follower timelines (skipping write fan-out altogether for `>=25,000`-follower VIPs via read-time outbox merge), store canonical post bodies **once** in `post:{id}` (protected by a 3-second pod L1 hot-key cache), isolate mutable like/view counts into sharded counter keys, and hydrate + enforce visibility live on read.

</details>

**Related lesson** · [Replication vs clustering](/architecture/23-replication-vs-clustering)
