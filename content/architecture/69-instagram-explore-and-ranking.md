---
title: "Instagram Explore and ranking"
description: "Reduce candidate volume before expensive scoring."
section: "Case studies"
tags: ["case studies", "candidate retrieval", "lightweight rank", "detailed rank", "diversity pass"]
---

# Instagram Explore and ranking

## Published engineering account

Meta describes Instagram Explore as a staged recommendation system using retrieval, multiple ranking steps, caching and precomputation.

[Read the engineering source](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/)

## Independent design exercise

When a user opens an Explore or "For You" discovery grid, they expect 25 hyper-relevant photos and Reels rendered in **under `200 milliseconds`**—selected not from the 300 friends they explicitly follow, but from an eligible global corpus of **hundreds of millions of public posts** changing every second. If an engineer tries to run a deep multi-task neural ranking model (`50 microseconds` per candidate item on a GPU/CPU accelerator) directly across just 10 million eligible posts for a single request, scoring that one user's grid would consume **`500 seconds` (8.3 minutes) of serial compute**! At 150,000 Explore requests/second, you would need more GPUs than exist on Earth.

A Principal Architect solves personalized discovery using a **Multi-Stage Funnel (Retrieval $\rightarrow$ Lightweight Pre-Ranking $\rightarrow$ Heavy Multi-Task Ranking $\rightarrow$ Policy & Diversity Re-Ranking)** paired with **Two-Tower Embedding ANN indexes** and **real-time session feature streaming**:
1. **Asymmetric Compute Allocation**: Spend `<0.01 microseconds` per item at the retrieval layer (narrowing `100,000,000` items down to `2,000` candidates via cached inverted lists and vector similarity), `2 microseconds` per item in a lightweight distilled ranker (`2,000` $\rightarrow$ `150` items), and reserve your expensive `150-microsecond` cross-feature deep neural ranker strictly for the final `150` survivors!
2. **Recall-First vs. Precision-Later Separation**: Early retrieval optimizes purely for **Recall** (never dropping the gems a user would love) and **Exploration** (injecting fresh unranked creator content to beat cold-start bias), while late stages optimize **Multi-Objective Value** (`P(like)`, `P(share)`, `P(watch > 80%)` minus `P(hide / report / clickbait)`), author diversity, and hard trust-and-safety integrity gates.

The following flow and figures are illustrative.

::request-flow{notes="Collect plausible items from several interest sources.|Discard weak matches cheaply before expensive scoring.|Spend more computation on the smaller candidate set.|Reduce repetition and remove ineligible items before display." actions="Retrieve,Score,Mix,Explore,Blend" fork="2" branch="Fresh items" reason="Reserve exploration slots" steps="Candidate retrieval/Lightweight rank/Detailed rank/Diversity pass"}
::

::scale-bars{title="Explore funnel survivors by stage" bars="Retrieval survivors,0.0025,2500 of 100M eligible items|After dedup,60,1500 unique unseen candidates|Pre-ranker survivors,10,150 items for the heavy ranker|Heavy ranker survivors,33.3,50 items to the diversity pass"}
::

Quick thought experiment: Your ML team trains a brilliant new Heavy Stage-3 Transformer ranker that improves offline NDCG accuracy by **+8%**, yet in live A/B testing users still never see newly trending niche hobbies (like bouldering or espresso dialing) they started watching 3 minutes ago. Why did upgrading the final model produce zero discovery improvement?

<details>
<summary>Check your reasoning</summary>

**A late-stage ranker has zero power to resurrect an item dropped at Stage 1 Candidate Retrieval ("the Retrieval Ceiling").** If your Stage-1 Two-Tower user embedding or interest-cluster cache only recomputes every 24 hours in a nightly Spark batch job, Stage 1 retrieves 2,000 cooking and dog videos from *yesterday's* profile and **0 bouldering videos**. No matter how smart Stage 3 is, $100\% \times 0 = 0$. Real-time discovery requires **in-session seed retrieval** (fetching precomputed item-to-item nearest neighbors for the last 5–10 posts the user engaged with *seconds* ago via a streaming feature store!).

</details>

## Production Topology & Component Wiring

