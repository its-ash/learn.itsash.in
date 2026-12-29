---
title: "Airbnb and map search"
description: "Adapt ranking to the way results are displayed."
section: "Case studies"
tags: ["case studies", "viewport", "spatial candidates", "ranking", "visible pins"]
---

# Airbnb and map search

When a traveler searches a city in a vertical list, rank #1 receives the lion's share of visual attention while rank #20 sits out of sight below the fold. On an interactive map, that top-to-bottom attention hierarchy disappears completely. A guest panning across central Paris sees 35 to 50 price pills scattered across neighborhoods simultaneously, and human vision jumps straight to geographic clusters, riverfronts, and transit corridors rather than scanning an ordered list.

If you reuse a standard list-ranking pipeline for map search, two failures surface immediately:
- The 40 highest-scoring listings pile onto three tourist blocks near the Eiffel Tower, causing their price pins to collide and obscure one another so only 8 or 9 pills remain readable.
- Quiet, high-converting outer neighborhoods look completely sold out on screen even though hundreds of available homes sit inside the visible bounding box.

A naive backend executes a bounding-box latitude and longitude range query directly against a relational database, pulls every matching home into an application server, scores all of them with a neural ranking model, and ships 400 raw pins to the browser so client script can hide overlaps.

Under a peak load of 15,000 map pans and zooms per second—where a single finger drag fires three to five rapid viewport requests—the relational database saturates on spatial scans, neural inference blows past a 250 ms latency budget, and out-of-order network responses overwrite the user's current zoom level with stale pins from two seconds ago.

### Naive pipeline at 15000 pans-s

A Principal Architect designs map search around **hierarchical spatial candidate pruning, two-stage viewport-calibrated ranking, screen-space collision suppression, and monotonic client request generations**. You separate fast geospatial retrieval from heavy machine-learning inference, partition the visible screen into pixel collision cells so dense districts cannot monopolize the map, and treat search-index calendar availability as a high-speed hint verified transactionally at checkout.

