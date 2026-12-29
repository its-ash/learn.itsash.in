---
title: "Spotify Home and personalization"
description: "Separate recommendation freshness from playback continuity."
section: "Case studies"
tags: ["case studies", "listening history", "candidate shelves", "ranking", "home screen"]
---

# Spotify Home and personalization

At 8:05 AM on a Monday commute, 45 million listeners unlock their phones on subway platforms, buses, and car dashboards and open Spotify within the same fifteen-minute rush. Every listener expects the Home screen to paint in under `200 milliseconds` with unmistakably personal shelves — *"Jump Back In"*, *"Made For You"*, *"New Releases for You"*, *"Shows You Might Like"* — reflecting both five years of long-term musical affinity and the three upbeat synthwave songs they played twelve minutes ago. Even more critically: **if the machine-learning ranking fleet suffers a GPU driver crash or slow deployment rollout, the listener must still be able to hit Play immediately without staring at a broken loading spinner**.

Why do naive personalization architectures collapse here?
- **Pure Real-Time Retrieval Fails on Compute & Latency**: Scoring 100 million tracks, 6 million podcast episodes, and billions of playlists through deep neural networks synchronously on every `GET /home` call at `180,000 requests/sec` would require hundreds of thousands of GPUs and take seconds per request.
- **Pure Nightly Batch Precomputation Feels Robotic & Oblivious**: Computing the entire static Home screen once every 24 hours in Spark makes the app feel frozen — recommending lullabies and white noise at 2:00 PM at the office just because the user fell asleep to rain sounds at midnight.