A sub-200ms planetary recommendation serving pipeline coordinates **parallel candidate generators, bloom-filter deduplication, low-latency feature stores, batched neural inference, and deterministic policy blending**:

1. **Explore Aggregator / Orchestrator (`180 ms` Total End-to-End SLA Budget)**:
   - **Wiring**: Mobile Client → Edge Envoy → **Stateless Explore Orchestrator** (fan-out coordinator enforcing strict per-stage deadlines and graceful fallback budgets).
   - First hop (`<8 ms`): Reads the user's **Real-Time Session Context** (last 50 interacted `media_id`s, short-term topic embeddings, language/locale, and a compact **Roaring Bitmap / Bloom Filter** of recently seen `media_id`s over the past 14 days) from a sharded **Redis / Memcached (`EVCache / TAO`)** cluster.
2. **Stage 1 — Multi-Source Parallel Candidate Retrieval (`100M+` $\rightarrow$ `~2,500` items in `<25 ms`)**:
   - The Orchestrator fans out concurrently across **4–6 orthogonal candidate generators** (so no single model monopolizes discovery):
     - **Two-Tower ANN Vector Search** (**FAISS / HNSW / ScaNN** sharded in RAM): Dot-product lookup between the user's live query tower vector (`128d FP16/INT8`) and pre-indexed item vectors (`top 800 items`).
     - **Real-Time Item-to-Item Co-Engagement Cache** (precomputed collaborative filtering lists in Redis/RocksDB keyed by `seed_media_id` from the user's last 10 likes/watches: `10 seeds * 100 neighbors = 1,000 items`).
     - **Topic / Interest Cluster & Geo-Trending Lists** (`top 400 items`).
     - **Dedicated Fresh / Cold-Start Exploration Pool** (`200–300` newly uploaded quality-checked posts via Thompson Sampling / Upper Confidence Bound bandit slots so brand-new creators earn initial impressions!).
   - **Seen-Item & Blocklist Deduplication**: Merges `~2,500` IDs, immediately stripping already-seen IDs (via user Bloom Filter) and blocked/muted authors, passing **`~1,500` unique unseen candidates** forward.
3. **Stage 2 — Lightweight Distilled Pre-Ranker (`1,500` $\rightarrow$ `150` items in `<20 ms`)**:
   - Uses cached compact features (quantized embeddings + basic popularity counters stored inline in the Stage-2 index) scored by a fast **Two-Layer MLP / GBDT / Dot-Product with Cross-Terms** on CPU without fetching heavy cross-features over the network.
4. **Stage 3 — Feature Hydration + Heavy Multi-Task Neural Ranker (`150` $\rightarrow$ `50` items in `<45 ms`)**:
   - Fetches rich real-time user-author-item cross features (e.g., *"how many times did this user finish Reels from this specific creator or audio track in the last 30 minutes?"*) from a low-latency **Online Feature Store (RocksDB / Aerospike / Redis)** connected to a **Kafka + Flink** streaming aggregation pipeline (`<3s` event-to-feature freshness).
   - Dispatches the `150` hydrated feature tensors in dynamic micro-batches to **GPU / Custom ASIC Inference Servers (Triton / TorchServe FP8/FP16)** predicting multiple heads (`P_like`, `P_comment`, `P_share`, `P_completion`, `P_negative_feedback`), combined via a tunable value formula: $\text{Score} = \sum w_i P_i - w_{\text{neg}} P_{\text{neg}}$.
5. **Stage 4 — Policy Integrity Gate, Diversity Pass & Page Cache (`<15 ms`)**:
   - **Real-Time Policy Check**: Verifies against authoritative metadata cache that none of the top 50 posts were deleted, made private, or flagged borderline/NSFW in the last second!
   - **MMR / Sliding-Window Diversity & Exploration Blending**: Prevents showing 6 gym videos or 3 posts by the same creator adjacent in the grid (`max 1 post per author per page`, topic-similarity penalty across adjacent slots, and guaranteed `5–10%` reserved exploration slots), caching remaining ranked items (`items 26–50`) in Redis for `120s` so `Page 2` scroll loads in `<15 ms` at zero GPU cost!

### Offline-to-Online Feedback Loop (Streaming Freshness Architecture)

A static recommendation funnel decays within hours on fast-moving cultural trends. Production discovery pairs the synchronous `<180 ms` serving funnel above with a continuous **`<5-second` streaming feedback loop**:

- **Client Viewport & Engagement Stream**: Mobile apps batch viewport impressions (`visible_ms`), completions, saves, shares, and `"Not Interested"` taps into **Apache Kafka**.
- **Real-Time Session & Counter Aggregation (`Apache Flink`)**: Flink jobs update both the user's **In-Session Interest Vector** (last `15` engaged item embeddings averaged with exponential time decay) and item-level **Velocity Counters** (`completion_ratio_15m`, `share_velocity_1h`) inside the **Online Feature Store** within `2–5 seconds` of user interaction.
- **Incremental ANN Delta Indexing**: Newly uploaded posts passing automated vision/audio integrity checks enter the **Fresh Bandit Pool** within `30 seconds` and stream into real-time **FAISS / HNSW delta memory segments** every `5 minutes`—allowing a breaking sports highlight or trending meme to reach millions of relevant Explore grids within minutes of upload!

## Technology Choices & Critical Parameters

Serving hundreds of thousands of ML ranking funnels per second without tail-latency blowups depends on exact vector index, feature store, batching, and cache parameters:

| Funnel Stage | Production Technology | Critical Operational Parameters | Failure Cliff When Misconfigured |
| :--- | :--- | :--- | :--- |
| **ANN Vector Retrieval** | Sharded FAISS / HNSW (`IVF-PQ` or `HNSW` INT8) | Embedding dim `128d`; HNSW `efSearch = 64–96`; index rebuild/delta-stream cadence `every 5–15 min`; stage timeout `25ms` (partial-shard return allowed!). | Waiting synchronously for 100% of shards without a `25ms` hedged/partial timeout lets 1 GC-stalled ANN shard spike global Explore `p99` latency above `800ms`. |
| **Seen-State Deduplication** | Per-User Bloom Filter + Sliding Ring Buffer in Redis | Capacity `50,000 seen items` (`14-day window`) at `1% false-positive rate` (`~60 KB/user`); explicit recent `500-item` exact ID ring buffer. | Using an oversized SQL `WHERE media_id NOT IN (...)` or unbounded Redis `SET` per user consumes `4+ MB/user` (`4 TB RAM` per million active sessions) and saturates network serialization! |
| **Streaming Feature Store** | Kafka + Apache Flink → Sharded RocksDB / Redis | Sliding window counters (`5m`, `1h`, `24h`, `7d`); bulk `MGET` batch limit `150 keys/shard`; feature read timeout `12ms` (fallback to default imputation vector on miss). | Fetching 1,500 full feature vectors *before* Stage-2 pre-ranking creates **`10x` network fan-out amplification** (`225M key reads/s` at 150k RPS), melting the feature store NICs! |
| **Heavy GPU Inference** | NVIDIA L4 / L40S / Custom ASIC + Dynamic Batching | `FP16 / FP8` precision; dynamic batch window `max_queue_delay = 2ms`, target batch `512–1,024 candidate rows` across concurrent user requests. | Running GPU inference 1 user request (`150 rows`) at a time without cross-request dynamic batching leaves GPU Tensor Cores at `<12%` utilization, multiplying GPU fleet cost by `6x`! |

Three architectural design patterns separate world-class discovery funnels from fragile academic ML prototypes:

1. **Decoupled Two-Tower Embeddings vs. Cross-Attention Interaction**:
   - Why can't Stage 1 use cross-features like *"User X's historical completion rate on Creator Y"*? Because evaluating a neural network across `200,000,000` items at request time is impossible!
   - Instead, Stage 1 uses a **Two-Tower Architecture**: the **Item Tower** precomputes each post's `128d` vector asynchronously upon upload/update and indexes it in **FAISS / HNSW**; at request time, only the **User Query Tower** runs *once* (`<2 ms`) to produce 1 `128d` user vector, turning `200M`-item neural scoring into a `<10 ms` Approximate Nearest Neighbor dot-product lookup! Cross-features wait strictly until Stage 3 (`150` items).
2. **Knowledge Distillation Between Stage 3 and Stage 2**:
   - If Stage 2 (lightweight pre-ranker) optimizes simple click-rate while Stage 3 (heavy multi-task ranker) optimizes long-term satisfied watch-time + shares, Stage 2 will accidentally **prune away thoughtful tutorials** before Stage 3 ever sees them ("funnel objective misalignment")!
   - Production teams train Stage 2 via **online teacher-student distillation** directly on Stage 3's final value scores so the cheap `1.5 µs` Stage-2 model preserves the exact top-150 ranking order of its expensive `80 µs` teacher!
3. **User-Context Prefix Factorization on GPU Tensor Batches**:
   - Inside Stage 3, all `150` candidates for User A share the exact same `2 KB` **User Dense + Sparse History Embedding**. Computing the User sub-network **once per request** and broadcasting/crossing its hidden representation across the `150` item tensors cuts Stage-3 FLOPs and memory bandwidth by **`40–55%`**!

## Capacity & Sizing Math

Let us size an Explore recommendation system serving **100,000 peak user grid requests/second** against an active eligible corpus of **200,000,000 public posts**:

| Funnel Stage / Store | Volume per Request | Latency Budget | Global Fleet Sizing (`100,000` Peak RPS) |
| :--- | :--- | :--- | :--- |
| **Page-2+ Redis Continuation Cache** | `45%` of grid scrolls hit cached `items 26–50` | `< 6 ms` | Cuts downstream ranking passes from `100k` to **`55,000` passes/s** |
| **Stage 1: Parallel Retrieval + Bloom Dedup** | `200,000,000` corpus $\rightarrow$ **`1,500` unseen IDs** | `25 ms` hedged | `33.6 GB` INT8 ANN index (`4` shards $\times$ `12` RAM replicas/AZ) |
| **Stage 2: Inline Lightweight Pre-Ranker** | `1,500` $\rightarrow$ **`150` survivors** (`1.5 µs`/item SIMD) | `18 ms` | Stateless CPU SIMD inside index/aggregator tier (`2.25 ms` CPU/req) |
| **Stage 3: Feature Hydration + Heavy GPU** | **`150` items** (`8.25M` candidate rows/s global) | `45 ms` (`2ms` batch) | **`54` Inference GPUs** (`38` active @ `220k` rows/s/GPU + `1.4x` HA margin) |
| **Stage 4: Policy Gate + MMR Diversity** | `150` $\rightarrow$ `50` (`25` served + `25` cached `120s`) | `15 ms` | Authoritative `TAO/Redis` visibility check + sliding-window MMR |
| **14-Day Seen-History Bloom Filters** | `60 KB/user` (`50k` items @ `1%` FPR) | `< 5 ms` | `10M` hot active users = **`1.56 TB` Redis Cluster** (`26 x 64 GB` nodes) |

Trace the three foundational math proofs behind those numbers:

1. **Compute Savings Proof: Naive Single-Stage vs. 3-Stage Funnel**:
   - **Naive Heavy-Model-Only** (even on a pre-filtered `1,000,000`-post pool at `80 µs` GPU compute/item): `100,000 RPS * 1,000,000 * 80 µs` = **`8,000,000,000 GPU-seconds/second`** (physically impossible!).
   - **Staged Funnel Compute Budget**:
     - Because each ranked pass produces `50` items (serving `25` on Page 1 and caching `25` in Redis for `120s` so `45%` of pagination scrolls hit cache), live Stage-3 ranking RPS drops from `100,000` to **`55,000` passes/second**.
     - Stage 2 trims `1,500` retrieved items down to **`150` items** using inline quantized features (`2.25 ms` CPU).
     - Total Stage-3 GPU candidate rows/second: `55,000 * 150` = **`8,250,000 rows/second`**.
     - With `FP16` cross-request dynamic batching (`2 ms` batch window, `512–1,024` rows/batch), a single modern inference GPU scores **`220,000 candidate rows/second`**.
     - **Required Inference GPUs**: $\lceil 8,250,000 \div 220,000 \rceil = \mathbf{38 \text{ GPUs}}$ active (**`54 GPUs`** provisioned across 3 AZs for `N-1` AZ failover and evening surges)!
2. **ANN Vector Index Memory Sizing (`200,000,000` Eligible Items)**:
   - `128-dim` item embeddings quantized to **`INT8` (`128 bytes`)** + `32 bytes` HNSW/IVF graph links + `8-byte` `media_id` & filter metadata = **`168 bytes / item`**.
   - Full `200M`-item semantic index: `200,000,000 * 168 B` = **`33.6 GB` total**!
   - Partitioned across **4 shards (`~8.4 GB/shard`)** replicated across `12` read nodes per AZ (`16 GB RAM` instances), the entire `200M`-item corpus resides in pure RAM with `<10 ms` `p99` lookup latency.
3. **Seen-History Bloom Filter RAM Sizing**:
   - `60 KB` per active user's rolling 14-day Bloom Filter (`50,000` items @ `1%` false-positive rate):
   - Keeping **10,000,000 hot active sessions** in Redis RAM (`cold users` swapped to NVMe Aerospike/RocksDB): `10,000,000 * 60 KB = 600 GB` raw $\times 1.3$ allocator overhead $\times 2$ (`primary + replica`) = **`1.56 TB` Redis Cluster** (`26 x 64 GB` nodes).

## Failure Modes: What Happens When You Skip This

1. **Policy / Privacy Deletion Lag in Cached ANN Index → Serving Deleted or Private Content**
   - **Trigger**: A creator switches their account from `Public` to `Private` (or Trust & Safety removes a policy-violating video) at `12:00:05`, while the Stage-1 HNSW vector index and co-engagement lists rebuild on a 15-minute cadence.
   - **Exact Cascade**: For the next 14 minutes, hundreds of thousands of strangers receive a private or banned post in their Explore grid—creating severe privacy leaks, compliance fines, or broken `404` tiles.
   - **Architectural Fix**: **Never trust retrieval indexes for authoritative visibility.** Execute a mandatory **Stage-4 Point-Lookup Visibility & Policy Gate** against the strongly invalidated authoritative media-metadata cache (`TAO / Redis`, invalidated in `<200 ms` via CDC on privacy/delete mutations) across the final 50 items right before returning the response.

2. **Popularity Feedback Loop & Cold-Start Starvation → Stale Echo Chamber**
   - **Trigger**: Stage 1 retrieves exclusively by historical engagement count and collaborative filtering (`co-likes`), with zero dedicated fresh-content exploration quota.
   - **Exact Cascade**: Yesterday's viral posts capture `99%` of impressions, compounding engagement edges while newly uploaded creator videos receive zero impressions and starve permanently. Users churn from repetitive grids and emerging creators abandon the platform.
   - **Architectural Fix**: Reserve a hard **Exploration Budget (`5–10%` of grid slots)** fed by a dedicated **Fresh Content Bandit Pool** (Thompson Sampling / UCB seeded by vision/audio content embeddings, graduating high-completion items into the main ANN index within minutes via Flink streaming counters).

3. **Feature Store Tail-Latency Stall Causing Training-Serving Skew (Silent Engagement Collapse)**
   - **Trigger**: During peak evening traffic, a hot shard in the Online Feature Store crosses its `12 ms` timeout and drops `30%` of real-time watch-completion features. The Orchestrator catches the timeout and substitutes `0.0` so requests still return `HTTP 200 OK` in `160 ms` (zero HTTP error alerts!).
   - **Exact Cascade**: Because the Stage-3 neural network learned during offline training that `completion_rate = 0.0` means *"1,000 viewers watched 0 seconds and hated this video"* rather than *"feature lookup timed out"*, affected candidates receive crushed scores. User watch time plummets `25%` silently while SRE HTTP-200 dashboards remain completely green!
   - **Architectural Fix**: Train models with explicit **missing-feature indicator masks** (`is_feature_present = 0/1`) and learned default imputations, log real-time feature hydration rates per feature family, and page on-call whenever **feature coverage drops below `98.5%`**.

4. **Clickbait / Outrage Optimization Without Negative-Signal Downweighting**
   - **Trigger**: Ranking value formula maximizes `P(click) + P(comment)` without subtracting rapid bounces (`watch < 3s`), `"Not Interested"` hides, or user reports.
   - **Exact Cascade**: Misleading thumbnails and divisive rage-bait dominate Stage 3 because angry users click and argue in comments—spiking Day-1 clicks while tanking 30-day retention and advertiser safety.
   - **Architectural Fix**: Score candidates using **satisfaction-weighted multi-task heads** (rewarding full completions, saves, and direct shares while applying heavy negative weights `- w_bounce * P(watch < 3s) - w_hide * P(hide/report)`).

## 💡 Tips & Tricks

- **Latency**: Enforce **hedged timeouts and partial-result degradation** at every stage. If 1 of 6 candidate retrieval sources (say, one slow ANN vector shard) exceeds its `25 ms` deadline, proceed immediately with the `1,700` candidates already returned by Item-to-Item, Topic Lists, and Trending sources rather than failing or breaching the `200 ms` UX SLA!
- **Performance**: Log **exact online feature values at serving time** (via sampled Kafka request-feature join streams) to build your offline training datasets! Recomputing historical features days later from data-warehouse snapshots introduces **time-travel leakage and training-serving skew** that destroys live A/B performance.
- **Cost**: Cache ranked **continuation pages (`items 26–75`)** keyed by `(user_id, explore_session_id)` with a `120–180s` TTL. Users scrolling rapidly down a 3-column photo/Reel grid trigger 2–4 pagination requests in 20 seconds; serving Pages 2 and 3 from Redis cuts GPU inference and feature-store traffic by **45–65%** while keeping Page 4+ freshly re-ranked with their latest clicks!
- **Sizing**: Quantize Stage-1 Two-Tower embeddings from `FP32` (`512 bytes` for `128d`) to **`INT8` or Product Quantization (`PQ`, `64–128 bytes`)** with asymmetric float query scoring. You shrink RAM cluster size by **`4x`** and increase CPU L3 cache vector scan throughput by `3x` with `<0.4%` recall loss after Stage-2 re-scoring!
- **Operations**: Measure **Stage-1 $\rightarrow$ Stage-2 $\rightarrow$ Stage-3 Funnel Recall** offline daily using brute-force exact Stage-3 scoring on a `0.1%` random sample of traffic. If your `1,500` Stage-1 candidates only contain `35%` of the true top-25 items that Stage 3 *would* have picked from the full `200M` corpus, invest engineering effort in Stage-1 retrieval diversity—not deeper Stage-3 neural layers!
- **Safety**: Isolate experimental candidate generators and new Stage-3 neural checkpoints behind **per-request CPU/GPU latency circuit breakers** with automatic fallback to the lightweight Stage-2 distilled order so a bad ONNX/TensorRT model push degrades ranking precision gracefully by `2%` rather than returning blank Explore grids!

## ⚠️ Edge Cases & Gotchas

- **Bloom Filter Saturation False-Positive Trap**: If a heavy power user scrolls through **120,000 Explore posts** in two weeks on a fixed `60 KB` Bloom Filter sized for `50,000` items, the false-positive rate shoots from `1%` toward **`40%+`**—silently filtering out nearly half of brand-new unseen hits! Monitor bit-density fill ratio (`>55% bits set`) and rotate **time-bucketed rolling Bloom Filters** (e.g., seven `2-day` slices OR-checked together, expiring the oldest slice cleanly).
- **Author & Audio-Track Clumping Without Sliding-Window MMR**: Pure pointwise neural scoring frequently assigns top scores `0.94, 0.93, 0.92, 0.91` to four near-identical dance Reels using the exact same trending 15-second audio clip! Pointwise models score each item in isolation; always run a deterministic **listwise Diversity / Maximal Marginal Relevance (MMR) pass** enforcing spacing rules across `author_id`, `audio_track_id`, and visual embedding cosine similarity (`cos_sim < 0.88` within any 6-tile window).
- **Impression Logging vs. Viewport Visibility Bias**: Returning 25 items in a JSON API payload does *not* mean the user saw all 25! If you mark all 25 items as `"seen"` in the deduplication Bloom Filter (and log negative training labels `"ignored"`) on API response when the user only scrolled down to item #6 before closing the app, you waste 19 top recommendations and poison training data with false negatives! Only update the Seen Bloom Filter and negative training labels from **client viewport-impression beacons** (`>= 50%` pixels visible for `>= 250ms`).
- **Position & Duration Bias in Watch-Time Labels**: A 60-second video naturally accumulates longer raw watch seconds than a crisp 7-second visual gag, and tile `(row=0, col=0)` gets `2.5x` higher tap rate purely from thumb ergonomics. Train Stage-3 models with **position-bias debiasing towers** (feeding `grid_position` during training and zeroing/fixing `position = 0` at inference) and score **duration-normalized completion quantiles** rather than raw watch seconds!
- **Hot-Celebrity Feature Key Skew**: When a global pop star posts a new Reel, that single `author_id` and `media_id` appears in the top-150 candidate list of **40% of concurrent requests** (`60,000 reads/second` hitting one single Redis/RocksDB shard!). Add a tiny **in-process L1 LRU cache (`TTL = 2–5 seconds`, `10,000` hottest item/author keys)** inside every Explore Orchestrator pod to absorb hot-item feature reads locally before touching the network!

## 🧠 Spot the Architecture Flaw

A short-video social app scaling to **40,000 Explore feed requests/second** redesigns its recommender pipeline:
1. Stage 1 queries a 50-million-video HNSW index and retrieves **`4,000` candidate `video_id`s** per request (`18 ms`).
2. Next, the Orchestrator immediately calls a **12-node Redis Feature Cluster** via batched `MGET` to hydrate full `2.5 KB` user-item/video feature blobs for **all `4,000` candidates** before passing them to Stage-2 (`CPU GBDT`) and Stage-3 (`GPU Deep Ranker`).
3. Every single `video_id` returned in the 30-item API response is **immediately inserted into the user's seen-filter in Redis during the HTTP response handler** before sending JSON back to the mobile app.

Calculate the exact network collapse in Step 2 and explain the silent recommendation quality bug in Step 3.

<details>
<summary>Check your reasoning</summary>

**Bug 1 — Catastrophic Feature-Store Network Bandwidth Explosion (`400 GB/s` / `3.2 Tb/s`!)**:
Hydrating `2.5 KB` feature blobs for all **`4,000` Stage-1 candidates** across **`40,000 RPS`** demands:
- Key lookups/s: $40,000 \times 4,000 = \mathbf{160,000,000 \text{ feature reads/second}}$ (`13.3M reads/s` per Redis node—$15\times$ beyond single-node Redis capacity!).
- Outbound network bandwidth: $160,000,000 \times 2.5 \text{ KB} = \mathbf{400 \text{ GB/s}}$ (**`3,200 Gb/s` = `3.2 Terabits/second`!**) across just 12 Redis nodes (`266 Gb/s per node`!), saturating `25 Gb/s` NICs by over **$10\times$** immediately!
- *Fix*: Keep Stage-2 pre-ranking features ultra-compact (`~64 bytes` stored inline with the retrieval/pre-rank index shards) + add an **in-pod L1 3-second hot-item cache**, trimming `4,000` $\rightarrow$ **`120` survivors** locally *before* calling the network Feature Store (cutting network hydration volume by **$33\times$** down to `<12 GB/s`, easily served by the cluster!).

**Bug 2 — Server-Side Premature Seen-Marking Wastes 70%+ of Top Picks & Corrupts ML Training**:
Marking all 30 returned items `"seen"` on API response means whenever a user opens the app, watches 2 videos, and locks their phone, **items #3 through #30 (your highest-ranked unseen gems!) are permanently burned in the user's Seen Filter without ever entering their screen**—and if used for training logs, get mislabeled as skipped/negative impressions!
- *Fix*: Keep short `30-second` in-flight pagination suppression server-side, and commit permanent Seen-Bloom-Filter entries + ML impression training labels strictly from **client-side viewport visibility events**.

</details>

**Related lesson** · [Kafka vs RabbitMQ](/architecture/34-kafka-vs-rabbitmq)