[Read the published Airbnb engineering account](https://airbnb.tech/ai-ml/improving-search-ranking-for-maps/)

### Quick Thought Experiment

Suppose your ranking model scores 4,000 candidate homes inside a user's map viewport and returns the top 40 sorted strictly by booking probability. Can the #2 highest-ranked home in the entire city still receive zero impressions and zero clicks?

<details>
<summary>Check your reasoning</summary>

Yes. If Listing #2 sits 30 meters away from Listing #1 on a zoomed-out city map, Listing #1's `"$245"` rectangular price pill physically covers Listing #2's coordinates in screen-pixel space. Either the rendering engine suppresses Listing #2 to prevent illegible overlapping text, or the pill sits buried underneath Listing #1's z-index. Map search quality must optimize the **joint utility of the final rendered non-overlapping pin set**, never an isolated one-dimensional sorted list.

</details>

::request-flow{notes="Capture the current map bounds and a request generation.|Filter by visible area before running expensive ranking.|Limit collisions between pins competing for screen space.|Discard responses to an outdated pan or zoom." actions="Filter,Rank,Display,Rank" fork="2" branch="List results" reason="Rank for a different layout" steps="Viewport/Spatial candidates/Ranking/Visible pins"}
::

::scale-bars{title="Ch77 viewport pipeline headroom" bars="Spatial scan latency budget,64,16 ms of 25 ms|Neural ranker tail latency,88,220 ms of 250 ms cap|Readability budget at 40 pins,22,8 of 40 pins stay visible"}
::

## Production Topology & Component Wiring

Every map drag traverses five specialized tiers designed so neither spatial filtering nor neural scoring becomes a cluster-wide bottleneck:

### 1. Client Viewport Controller & Edge Proxy
**Path**: Browser or Mobile App → Cloudflare Anycast Edge → Envoy L7 Reverse Proxy.

- As the traveler drags or pinch-zooms, the client debounces continuous touch frames by **120 ms** so mid-gesture intermediate frames do not flood origin servers.
- Every dispatched request attaches a monotonically increasing **request generation integer** per tab session alongside the viewport bounding box (northeast and southwest coordinates), screen pixel dimensions, zoom level, check-in and check-out dates, and guest count.
- Envoy terminates TLS 1.3 at the regional edge, enforces per-IP and per-device token-bucket rate limits against automated scrapers, and multiplexes requests over persistent HTTP/2 upstream connection pools to the Search Aggregator fleet.

### 2. Search Aggregator & Geo-Partitioned Index Pool
**Path**: Stateless Search Aggregator Service → Geo-Partitioned Lucene / OpenSearch Shards.

- The Search Aggregator translates the raw bounding box into discrete hierarchical spatial cells (Uber H3 hexagons or Google S2 cells matched dynamically to the client's current zoom level) and fans out in parallel across touched Lucene shards.
- Each Lucene shard keeps its entire inverted index pinned in Linux OS page cache, storing property amenities, H3 cell prefix tokens, static listing quality priors, and precomputed 365-day availability bitmaps.
- Using a lightweight Stage-1 linear quality score, each shard evaluates at most **2,000 pre-sorted documents** (`terminate_after` early scan cap) and returns the top **300 to 400 candidate listing IDs** with coordinates in under **25 ms**.

### 3. Real-Time Feature Store & Two-Stage Neural Ranker
**Path**: Search Aggregator → In-AZ Redis Cluster + C++ ONNX / TensorRT Inference Fleet.

- Running a deep neural network across 4,000 raw spatial matches per pan would shatter tail latency budgets. Instead, Stage 1 merges shard candidates down to the top **300** homes globally.
- The aggregator fetches dynamic nightly pricing, host response metrics, and personalized guest-affinity vectors from an Availability-Zone-local Redis Cluster via a single pipelined multi-get batch.
- It then dispatches one batched gRPC request to C++ TensorRT or ONNX Runtime workers executing a **map-calibrated booking probability model**.
- Whereas list rankers apply steep position-bias discounts from rank 1 to rank 20, the map model is trained on uniform-attention spatial impression logs—predicting booking conversion conditioned on pin coordinates, neighborhood price contrast, and zoom scale.

### 4. Screen-Space De-Cluttering & Pin Diversity Selector
**Path**: In-Memory Post-Ranking Stage inside Search Aggregator.

- Before serializing the response, the aggregator projects candidate latitude and longitude coordinates into `(x, y)` screen pixels matching the traveler's exact viewport width and height.
- It overlays a two-dimensional spatial collision grid sized to actual rendered price-pill rectangles (for example, `62 × 30` pixel bounding boxes for `"$240"` pills, widened dynamically for multi-digit currencies).
- Walking down the Stage-2 ranked list, it greedily places primary price pills while suppressing lower-ranked neighbors whose rectangles overlap an already-placed pin by more than **15%**, and promotes roughly **60 secondary non-colliding mini-dot markers** across outer viewport sub-regions so peripheral districts retain clickable coverage.

### 5. Authoritative Calendar & Transactional Booking Pipeline
**Path**: Sharded Vitess / MySQL Primary → Debezium CDC → Apache Kafka → Search Index Updater.

- The Lucene search shards **never** hold transactional locks on property calendars.
- Whenever a host blocks calendar dates or a guest completes a reservation inside the sharded Vitess (MySQL) booking database, Debezium captures the committed binlog event into Apache Kafka.
- Stream indexing consumers update the listing's 365-day availability bitmask in Lucene and refresh cached Redis nightly pricing summaries within **1.5 to 3.0 seconds** end-to-end.

## Technology Choices & Critical Parameters

| Subsystem / Role | Production Technology | Alternatives Considered | Critical Operational Parameters & Limits |
| :--- | :--- | :--- | :--- |
| **Spatial Search Shards** | **Custom Lucene / OpenSearch with H3 / S2 Cell Prefixes** | PostGIS `GIST` R-Tree, Redis `GEOSEARCH` | Index segments offline-sorted by `static_quality_score DESC`; `terminate_after = 2000` per shard stops continental zoom-outs over Europe or Tokyo from scanning 900,000 postings. |
| **L7 Proxy & Internal Fan-Out** | **Envoy Proxy + gRPC Propagated Deadlines** | NGINX OSS HTTP/1.1, HAProxy | Upstream HTTP/2 `max_concurrent_streams = 1024`; hard `grpc-timeout = 220ms` propagated to shards so one GC-paused shard drops cleanly (returning partial city pins) instead of stalling the whole viewport. |
| **Pricing & Feature Cache** | **Redis Cluster (3 AZs, In-AZ Read Replicas)** | Memcached, Aerospike | `maxmemory-policy = allkeys-lfu` retains hot metropolitan listings; pipelined batch cap of `150` keys per socket round-trip; `15 ms` client read timeout with fallback to index-cached base price. |
| **Stage-2 ML Inference** | **ONNX Runtime / TensorRT (FP16 / INT8 Quantized)** | Python PyTorch HTTP workers | Dynamic batcher `max_queue_delay = 2 ms`, `max_batch_size = 512` candidate rows; scores 300 listings in `< 18 ms` p99 without interpreter lock contention. |
| **Authoritative Inventory** | **Vitess (Sharded MySQL 8, `READ COMMITTED`)** | Single-node PostgreSQL, CockroachDB | Sharded by `listing_id`; composite unique constraint on `(listing_id, stay_date)` guarantees zero double-bookings when two guests click a 2-second-stale map pin simultaneously. |

## Capacity & Sizing Math

Let's size a global map-search deployment serving **15,000 peak map viewport queries per second (RPS)** across **8 million active listings**:

| Resource Tier | Workload Formula | Raw Footprint | Safety Multiplier & Provisioned Fleet |
| :--- | :--- | :--- | :--- |
| **Lucene Index Page Cache** | `8,000,000 listings × 1.4 KB` | `11.2 GB` (`1.4 GB` across 8 shards) | `6 replicas/shard` → **48 nodes (`32 GB RAM`)** serving `2,500 QPS/set` |
| **Redis Feature Cache RAM** | `8,000,000 keys × (320 B payload + 80 B Redis metadata)` | `3.20 GB` raw | `1.35×` CoW/frag (`4.32 GB`) → **3 primaries + 6 replicas (`8 GB RAM`)** |
| **Stage-2 Neural Scoring** | `15,000 RPS × 300 candidates` (`4.5M evals/s × 256 B`) | `1.15 GB/s` (`9.2 Gbps`), `50` base hosts | `1.35×` AZ failover → **68 inference hosts (`16 vCPU`)** |
| **Public Edge Egress** | `15,000 RPS × 14 KB` (40 pills + 60 mini-dots) | `210 MB/s` (`1.68 Gbps`) | **3.5 Gbps** regional holiday burst ceiling |

1. **Lucene Search Index Memory (Zero Disk-Seek Budget)**
   - Each listing document stores geo-cell tokens, property attributes, static quality doc values, and a 365-day availability plus minimum-stay bitmask (`~1.4 KB` compressed per listing).
   - Raw index footprint: `8,000,000 listings × 1.4 KB = 11.2 GB`.
   - Partitioning across **8 shards** (`1.4 GB` per shard) allows 100% of posting lists and doc values to stay pinned inside Linux OS page cache with zero physical disk seeks.
   - Deploying **6 replica copies per shard** (**48 search nodes total**, `32 GB RAM` each across 3 AZs) means each replica set handles `15,000 RPS / 6 = 2,500 QPS`—well below a single node's ~4,000 QPS CPU knee and resilient to losing an entire Availability Zone.

2. **Redis Real-Time Feature Cache RAM (Including Per-Key Metadata Overhead)**
   - Each listing caches dynamic seasonal nightly rates, cleaning fees, and real-time conversion features (`320 bytes` serialized Protobuf payload).
   - Adding **~80 bytes of mandatory Redis internal overhead per key** (`dictEntry` pointer, `robj` header, SDS key string, and jemalloc arena rounding) yields `400 bytes` per key.
   - Raw dataset: `8,000,000 × 400 bytes = 3.20 GB`.
   - Multiplying by **`1.35×`** for allocator fragmentation and Copy-on-Write snapshot fork buffer gives `4.32 GB` per full dataset copy.
   - Provisioning **3 Primary Shards + 6 Read Replicas** (`8 GB RAM` nodes, 1 primary and 2 local-AZ replicas per shard) keeps memory utilization near `54%` and delivers pipelined batch reads in under `3.5 ms` p99.

3. **Stage-2 Neural Inference Compute & Internal RPC Bandwidth**
   - Scoring `300 candidates` per viewport across `15,000 RPS` requires **4.5 million candidate evaluations per second**.
   - At `256 bytes` of dense float features per candidate, internal aggregator-to-ranker bandwidth is `4,500,000 × 256 B = 1.15 GB/s` (**9.2 Gbps** cluster-wide).
   - One 16-vCPU quantized ONNX/TensorRT host evaluates `90,000 candidates/s` inside the `18 ms` p99 SLA (`4,500,000 / 90,000 = 50` baseline hosts).
   - Adding **`1.35×` burst and N+2 failover headroom** yields **68 inference hosts**.

4. **Public Edge Egress Bandwidth**
   - Returning `40` primary price-pill cards plus `60` secondary mini-dot coordinates requires `~14 KB` of Brotli-compressed JSON/Protobuf per pan.
   - Peak CDN/edge egress: `15,000 RPS × 14 KB = 210 MB/s` (**1.68 Gbps** sustained, budgeted for **3.5 Gbps** regional holiday bursts).

## Failure Modes: What Happens When You Skip This

### 1. Zoom-Out Megacity Scan Explosion
- **Trigger**: A traveler zooms out from a single neighborhood in London to view all of Western Europe, expanding raw spatial matches from `3,500` listings to `950,000` listings without shard-level early termination.
- **Exact Cascade**: Every search shard traverses nearly a million posting lists; JVM garbage-collection pauses jump from `6 ms` to `900 ms`, thread pools saturate, and if Envoy is misconfigured to auto-retry timed-out search POSTs, retry amplification triples cluster load in four seconds—knocking out normal street-level searches worldwide.
- **Architectural Fix**: Offline-sort Lucene index segments by `static_quality_score DESC` paired with `terminate_after = 2000`, switch coarse zoom levels (`zoom < 8`) to pre-aggregated regional count tiles, and restrict Envoy retries strictly to connection-refused errors before request bytes are transmitted.

### 2. Out-of-Order Viewport Ghosting
- **Trigger**: A guest drags over dense Midtown Manhattan (a complex `230 ms` query) and immediately flicks the map across the Hudson River into sparse New Jersey (a fast `45 ms` query) without client-side generation fencing.
- **Exact Cascade**: The fast New Jersey response renders 12 pins first; `185 ms` later, the slow Manhattan response arrives and overwrites map state—painting Manhattan price pills onto empty water or snapping the camera bounds backward.
- **Architectural Fix**: Increment a monotonic `request_generation` integer on every map gesture, cancel superseded in-flight HTTP calls immediately, and drop any response whose generation integer is lower than the active viewport state.

### 3. Tourist-Center Pin Starvation (Reusing a List Ranker on Maps)
- **Trigger**: Product deploys the standard vertical-list ML model directly to map search without screen-space collision suppression or sub-region diversity quotas.
- **Exact Cascade**: Because list models heavily weight historical popularity concentrated in tourist centers, 38 of the top 40 homes land inside a 400-meter plaza. Collision hiding drops 31 overlapping price pills, leaving only **9 clickable homes** visible on an entire tablet screen while surrounding residential neighborhoods look completely empty—tanking map booking conversion by over 10%.
- **Architectural Fix**: Partition the viewport into a spatial grid (`4 × 4` screen sectors), enforce per-sector candidate quotas alongside pixel bounding-box collision suppression, and train the map model on counterfactual unobscured pin visibility logs.

### 4. Viral Listing Stale-Pin Checkout Stampede
- **Trigger**: A coastal villa goes viral on social media; during the `2.5-second` Kafka CDC indexing window after Buyer #1 books it, 250 concurrent map users see the active price pill and click into checkout.
- **Exact Cascade**: If the Listing Detail screen relies solely on cached search availability, 249 guests spend three minutes filling out traveler details and payment forms only to hit a hard reservation conflict on final submit.
- **Architectural Fix**: Execute a synchronous point-lookup against the Vitess availability replica (plus active Redis checkout hold keys) the moment a guest opens a listing card or modifies dates, catching sold-out races before payment entry begins.

## 💡 Tips & Tricks

- **Latency**: Pre-sort Lucene segments at index-merge time by a static property quality score (`review_count`, `superhost`, historical conversion). Halting dense city scans at `terminate_after = 2000` mathematically guarantees you inspected the 2,000 best homes in that shard rather than 2,000 arbitrary upload IDs.
- **Visual Stability**: Apply **sticky pin anchoring (hysteresis)** across small pans. If a home was rendered as a visible primary price pill in frame `N` and remains inside the bounding box after a minor 15% pan in frame `N+1`, award it a small selection bonus so pills do not flicker and disappear right as a user's finger moves to tap them.
- **Sizing**: Decouple immutable listing card metadata (photo URLs, title, star rating—cached on CDN and client storage by `listing_id`) from volatile query-specific state (total stay price with taxes and cleaning fees for selected dates). Returning compact IDs plus dynamic prices on pan cuts JSON egress bandwidth by ~70%.
- **Operations**: Monitor **Visible Non-Overlapping Pin Yield** (`rendered_pills / requested_pill_budget`) and **Post-Pan Click-Through Rate** as top-tier Grafana SLOs. A frontend CSS padding change that widens price pills by 18 pixels can silently slash visible map inventory by 35% while backend HTTP 200 latency looks completely normal.
- **Cost**: Coalesce identical coarse-zoom anonymous map queries (no custom filters or dates) at the CDN edge by rounding bounding-box coordinates to discrete zoom-tile grid boundaries (`Cache-Control: public, s-maxage=30`), offloading 40%+ of casual landing-page map traffic before Envoy.
- **Experimentation**: Run online A/B tests comparing map-pin models at the **session-geography cluster level** rather than per-pan randomization so a single guest dragging across neighborhoods experiences consistent pin selection and spatial diversity rules throughout their booking journey.

### Viewport Zoom-to-Index Resolution Matrix

| User Zoom Level | Geographic Scope | Spatial Strategy | Maximum Candidate Budget |
| :--- | :--- | :--- | :--- |
| **Zoom 3–7 (Continent / Country)** | `> 250,000` listings | Pre-aggregated H3 res-4 region count clusters cached at CDN edge (`30s` TTL) | `0` live neural evaluations |
| **Zoom 8–11 (Metro / City)** | `5,000 – 60,000` listings | H3 res-6/7 cell prefix filter + `terminate_after = 2000` quality-sorted Lucene scan | `300` Stage-2 scored → `40` pills + `60` dots |
| **Zoom 12–16 (District / Street)** | `15 – 1,500` listings | Exact bounding-box + H3 res-9 covering with sticky pin hysteresis bonus | All open listings (`≤ 300`) Stage-2 scored |

## ⚠️ Edge Cases & Gotchas

- **Antimeridian Bounding-Box Inversion (`+180° / -180°` Longitude)**: Viewports straddling Fiji, New Zealand, or eastern Alaska produce `sw_lng = 179.1` and `ne_lng = -179.3` (`sw_lng > ne_lng`). A naive `lng >= sw_lng AND lng <= ne_lng` predicate returns zero listings, while swapping the bounds scans 358 degrees around the Earth! Always split antimeridian-crossing boxes into two disjoint longitude ranges (`[179.1, 180.0]` and `[-180.0, -179.3]`) or convert viewports into discrete S2/H3 cell coverings.
- **Minimum-Stay & Check-In Day Rule False Positives**: A single 365-bit open/closed calendar mask tells you nights June 10, 11, and 12 are unbooked, **not** whether the host enforces a `4-night minimum stay` on Fridays or blocks Saturday check-ins. Encode compact per-day length-of-stay bitmasks (`7–8 bits` per day = `~365 bytes/year`) directly inside Lucene doc values so unbookable stays are eliminated before Stage-2 neural scoring.
- **Currency String Pixel-Width Skew**: `"¥1,280,000"` or `"₹1,45,000"` renders nearly three times wider in pixels than `"$95"`. Using fixed geographic meter distances instead of screen-space pixel rectangles conditioned on formatted currency string length causes severe pill overlap in high-denomination currencies.
- **Host Self-Edit Read-Your-Own-Writes Lag**: When a host lowers their nightly rate by 20% and immediately pans their own neighborhood map to verify their listing pin, async Kafka CDC lag (`2–3s`) briefly displays their old price. Overlay host-authored mutations from a short-TTL (`15s`) Redis session cache whenever `authenticated_user_id` owns a candidate listing inside the viewport.
- **Coordinate Jitter Privacy Leakage**: Exact coordinates on unbooked luxury homes can expose street addresses to burglars when zoomed to street level. Offset public map-pin coordinates deterministically within a 150-meter privacy circle for listings opting into approximate location mode, revealing exact coordinates only after confirmed booking.
- **Mobile Retina DPR vs. Logical CSS Pixel Mismatch**: High-density mobile screens (`devicePixelRatio = 3`) report `390 × 844` CSS pixels alongside `1170 × 2532` physical pixels. Passing physical device pixels instead of logical CSS pixels into the backend collision grid makes the server think the screen is `9×` larger in area—packing `3×` too many price pills onto a small phone screen until every label overlaps! Always normalize viewport dimensions strictly in logical CSS pixels.

## 🧠 Spot the Architecture Flaw

A travel startup launches map search across **3 million vacation rentals**. To avoid operating OpenSearch or Elasticsearch, they store everything in one large PostgreSQL primary (`64 vCPU, 256 GB RAM`) using a PostGIS `GIST` spatial index on `listings(coordinates)` joined directly against a normalized `calendar_days(listing_id, stay_date, is_open, nightly_price)` table containing `3,000,000 × 365 = 1.095 billion rows`.

Every time a user pans the map (**4,000 RPS** during Sunday evening peak), the API runs a live relational join filtering `ST_Intersects(coordinates, viewport_box)`, `stay_date BETWEEN check_in AND check_out`, `is_open = true`, grouping by `listing_id` where open nights equal stay length, ordered by rating `LIMIT 50`. Load tests with 25 QA testers finished in 40 ms. What collapses first at 4,000 RPS in production?

<details>
<summary>Check your reasoning</summary>

**Two Compounding Production Failures**:
1. **120-Million-Row-Probe/s Join Amplification**: Even after the PostGIS `GIST` index narrows a dense city viewport down to `6,000` candidate listings, joining each candidate across a 5-night stay in the 1.095-billion-row `calendar_days` B-Tree requires `6,000 × 5 = 30,000` index-page probes and heap visibility checks **per map drag**. At `4,000 RPS`, that demands **120 million row probes per second**—saturating all 64 vCPUs on shared-buffer locks and driving query latency from `40 ms` past `1,500 ms`.
2. **OLTP Checkout Starvation via Shared Primary Exhaustion**: By Little's Law, `4,000 RPS × 1.5 s = 6,000` concurrent active queries immediately blow past PostgreSQL `max_connections` and starve I/O on the exact same primary database where paying guests are trying to lock `calendar_days` rows to complete bookings!

**The Principal Fix**: Separate spatial read discovery from transactional OLTP booking storage (CQRS). Keep `calendar_days` in sharded PostgreSQL or Vitess strictly for ACID checkout writes, stream committed calendar changes via Debezium and Kafka into geo-partitioned Lucene/OpenSearch replicas, and pack the 365 relational rows per listing into a 365-bit in-memory integer bitmask so checking a 5-night stay becomes a single nanosecond CPU bitwise `AND` instruction with zero relational joins.

</details>

**Related lesson** · [Search engine and indexing](/architecture/92-search-engine-and-indexing)