[Spotify Engineering's Home personalization system](https://engineering.atspotify.com/2020/01/for-your-ears-only-personalizing-spotify-home-with-machine-learning) achieves both depth and sub-200ms agility via a **multi-stage two-speed funnel** paired with **strict bulkhead degradation**: expensive collaborative-filtering **candidate shelf generation** runs offline/nearline into low-latency wide-column storage, fast **contextual neural ranking** reorders ~100 pre-selected shelves at request time using real-time session context (`time_of_day`, `device`, `last_10_plays`), **shared entity hydration caches** avoid duplicating track metadata across 250 million users, and **on-device Stale-While-Revalidate caches** completely decouple audio playback continuity from ML availability.

> **Quick Thought Experiment**: Analytics show that **Shelf Position #1** on the Home screen generates `4.8×` more stream starts per day than **Shelf Position #7**. Does that prove the recommendation model powering Shelf #1 is `4.8×` more relevant than the model powering Shelf #7?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No!** Above-the-fold UI placement creates massive **exposure / position bias**: 100% of users who open the app see Shelf #1 without scrolling, whereas fewer than 35% ever scroll down to Shelf #7! If you retrain your ranker naively treating unclicked shelves at Position #7 as "user disliked this (`label = 0`)" even when Position #7 never entered the phone's viewport, your ML pipeline locks into a self-reinforcing echo chamber. Pros log **actual viewport dwell impressions**, inject controlled **randomized exploration with logged propensities**, and evaluate via **Inverse Propensity Scoring (IPS) / position-debiased towers** plus randomized A/B holdouts!
>
> </details>

::request-flow{notes="Record listening events once, including offline plays.|Generate reusable candidate lists ahead of time.|Use fresh context to reorder the candidates.|Measure starts and skips alongside position and exposure." actions="Generate,Score,Display,Blend,Display" fork="2" branch="Recent plays" reason="Blend current interests" steps="Listening history/Candidate shelves/Ranking/Home screen"}
::

::mask-matrix{title="Blast radius of each personalization failure" columns="Ranker fleet, Entity hydration, Batch backfill, Audio playback" rows="Ranker crash during commute rush,bad;40ms deadline trips with 0 retries,warn;serves pre-scored candidate order,idle,good;Play never touches the ML fleet|200k-RPS midnight drop on 12 hot keys,idle,bad;L2-only Redis spikes to 2M ops per sec,idle,idle|Unthrottled 08:00 batch backfill,idle,idle,bad;blows the 30-pct IOPS ceiling,idle|Hydrated metadata inside candidate rows,idle,bad;15 KB balloons to 500 KB,idle,idle"}
::

## Production Topology & Component Wiring

A planet-scale personalized Home architecture isolates **offline-resilient telemetry**, **asynchronous candidate shelf generation**, **sub-50ms contextual ranking + shared metadata hydration**, and **zero-dependency audio playback**:

### 1. Offline-Resilient Telemetry & Exposure Pipeline
**Mobile/Desktop Client → Local SQLite Spool → Envoy Edge → Kafka / PubSub → Stream Deduplicator**
- Every stream start, `>= 30s` royalty/completion milestone, early skip (`< 10s`), playlist save, and **viewport shelf impression (`dwell >= 500ms` + exact `rank_index` + `request_id`)** is stamped on the client with a deterministic **`event_id` (UUIDv7)** and **`client_played_at_ms`**.
- When a listener boards a 10-hour trans-Pacific flight in Airplane Mode, events spool durably into on-device SQLite and flush in compressed Protobuf batches once Wi-Fi returns.
- Flink/Beam streaming workers deduplicate retries on `event_id` and split events into two strictly separated time semantics:
  - **Real-Time Session Store (Cloud Bigtable / Redis Cluster)**: Updates `user:{id}:recent_session` (last 50 played items, recent skips, short-term taste embedding) *only* for genuinely recent plays (`now - client_played_at < 2 hours`) within `< 2 seconds` end-to-end.
  - **Lakehouse Training & Attribution Log (GCS / S3 + Iceberg / BigQuery)**: Joins serving-time feature snapshots (`request_id`) against delayed 30-minute listening outcomes for unbiased ranker training and royalty accounting.

### 2. Offline & Nearline Candidate Shelf Generation
**Batch Spark / Dataflow + Nearline Event Triggers → Cloud Bigtable / ScyllaDB Candidate Store**
- Rather than storing 20 final shelves, background pipelines precompute a rich pool of **80–120 diverse candidate shelves** per active user (e.g., *"Jump Back In"*, *"Daily Mix 1–6"*, *"Because You Listened to Fred again.."*, *"Morning Commute Podcasts"*).
- Batch jobs refresh deep collaborative-filtering and graph-embedding shelves every 6–24 hours (staggered by user local timezone at `03:00 AM local`), while **nearline streaming triggers** inject new candidate shelves within seconds whenever a user follows a new artist or finishes a podcast episode.
- **Crucial Data-Modeling Rule**: Candidate rows store **only compact 16-byte entity IDs + precomputed affinity vectors (`~15 KB` Zstd-compressed Protobuf per user)** — *never* hydrated album titles, artist biographies, or cover-art URLs!

### 3. Request-Time Home Mixer, Contextual Ranker & Two-Tier Metadata Hydration
**Client (`GET /v1/home`) → Envoy → Stateless Home Mixer (`180 ms` SLA) → Bigtable + Ranker + Entity Cache**
- When the app opens, the Home Mixer orchestrates a strict parallel fan-out budget:
  1. **Parallel State Fetch (`25 ms` deadline, hedged retry at `10 ms`)**: Fetches the user's `~15 KB` compressed candidate shelf list from Bigtable alongside their real-time `recent_session` vector and active safety/policy flags (`explicit_content_filter`, `country_market`).
  2. **Contextual Neural Ranking (`40 ms` hard circuit-broken deadline, `0 retries`)**: Sends the ~100 candidate shelf embeddings + real-time context (`local_hour = 08`, `day = Monday`, `surface = CarPlay`, `network = cellular`, `last_5_plays`) to a C++ ONNX / TensorFlow Serving fleet predicting multi-objective utility ($P(\text{stream} \ge 30\text{s})$, expected listening duration, skip penalty) and applies business diversity rules (e.g., avoid stacking 4 podcast shelves consecutively).
  3. **Above-the-Fold Pagination & Shared Entity Hydration (`15 ms` budget)**: Selects only the **top 6–8 above-the-fold shelves** (`~60–80` visible track/album/podcast cards) for immediate hydration, caching a `continuation_token` for rows `9–20` on scroll. Hydration resolves entity IDs against an **L1 In-Process Pod LRU (`50,000` hottest global releases, `0 ms` network cost, `~88%` hit rate!)** backed by an **L2 Memcached / Redis Cluster**, filtering out any track delisted by regional licensing rights in real time.

### 4. Bulkhead Playback Continuity & Client Stale-While-Revalidate
**Mobile Local Storage + Direct Audio CDN Edge (100% Isolated from Home Mixer)**
- On app cold boot, the mobile UI mounts the **Mini-Player, Now Playing queue, Downloaded Library, and persisted local snapshot of the last Home screen in `< 30 ms` before `GET /v1/home` even finishes DNS/TLS**!
- Audio byte-range streaming goes straight from the mobile player to multi-CDN edge PoPs (`Akamai / Fastly / CloudFront`) + local encrypted disk cache — sharing **zero runtime services, databases, or circuit pools** with personalization.

## Technology Choices & Critical Parameters

| Subsystem | Production Stack Choices | Critical Operational Parameters | Failure / Misconfiguration Behavior |
| :--- | :--- | :--- | :--- |
| **Per-User Candidate Store** | **Google Cloud Bigtable** / **ScyllaDB / Aerospike** | Key `hash_prefix#user_id`; Zstd Protobuf `~15 KB/user`; read timeout `25ms` + hedged read at `10ms`; inactive profile TTL `30 days` | Storing hydrated JSON metadata (`titles`, `3 image URLs/card`, `descriptions`) inside every user's row bloats `15 KB` into `500 KB/user` (`33×` storage/NIC explosion!) and shows stale album artwork after catalog updates. |
| **Shared Entity Metadata Cache** | **L1 In-Process Caffeine/Rust LRU** + **L2 Memcached / Redis Cluster** | L1 `50,000 items` (`~250 MB/pod`, `TTL = 60s` + `±15%` jitter); L2 `allkeys-lfu`, `TTL = 1h`, singleflight fill on miss | Relying on L2 Redis alone without an L1 in-process cache causes a surprise Taylor Swift or Bad Bunny midnight album drop (`200k RPS` all hydrating the *same* 12 track keys!) to saturate 1 single Redis shard's NIC at `> 2M ops/sec`! |
| **Real-Time ML Ranker** | **ONNX Runtime / TF Serving / Triton** (C++ gRPC, AVX-512 / AMX or L4 GPUs) | `100 shelves/request`; hard deadline **`40ms`**; **`max_retries = 0`**; Envoy outlier ejection / circuit breaker trips at `> 5% timeouts` | Enabling `max_retries = 3` on a slow ML inference fleet multiplies queue depth `4×` during a latency blip, turning a minor slowdown into a 100% fleet-wide OOM crash instead of gracefully serving pre-scored candidate order! |
| **Batch Backfill Throttling** | **Spark / Dataflow** → Token-Bucket Throttled Bigtable / SSTable Bulk Load | Batch write ceiling **`<= 30%` of cluster IOPS**; dynamic backpressure pauses batch writes if live read p99 `> 18ms`; 24 timezone cohorts | Dumping 250 million refreshed rows into the serving database unthrottled at `08:00 UTC` saturates LSM disk compactions and blows European morning commute Home latency past `500 ms`. |
| **Feature & Exposure Logging** | **Serving-Side Feature Logger (`Kafka`)** + Client Viewport Beacon | Log exact serving feature vector keyed by `request_id`; require client `viewport_dwell >= 500ms` for negative labels; `1–2%` randomized propensity slots | Reconstructing features offline via SQL `AS OF` joins introduces **train-serve skew**; training without viewport exposure filtering locks in severe top-slot position bias. |

## Capacity & Sizing Math

Let us size the storage, batch write pipeline, metadata hydration cache, and ML ranking compute for **250,000,000 Monthly Active Users (MAU)**, **120,000,000 Daily Active Users (DAU)**, and a peak Monday morning commute burst of **180,000 `GET /v1/home` requests/sec**.

### Step-by-Step Latency Budget & Two-Tier Hydration Derivation

1. **Strict `180 ms` Server-Side Latency Budget Breakdown**:
   - **Envoy TLS / Auth / Routing**: `10 ms`
   - **Parallel Fetch (`Bigtable Candidate Row` + `Redis Real-Time Session Vector` + `User Safety Policy`)**: `22 ms` (capped at `25 ms` with hedged read at `10 ms`)
   - **Contextual Neural Ranker (`100 shelves` via C++ ONNX gRPC)**: `14 ms` (`40 ms` hard circuit-breaker cutoff, `0 retries`)
   - **Diversity Re-Ordering + L1/L2 Shared Metadata Hydration (`70` above-the-fold entities)**: `8 ms`
   - **Brotli Serialization & Wire Return**: `6 ms`
   - **Total p99 Server Time**: **`~60 ms`** normal (`<= 115 ms` worst-case degraded fallback — comfortably inside the `180 ms` target!).
2. **Why Dehydrated IDs + L1 Pod Cache Saves Terabytes of Network Traffic**:
   - If you embedded `450 KB` of full track strings and 4 image URLs directly inside each of 250M user rows, `250M × 450 KB = 112.5 TB` logical (`~470 TB` replicated!) and `180,000 RPS × 450 KB = 81 GB/sec (648 Gbps!)` of database egress!
   - By storing `16-byte` compact IDs (`16 KB` compressed per user) and hydrating only `70` visible cards against a `250 MB` in-process pod L1 LRU cache (`88%` hit rate on top global music!), database read bandwidth drops from `648 Gbps` to **`~23 Gbps` (`28×` reduction!)**:

| Component / Metric | Worked Sizing Calculation | Production Provisioned Target |
| :--- | :--- | :--- |
| **Candidate Store Dataset** | $250,000,000\text{ MAU} \times 16\text{ KB}$ (`100` shelves × `20` 16-byte URIs + shelf embeddings, Zstd compressed) | **`4.0 TB` logical** $\rightarrow \times 3$ replicas $\times 1.4$ LSM headroom = **`16.8 TB` NVMe per serving region** (US, EU, APAC) |
| **Batch Refresh Write Rate** | Steady 24h timezone-staggered refresh: $250\text{M} \div 86,400\text{ s} = \mathbf{2,894\text{ writes/s}}$. Emergency 2-hour full DAU model hotfix: $120\text{M} \div 7,200\text{ s}$ | **`16,667 user writes/sec` (`~267 MB/s`)** emergency batch cap (provision cluster for `50k/s` mixed IOPS so batch `< 33%`) |
| **Above-the-Fold Hydration Ops** | Render `7` visible shelves × `10` cards = `70` entities (lazy-load shelves `8–20` on scroll, cutting payload `65%`): $180,000\text{ RPS} \times 70$ | **`12,600,000 entity lookups/sec`** globally! |
| **L1 + L2 Cache Absorption** | Power-law popularity: `250 MB` in-process L1 LRU per Mixer pod absorbs **`88%`** (`11.09M ops/s` at `0 ns` network cost!); L2 Memcached absorbs `99.5%` of remainder | Only **`1,512,000 ops/s`** hit L2 Memcached (`24 nodes` = `63k ops/node/s`, `< 0.8 ms`) and **`~7,500 ops/s`** hit Catalog DB |
| **Contextual ML Ranker Compute** | `180,000 RPS` × `3.5 ms` multi-task MLP/dot-product CPU inference time ($180,000 \times 0.0035\text{ s} = 630\text{ saturated cores}$) at `45%` target multi-region utilization | **`~1,400 vCPUs`** (e.g., `44 × 32-vCPU` compute-optimized pods across 3 regions, `< 12 ms` p99 inference) |
| **Client Response Payload** | `7` hydrated above-the-fold shelves × `10` compact card DTOs (`~280 B` each) $\approx 19.6\text{ KB}$ JSON/Protobuf $\rightarrow$ Brotli compressed **`~5.5 KB`** | **`5.5 KB` initial cellular payload** (`~990 MB/s` / `7.9 Gbps` global edge egress — renders in `< 40 ms` even on weak 4G!) |

## Failure Modes: What Happens When You Skip This

### 1. Airplane-Mode Reconnect "Time-Travel" Mood Poisoning
- **Trigger**: On Saturday afternoon, a parent downloads a 3-hour *"Toddler Sing-Along"* album for a family flight and plays 55 tracks offline. They close the app until Monday `07:45 AM` at the gym, when gym Wi-Fi connects and flushes all 55 Saturday play events to Kafka in a `200-millisecond` burst.
- **Exact Cascade**: If the streaming session aggregator keys "recent listening mood" off **Kafka ingestion time (`processing_time`)** rather than **client playback time (`event_time`)**, the feature store concludes the user just furiously binged 55 toddler songs at `07:45 AM Monday`! Their gym workout Home screen instantly replaces workout hip-hop shelves with nursery rhymes — and if the subway Wi-Fi flaps mid-flush without deterministic `event_id` deduplication, those 55 plays get counted twice in artist royalty pools!
- **Architectural Fix**: Strictly separate **`client_played_at` (`event_time`, validated against `server_now + 5m` max future skew)** from **`server_ingested_at` (`processing_time`)**. Route delayed offline events (`server_now - client_played_at > 2 hours`) strictly to the historical data lake + royalty ledger (deduplicated by deterministic `event_id`), *never* into the live 30-minute real-time session mood vector!

### 2. Delayed Batch Backfill Crushing Morning Commute Serving IOPS
- **Trigger**: An upstream Hive/BigQuery table lock delays the nightly candidate-generation job by 5 hours. At `08:10 AM` London/Berlin peak commute, 800 Spark executors finish simultaneously and dump `90,000,000` updated `16 KB` candidate rows at maximum parallel throughput into the European serving Bigtable/ScyllaDB cluster.
- **Exact Cascade**: Unthrottled `1.4 TB` bulk writes saturate memtable flushes, trigger massive L0-to-L1 SSTable compactions, exhaust disk I/O queues, and push foreground `GET /v1/home` candidate read p99 from `9 ms` to `420 ms`. Home Mixer threads block, hit the `180 ms` outer SLA, and degrade millions of active commuters simultaneously.
- **Architectural Fix**: Put every offline batch writer behind a **dynamic latency-aware rate limiter** that caps batch write IOPS to `<= 30%` of cluster capacity and **automatically throttles batch writes down to zero whenever live foreground read p99 crosses `18 ms`**.

### 3. ML Ranker Retry Storm Cascading Into Playback Lockout
- **Trigger**: A data-science team ships a deeper transformer cross-attention shelf ranker that increases per-request CPU time from `3.5 ms` to `14 ms`. At morning rush (`180,000 RPS`), inference CPU hits `100%` and ranker p95 latency crosses the Home Mixer's `60 ms` gRPC timeout — where an engineer left **`max_retries = 2`** enabled, and the mobile app blocks mounting its main UI shell until `GET /v1/home` resolves!
- **Exact Cascade**: Two retries immediately triple incoming Ranker load from `180,000 RPS` to **`540,000 RPS`**, locking every Ranker pod at `100%` CPU permanently while Home Mixer pods hold hundreds of thousands of open sockets and OOM-crash. Because the mobile app coupled shell startup to `GET /v1/home`, **45 million commuters cannot even tap Play on their offline downloaded podcasts**!
- **Architectural Fix**: Enforce **`max_retries = 0` + fast `40 ms` timeout + automatic circuit breaking** on all real-time ML scoring (instantly serving the pre-sorted offline candidate scores from Bigtable when tripped — zero user-visible error!), and enforce **client-side bulkhead startup** so local playback controls and persisted `Stale-While-Revalidate` shelves mount in `< 30 ms` completely independent of the network.

### 4. Unfiltered Fallback Serving Explicit or Unlicensed Content
- **Trigger**: During a regional candidate-store brownout (or for a brand-new user with zero listening history), the Home Mixer falls back to a cached `"Global Top 50 Trending"` shelf — bypassing the normal candidate-generation pipeline where explicit-lyrics filters and regional music-licensing checks usually ran.
- **Exact Cascade**: A 9-year-old child on a **Spotify Kids / Family Explicit-Blocked** account opens the app and receives explicit tracks on Row #1, or a listener in Germany sees 12 tracks whose regional streaming rights expired at midnight (throwing playback error popups on every tap).
- **Architectural Fix**: Never trust offline candidate generation or fallback caches to enforce policy invariants! Run a **stateless, deterministic Policy & Rights Gate as the very final step inside the Home Mixer** (using bitmask flags cached inside the L1/L2 Shared Entity Metadata Cache) across *every* primary, cold-start, and degraded fallback code path.

## 💡 Tips & Tricks

- **Architecture**: Store **compact entity URIs (`16 bytes`)** per user and hydrate display strings/artwork **post-ranking from an L1 In-Process + L2 Memcached shared entity tier**. When an artist updates an album cover or fixes a track title typo, updating **1 shared cache key** reflects across 250 million Home screens within 60 seconds instead of rewriting 250 million user rows!
- **ML Integrity**: Eliminate **train-serve skew** via **Serving-Time Feature Logging**: have the Home Mixer emit the *exact* feature tensor (`context + shelf_scores + recent_plays`) it just fed to ONNX directly to Kafka tagged with `request_id`, joining later with user stream/skip events on `request_id` rather than trying to guess what Redis held at `08:04:12.441` using offline SQL joins.
- **Bandwidth & Latency**: Paginate vertically (`above-the-fold first`) AND horizontally (`first 10 cards per shelf`). Hydrating 6 shelves × 10 cards (`60 items`, `~5.5 KB` Brotli) instead of 25 shelves × 30 cards (`750 items`, `~75 KB` Brotli) slashes backend cache fan-out by **`12.5×`** and paints mobile screens `3×` faster inside subway tunnels!
- **Context Isolation**: Isolate **"Ambient / Functional / Shared-Device" listening contexts** (e.g., 8 hours of *"White Noise Rain"*, *"Lo-Fi Study Beats"*, kids' soundtracks on a living-room Alexa speaker, or playlists marked *"Exclude from your taste profile"*) into context-gated buckets so sleep tracks never hijack daytime discovery shelves.
- **Metric Design**: Optimize ranking on **downstream satisfaction (`stream >= 30s`, full track/episode completion, playlist save, 7-day habit retention) minus regret (`skip < 10s`)** rather than raw click-through rate (`CTR`), which rewards sensational podcast thumbnails that listeners abandon after 8 seconds.

## ⚠️ Edge Cases & Gotchas

- **Duration Scale Distortion Between Songs and Podcasts**: A 3-minute pop song completed 100% yields `3 minutes` of listening; a 3-hour podcast abandoned 10% of the way through yields `18 minutes` of listening! If your neural ranker optimizes raw *"expected minutes streamed"*, mediocre 3-hour podcasts will completely wipe music shelves off the Home screen. Always score **normalized content-type utility / completion quantiles** or calibrate separate multi-task heads per media format.
- **Timezone Midnight Rollover Skew**: Using UTC `hour_of_day` instead of **listener-local `hour_of_day` + day-type (weekday vs local public holiday)** causes `"Morning Commute"` shelves generated on US-East servers to appear at `8:00 PM` dinner time in Tokyo! Always pass client local IANA timezone (`Asia/Tokyo`) in request headers.
- **L1 Cache Stampede on Pod Scale-Out**: When Kubernetes scales the Home Mixer from 150 pods to 300 pods during the `07:45 AM` ramp, 150 brand-new pods boot with **`0%` empty L1 in-process entity caches**, suddenly sending `100%` of `6,000,000 lookups/sec` straight to L2 Memcached! Pre-warm the top `10,000` global viral entities from a single compressed S3/Redis snapshot blob (`~20 MB`) during pod startup *before* joining the Envoy load-balancing pool.
- **Deduping Identical Items Across Competing Shelves**: Because 100 candidate shelves are generated by independent algorithms (*"Jump Back In"*, *"Heavy Rotation"*, *"Top Pop"*), the user's favorite current song often sits at Card #1 of **five different shelves**! Run a fast **cross-shelf entity deduplication pass** after ranking so the same album/podcast card doesn't repeat visually three rows in a row on the same screen.
- **Impression Logging Payload Overhead on Cellular Connections**: Firing an individual HTTPS POST beacon every time a commuter flicks past a shelf drains mobile radio batteries and floods edge proxies. Buffer viewport dwell impressions (`shelf_id`, `rank_index`, `dwell_ms`) on device and flush compressed micro-batches every `15–30 seconds` (or on app backgrounding) over the existing multiplexed HTTP/2 / QUIC connection.
- **Model Rollout Canary Skew (Interleaved vs Cohort A/B)**: Testing a new shelf ranker on `5%` of users requires ensuring the candidate pool itself isn't starved of exposure data for the new model's favorite shelves — allocate `1–2%` exploration propensity slots across cohorts so counterfactual offline evaluation stays statistically calibrated.

## 🧠 Spot the Architecture Flaw

A streaming startup serves **120,000 `GET /home` requests/sec** at morning peak across 200 stateless Python Home API pods. Their nightly Spark job writes **80 precomputed shelves per user** into Cassandra as a **fully hydrated JSON blob (`450 KB` per user)** containing full track titles, artist names, descriptions, and 4 image URLs per item.

On every `GET /home`:
1. The Python API reads the full `450 KB` JSON row from Cassandra (`LOCAL_QUORUM` = 2 replicas).
2. It parses all 80 shelves and calls a GPU Ranking microservice over gRPC with **`timeout = 600ms` and `max_retries = 3`**.
3. It serializes all 80 hydrated shelves (`450 KB` uncompressed JSON) back to the iOS/Android app, which shows a full-screen skeleton loader (hiding the bottom Mini-Player) until `GET /home` returns `200 OK`.

At `08:15 AM`, a noisy GPU model rollout pushes Ranker p95 latency to `620 ms`. Within 15 seconds, Cassandra NICs saturate, Python pods crash with `OutOfMemoryError`, GPU queues hit 100% timeout, and users cannot play downloaded offline songs. **Quantify the exact network/memory math behind this collapse and specify the 4 Principal fixes.**

<details>
<summary>Check your reasoning</summary>

1. **Cassandra & Cellular Bandwidth Bomb (`120,000 RPS × 450 KB = 54 GB/sec` / `432 Gbps` API Egress!)**:
   - Storing hydrated strings inside every user's row wastes `~30×` storage and pulls **`54 GB/sec` (`432 Gbps`)** across Cassandra coordinator NICs (even more with `LOCAL_QUORUM` digest/read traffic!) while forcing mobile commuters on congested 4G to download `450 KB` for 80 shelves when only 6 shelves are visible on screen!
2. **GPU Retry Amplification (`120,000 RPS × 4 attempts = 480,000 RPS`) + Python Pod RAM OOM**:
   - When Ranker p95 (`620 ms`) crosses `timeout = 600ms`, `max_retries = 3` multiplies Ranker traffic **$4\times$**, guaranteeing permanent GPU collapse.
   - Simultaneously, by Little's Law, holding requests open for up to `2.4 seconds` (`4 × 600ms`) means $120,000\text{ RPS} \times 2.4\text{ s} = \mathbf{288,000\text{ concurrent in-flight requests}}$ (`1,440` per Python pod!). Each parsed `450 KB` JSON object takes `~2–3 MB` of Python dict/string heap objects $\rightarrow 1,440 \times 2.5\text{ MB} = \mathbf{3.6\text{ GB}}$ per worker process, immediately OOM-killing all 200 Python pods!
3. **Playback Coupled to Home API**: Hiding the Mini-Player behind a synchronous `GET /home` skeleton screen breaks core audio playback whenever personalization falters.

**The 4 Principal Fixes**:
1. **Dehydrate User Candidate Rows**: Store only compact 16-byte entity IDs + scores (`~15 KB` Zstd Protobuf) in Cassandra (`30×` smaller, `< 1.8 GB/s` total cluster read).
2. **Above-the-Fold Pagination + L1/L2 Shared Hydration**: Hydrate only the **top 6–8 shelves (`~60 items`, `~5.5 KB` Brotli)** post-ranking from a pre-warmed **L1 In-Process LRU + L2 Memcached** shared entity cache.
3. **Zero-Retry Circuit-Broken ML Deadline**: Set Ranker `deadline = 40ms`, **`max_retries = 0`**, and an automatic circuit breaker that instantly falls back to precomputed shelf scores on timeout.
4. **Client Bulkhead & `Stale-While-Revalidate`**: Mount the Mini-Player, local playback queue, and last cached Home snapshot from on-device storage in `< 30 ms` on launch without blocking on `GET /home`.

</details>

### Graceful Degradation Ladder (Zero-Spinner Guarantee)

| Degraded Dependency | Trigger Threshold | Automatic Fallback Behavior | Listener Impact |
| :--- | :--- | :--- | :--- |
| **Real-Time ML Ranker Slow / Down** | gRPC `> 40ms` or circuit open (`> 5%` err) | Sort Bigtable candidate shelves by precomputed offline affinity score + heuristic time-of-day boost | **Near-zero** (slightly less contextual ordering; `< 45 ms` fast response) |
| **Real-Time Session Store Unavailable** | Redis/Bigtable session read `> 20ms` | Run ML Ranker using user long-term embedding + device/time-of-day context features only | **Minimal** (misses plays from last 10 minutes; full personal taste preserved) |
| **Candidate Store Regional Outage** | Candidate Bigtable `> 30ms` / `5xx` | Client renders **on-device persisted SWR Home snapshot** + regional market popular shelves (filtered by Policy Gate!) | **Low** (familiar shelves load instantly; playback & search 100% unaffected) |
| **Total Backend / Subway Offline** | `0` bars cellular connectivity | Mobile shell boots local **Mini-Player + Downloaded Library + last cached Home cards** in `< 30 ms` | **Zero playback interruption** on queued/downloaded audio |

### Production Checklist for Personalized Feeds at Scale

- **Dehydrated Storage**: Keep per-user candidate rows compact (`<= 20 KB` of entity IDs + scores); hydrate titles and artwork post-ranking through an L1 in-process + L2 Memcached shared entity cache.
- **Event-Time Integrity**: Separate `client_played_at` from `server_ingested_at` and deduplicate on deterministic `event_id` so offline reconnect bursts never pollute live mood vectors or double-count royalties.
- **Zero-Retry ML Deadlines**: Configure `max_retries = 0` and strict `40 ms` circuit-broken budgets on synchronous neural rankers, and throttle background batch writes whenever foreground DB read p99 rises.
- **Debiased Training Loop**: Log serving-time feature tensors directly from the Mixer (`request_id`) and require confirmed client viewport impressions (`dwell >= 500ms`) before assigning negative training labels.
- **Final Policy Enforcement**: Execute explicit-content and regional licensing filters *after* every primary, cold-start, and fallback ranking branch.

**Related lessons** · [Event sourcing](/architecture/14-event-sourcing) · [Circuit breakers and graceful degradation](/architecture/45-circuit-breakers-and-graceful-degradation) · [Ordering and late events](/architecture/41-ordering-and-late-events) · [Instagram Explore and ranking](/architecture/69-instagram-explore-and-ranking)
