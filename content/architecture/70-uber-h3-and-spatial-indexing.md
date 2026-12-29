---
title: "Uber H3 and spatial indexing"
description: "Locate nearby supply without scanning every driver."
section: "Case studies"
tags: ["case studies", "location", "cell lookup", "neighbor candidates", "travel-time ranking"]
---

# Uber H3 and spatial indexing

At 6:00 PM on a rainy Friday in downtown Manhattan, 45,000 active drivers transmit GPS pings every 4 seconds while 12,000 riders tap "Request Ride" within the same minute. A naive SQL query that computes great-circle distance (`HAVERSINE`) against every online driver row forces the database to scan tens of thousands of rapidly mutating coordinates per request. Within seconds, CPU hits 100%, row locks pile up behind constant location updates, and dispatch latency balloons from 150 milliseconds to timeouts.

A Principal Architect solves spatial matching by turning two-dimensional continuous geometry into discrete integer lookups. [Uber introduced H3](https://www.uber.com/us/en/blog/h3/), a hierarchical hexagonal geospatial index that partitions the Earth into hexagonal cells at 16 resolutions (from Resolution 0 continents down to Resolution 15 square-meter tiles).

Instead of scanning every driver in a city, the dispatch engine converts a rider's latitude and longitude into a 64-bit H3 cell ID in microseconds, fetches only the drivers inside that hexagon and its immediate concentric rings (`k-ring`), filters out stale telemetry, and sends only the top 15–30 candidates to the expensive road-network routing engine for actual turn-by-turn ETA ranking.

### Why hexagons beat squares

Why hexagons instead of squares (geohashes or quadtrees) or triangles?
- In a **square grid**, a cell has four edge neighbors at center-to-center distance `1.0` and four diagonal corner neighbors at distance `1.414` ($\sqrt{2}$). Expanding one ring outward creates ugly square corners that over-fetch drivers 41% further away along diagonals.
- In a **triangular grid**, neighbors alternate between sharing an edge and sharing only a single point vertex, spanning three wildly different center distances.
- In an **H3 hexagonal grid**, every hexagon has **six neighbors whose centers are strictly equidistant**, giving smooth radial expansion, clean `k-ring` spatial smoothing, and uniform marketplace supply/demand aggregation without corner distortion.

> **Quick Thought Experiment**: Suppose your rider stands 8 meters inside the western edge of an H3 Resolution 8 hexagon (`~461 m` edge length). Is the closest available driver guaranteed to sit inside the rider's own hexagon?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No!** A driver parked 15 meters away across the street lies inside the adjacent western hexagon, whereas another driver inside the *same* hexagon could be 800 meters away near the eastern border. That is why production spatial dispatch **never** stops at `k = 0` (the pickup cell alone) — it always expands across `k = 1` (the center cell plus all 6 immediate neighbor hexagons = **7 cells**) before ranking candidates!
>
> </details>

::request-flow{notes="Reject driver positions that are too old to trust.|Map the pickup to a geographic cell.|Expand across cell boundaries before discarding nearby choices.|Rank by actual road travel time before offering the trip." actions="Index,Expand,Rank,Expand,Rank" fork="2" branch="Adjacent cell" reason="Check boundary candidates" steps="Location/Cell lookup/Neighbor candidates/Travel-time ranking"}
::

::scale-bars{title="Neighbor expansion by ring depth" bars="Pickup cell (k of 0),2.7,1 cell only|First ring (k of 1),18.9,7 cells checked|Second ring (k of 2),51.4,19 cells checked|Third ring (k of 3),100,37 cells up to 8 km"}
::

## Production Topology & Component Wiring

A high-throughput spatial dispatch pipeline separates **high-frequency location ingestion** from **low-latency candidate retrieval and atomic driver claiming** across five tightly wired stages:

### 1. Driver Telemetry Edge
**Mobile Client → Regional Envoy L7 Proxy → Stateless Location Ingestion Fleet**
- Driver apps hold persistent HTTP/2 or QUIC (HTTP/3) TLS connections to regional Envoy edge proxies.
- Every 4 seconds, each active driver transmits latitude, longitude, compass heading, ground speed, horizontal GPS accuracy radius (in meters), and device epoch timestamp.
- Envoy terminates TLS, validates JWT/mTLS session identity, enforces per-device rate limits, and multiplexes requests over pre-warmed gRPC connection pools to the Location Ingestion service.

### 2. Map Matching, Spatial Indexing & Stream Fan-Out
**Ingestion Service → Hidden Markov Road Snapper → Sharded Spatial Store + Apache Kafka**
- Raw urban GPS coordinates bounce 30–150 meters off glass skyscrapers. Before indexing, the ingestion worker runs a lightweight Hidden Markov Model (HMM) road-snapper using recent ping trajectory and vehicle heading to snap `(lat, lng)` onto the actual directed road segment.
- The worker computes the 64-bit H3 integer index at **Resolution 8** (`~0.737 km²` cell area, `~461 m` edge) and extracts its coarse parent **Resolution 5** cell (`~252.9 km²` metro sub-region) as the shard routing key.
- It then executes a dual path:
  - **Synchronous Live Supply State (Redis Cluster or Ringpop-Sharded In-Memory Nodes)**: Keyed with hash tag `{h3_res5}:cell:{h3_res8}` so adjacent Resolution 8 hexagons live physically on the **same memory shard**. Each shard stores the set of active driver IDs per cell alongside a per-driver hash (`drv:{id}`) containing snapped coordinates, heading, vehicle tier (`UberX`, `XL`, `Black`), and `last_seen_ms`.
  - **Asynchronous Event Stream (Apache Kafka)**: Partitioned by `driver_id` so dynamic surge pricing (aggregating supply vs rider eyeballs per **Resolution 7** hexagon every 30 seconds), fraud detection, and trip playback archives consume telemetry without adding a microsecond to live dispatch.

### 3. Candidate Lookup & Concentric Ring Expansion
**Rider App → Envoy → Dispatch Service → Local Spatial Shard**
- When a rider taps "Request Ride", Dispatch converts the pickup `(lat, lng)` into its Resolution 8 H3 cell and queries `gridDisk(pickup_cell, k = 1)` (**7 cells**).
- Using a single pipelined shard call (or Lua script), it retrieves active driver records across all 7 cells, drops stale entries (`now - last_seen_ms > 15,000`), and filters by requested vehicle class.
- If fewer than `20` eligible drivers exist in `k = 1` (common at 3:00 AM or in suburbs), Dispatch expands incrementally to **`k = 2` (19 cells)** and **`k = 3` (37 cells)** — counting $1 + 3k(k + 1)$ cells per ring — until either 25+ candidates are gathered or the maximum pickup radius (`~8 km`) is reached.

### 4. Road-Graph Travel-Time Ranking
**Dispatch Service → Valhalla / OSRM In-Memory Routing Engine**
- Straight-line distance is fatal across rivers, rail tracks, divided highways, and one-way grids.
- Dispatch caps the candidate shortlist at the **top 25–40 drivers** (pre-filtered by fast great-circle distance and road-heading alignment) and sends a single batch many-to-one matrix query to an in-memory road-graph routing engine (`OSRM` / `Valhalla` with live traffic edge weights).
- The routing engine computes true turn-by-turn driving ETA — adding realistic U-turn or next-exit penalties if a driver on a highway just passed the pickup ramp!

### 5. Conditional Atomic Driver Claim
**Dispatch Service → Linearizable Reservation Store (`Redis SET NX` / Transactional State DB)**
- Discovery can tolerate 2-second eventual consistency; **driver assignment cannot**.
- Dispatch claims the lowest-ETA driver via an atomic compare-and-swap (`SET claim:driver:{id} {trip_id} NX EX 20` paired with verifying `status == AVAILABLE`), ensuring two riders on opposite corners of 5th Avenue never push simultaneous trip offers to the same driver.

## Technology Choices & Critical Parameters

| Component / Layer | Production Choice | Critical Operational Parameters | Behavior at Limit / Misconfiguration Consequence |
| :--- | :--- | :--- | :--- |
| **H3 Resolution Hierarchy** | **Uber H3 C/Rust/Go Native Bindings** (64-bit integer bit-manipulation, zero heap allocs) | Live dispatch: **Resolution 8** (`461 m` edge) or **Resolution 9** (`174 m` edge); Surge pricing: **Resolution 7** (`1.22 km` edge); Shard hash tag: **Resolution 4/5** | Resolution 11 (`25 m` edge) causes constant cross-cell `SREM`/`SADD` churn every second and requires `k = 15` (`721 cells!`) per search. Resolution 6 (`3.2 km` edge) dumps 2,500+ downtown drivers into a single bucket. |
| **Live Supply Store** | **Redis Cluster** (with `{res5}` hash tags) or **Ringpop Go/Rust Actor Shards** vs **PostGIS** | Driver hash `TTL = 20s`; `maxmemory-policy noeviction`; cell membership cleanup via lazy expiry check on read + 60s background sweep | PostGIS B-tree/GiST MVCC indexes collapse at `250,000 updates/sec` under dead-tuple `VACUUM` thrashing. In Redis, `allkeys-lru` silently evicts active downtown cells if analytics keys leak memory; omitting `{res5}` hash tags turns `k = 2` into a 19-node network scatter-gather. |
| **Edge Proxy & Keepalives** | **Envoy** / **NGINX** | `upstream keepalive 1024`; dispatch `per_try_timeout 250ms`; mobile HTTP/2 `max_concurrent_streams 128`; `idle_timeout 300s` | Aggressive 15-second idle connection timeouts tear down 1,000,000 mobile TLS sockets continuously, triggering a CPU-melting asymmetric TLS handshake storm across edge load balancers. |
| **Telemetry Stream** | **Apache Kafka** | Partition key `driver_id`; `acks = 1` (ephemeral 4s GPS pings prioritize throughput over zero-loss); `linger.ms = 10`; `compression.type = lz4`; `retention.ms = 86400000` | Requiring `acks = all` + synchronous disk fsync on raw 4-second GPS breadcrumbs stalls ingestion threads whenever a broker disk hiccups, even though a fresher GPS ping arrives 4 seconds later anyway. |
| **Road-Graph ETA Engine** | **OSRM (MLD) / Valhalla** (RAM-pinned `mmap` road tiles) | Batch matrix cap **`40 candidates`**; worker hard deadline `80ms`; opposite-heading highway penalty `120–300s`; live traffic tile reload every `60s` | Forwarding 600 unfiltered stadium drivers into A* / Contraction Hierarchies routing blows p99 latency from `20 ms` to `1,800 ms` and starves worker threads for the entire city. |

## Capacity & Sizing Math

Let us size a global spatial dispatch platform supporting **1,000,000 concurrently online drivers worldwide** (with **100,000 active drivers** in the largest metro cluster) and **15,000 ride requests/sec** at global Friday evening peak.

### Step-by-Step Back-of-the-Envelope Derivation

1. **Write Frequency vs Cell-Transition Frequency**:
   - At `1 ping / 4 seconds`, `1,000,000` online drivers emit **`250,000` GPS updates/sec** globally (`25,000/sec` in our largest 100k-driver metro).
   - An H3 Resolution 8 hexagon spans `~800–920 meters` across. At an average city traffic speed of `12 m/s` (`43 km/h`), a vehicle stays inside the same hexagon for roughly `65 seconds` (`~16 consecutive pings`).
   - Therefore, **`~94%` (`235,000/sec`)** of writes only overwrite the driver's coordinate hash and refresh their `ZSET` freshness score in-place, while only **`~6%` (`15,000/sec`)** trigger a cross-cell `ZREM` + `ZADD` transition!
2. **Exact Redis Memory Overhead Accounting**:
   - Beginners often multiply `1M drivers × 64 bytes = 64 MB` and stop there, forgetting that **Redis `dictEntry`, `redisObject`, SDS string headers, and `jemalloc` arena slabs add `~60–90 bytes` of pointer/metadata overhead per key and per collection element**!
   - Even after properly accounting for every byte of Redis allocator overhead, notice how compact live spatial state remains:

| Metric / Resource | Step-by-Step Calculation | Production Provisioned Target |
| :--- | :--- | :--- |
| **Global GPS Write RPS** | $1,000,000 \text{ active drivers} \div 4\text{ s ping interval}$ | **`250,000 writes/sec`** globally (`25,000 writes/sec` in peak metro) |
| **Cell-Transition Index Churn** | Urban avg speed `12 m/s` across `~800 m` cell diameter $\rightarrow$ cell boundary crossed once every `~65 s` (`~6%` of pings) | **`235,000` fast coordinate `HSET`s/sec** + only **`15,000` `ZREM/ZADD` cell moves/sec** |
| **Telemetry Ingress Bandwidth** | $250,000\text{ pings/sec} \times 180\text{ bytes}$ (Protobuf payload + HTTP/2 frame header) | **`45 MB/sec` (`360 Mbps`)** global edge ingress |
| **Per-Driver Redis RAM Footprint** | `drv:{16B_id}` key (`48 B`) + 120-byte snapped payload + `~80 B` jemalloc/dict-entry overhead = **`248 B`**; plus `ZSET` skiplist/dict entry (`16 B` ID + `8 B` score + `~72 B` node pointers = **`96 B`**) | **`344 bytes / active driver`** (`+ ~160 B` per occupied H3 cell key) |
| **Total Spatial Index RAM** | $(1,000,000 \times 344\text{ B}) + (250,000\text{ occupied cells} \times 160\text{ B}) = \mathbf{384\text{ MB}}$ raw $\times 1.4$ fragmentation $\times 2.0$ CoW fork headroom $\times 2$ (Primary + Replica) | **`~2.15 GB` global RAM** $\rightarrow$ deploy **8 shards × 4 GB RAM** (spatial indexing is **IOPS/CPU-bound, never RAM-bound!**) |
| **Candidate Reduction Factor** | Brute-force metro scan: $100,000\text{ drivers} \times 3,000\text{ metro RPS} = 3 \times 10^8\text{ evals/sec}$. H3 Res 8 `k = 1` (`7 cells` × `12 drivers/cell`) = **`84 candidates`** trimmed to **`30`** for OSRM | **`3,300×` candidate reduction**, `< 1 ms` Redis lookup + `22 ms` road-graph ETA |

### End-to-End Dispatch Latency Budget (`150 ms` p99 SLA)

- **Client Edge & Envoy Ingress (`TLS already warm`)**: `12 ms`
- **H3 Resolution 8 Indexing + Co-Located Redis `k = 1..2` Lua Lookup**: `1.5 ms`
- **Staleness Filter + Heading / Haversine Pre-Sort (`top 30` candidates)**: `0.8 ms`
- **Valhalla / OSRM Many-to-One Road-Graph Matrix ETA (`30 × 1`)**: `24 ms`
- **Marketplace Batch Matching / Surge Evaluation + Atomic Driver Claim (`SET NX`)**: `18 ms`
- **Total Server Execution**: **`~56.3 ms`** (leaving `> 90 ms` safety margin for mobile wireless last-mile jitter!).

## Failure Modes: What Happens When You Skip This

### 1. Stadium / Airport Hotspot Stampede (`k=1` Unbounded Cell Overflow)
- **Trigger**: A Taylor Swift concert lets out at MetLife Stadium or 18 international flights clear customs simultaneously at Heathrow. Inside three adjacent Resolution 8 hexagons around the pickup curb, **2,100 active drivers** idle bumper-to-bumper while **4,500 riders** hit "Request Ride" within 30 seconds.
- **Exact Cascade**: Dispatch queries `gridDisk(pickup, k = 1)`, receives all 2,100 driver IDs from Redis (`SMEMBERS`), and forwards all 2,100 coordinates to Valhalla/OSRM for road-graph ETA calculation. Routing matrix CPU cost jumps **`70×` per request**, saturating every routing core in the region, tripping Envoy's `250 ms` timeout, and triggering automatic client retries that multiply load into a total regional blackout.
- **Architectural Fix**: Enforce a strict **pre-routing candidate cap (`MAX_CANDIDATES = 35`)** after sorting by coarse Haversine + heading delta, avoid unbounded `SMEMBERS` on super-dense cells (cap per-cell set scans or subdivide venue polygons to Resolution 9/10), and switch dedicated airport/stadium geofences to **virtual FIFO holding-lot queues** rather than proximity races.

### 2. River, Overpass & Boundary Blindness (Euclidean Ranking Without Road Graph)
- **Trigger**: A rider stands on the Queens waterfront looking across the East River, or stands beneath an elevated interstate highway overpass whose next exit ramp is 5 kilometers north.
- **Exact Cascade**: If an architect tries to "save compute" by picking the driver with the shortest straight-line distance inside `k = 1` instead of calling a directed road-graph engine, Dispatch assigns a driver travelling `100 km/h` *on the elevated highway deck directly above the rider's head* (`horizontal distance = 12 meters`, `actual driving ETA = 19 minutes`!). Cancellations skyrocket and driver utilization plummets.
- **Architectural Fix**: Use H3 strictly as a **coarse spatial candidate filter**, snap both driver trajectory and rider pickup curb side to **directed road-graph edges**, and always rank the final shortlist of 25–35 candidates by turn-by-turn road travel time.

### 3. Ghost Drivers in Underground Tunnels (Missing Strict Server-Time Staleness Eviction)
- **Trigger**: Fifty drivers drive into the Lincoln Tunnel or lose cellular signal inside an underground parking garage without gracefully tapping "Go Offline."
- **Exact Cascade**: If cell sets (`SADD cell:{h3} {driver_id}`) lack independent per-member staleness pruning (since standard Redis Sets only expire the *entire* set key, not individual set members!), those 50 offline drivers remain listed at the tunnel entrance indefinitely. Every nearby rider gets matched to Ghost Driver #1, waits 15 seconds for offer timeout, rematches to Ghost Driver #2, waits another 15 seconds, and abandons the app after 90 seconds of dead air.
- **Architectural Fix**: Store cells as **Redis Sorted Sets (`ZADD cell:{h3} <server_epoch_ms> <driver_id>`)**! Every dispatch lookup executes `ZRANGEBYSCORE cell:{h3} (now - 15000) +inf` to fetch *only* fresh drivers in `O(log N + M)` while periodically running `ZREMRANGEBYSCORE cell:{h3} -inf (now - 20000)` to purge dead tunnel entries cleanly.

### 4. Double-Offer Race Condition (Non-Atomic Check-Then-Act Assignment)
- **Trigger**: Rider A and Rider B stand 20 meters apart outside Grand Central Terminal and tap "Request" within 3 milliseconds of each other. Worker Pod 14 and Worker Pod 29 both read `k = 1` and both compute a `2-minute ETA` for Driver #8841.
- **Exact Cascade**: If Pod 14 checks `GET drv:8841:state == AVAILABLE` and then calls `SET drv:8841:state OFFERED`, Pod 29 reads `AVAILABLE` in the 0.4-millisecond gap between those two commands. Both riders are promised Driver #8841, Driver #8841's phone receives two colliding WebSocket offer payloads, and one trip corrupts into an orphaned state.
- **Architectural Fix**: Execute driver reservation via an **atomic single-shard conditional lock** (`SET lock:drv:8841 {trip_id} NX EX 20` inside a Lua check verifying `drv:8841` state is `AVAILABLE`), seamlessly falling through to Candidate #2 in the ranked ETA shortlist in `< 1 ms` whenever `SET NX` returns `nil`.

## 💡 Tips & Tricks

- **Sizing**: Co-locate adjacent fine hexagons onto the same Redis shard using a coarser H3 ancestor hash tag (`{res5_parent}:cell:{res8_id}`). Over **94% of `k = 1` and `k = 2` ring queries** stay completely inside 1 single shard, letting one Lua script return all 7 or 19 cells + hydrated driver hashes in **1 network round-trip**!
- **Operations**: Model each cell's driver collection as a **Sorted Set (`ZSET`) scored by `server_ingested_epoch_ms`** rather than a plain Set (`SET`). Standard Redis sets cannot attach per-element TTLs; scoring by timestamp gives instant staleness filtering (`ZRANGEBYSCORE`) and single-command garbage collection (`ZREMRANGEBYSCORE`).
- **Latency**: Use **density-adaptive ring expansion** — start at `k = 1` (`7 cells`) in dense downtown polygons, but jump directly to `k = 3` (`37 cells`) or maintain a secondary **Resolution 6** rural index in sparse exurbs so suburban riders don't pay 4 sequential empty round-trips before finding a car 4 kilometers away.
- **Performance**: Skip `ZREM` / `ZADD` cell-move mutations whenever a driver's new 4-second ping lands inside the **same Resolution 8 hexagon as their previous ping** (`~94%` of urban pings!). Only update the driver's coordinate hash and refresh their `ZSET` timestamp score in-place.
- **Safety**: Incorporate **on-trip drop-off lookahead**! A driver currently 90 seconds away from dropping off their current passenger 100 meters from the new rider's pickup is often `5 minutes closer` than the nearest *idle* driver 2 kilometers away — index active vehicles at their **destination H3 cell** once `remaining_trip_eta <= 120s`.

## ⚠️ Edge Cases & Gotchas

- **The 12 Global Pentagons**: By Euler's polyhedron formula, it is mathematically impossible to tile a sphere using *only* hexagons — **every single H3 resolution contains exactly 12 pentagons** (strategically projected over oceans/water by Uber's icosahedron orientation). Never hardcode fixed-size 6-neighbor array assumptions (`neighbors[6]`) in custom C/Rust code; always call H3's official `gridDisk` API and filter out `0` / invalid sentinel slots near pentagon distortion zones.
- **Imperfect Parent-Child Boundary Containment**: Unlike quadtrees where 4 child squares align razor-flush with 1 parent square's edges, H3 child hexagons (`~7` children per parent) **zig-zag slightly across parent hexagon borders** (`~10%` edge area overlap). Never assume `cellToParent(res9_cell, 7)` guarantees exact legal boundary containment for airport fees, city congestion taxes, or regulatory geofences — always run exact **point-in-polygon** verification on raw `(lat, lng)` for billing compliance!
- **Resolution-5 Shard Seam Crossings**: Even with `{res5_parent}` hash-tag co-location, a rider standing right near the border of a Resolution 5 macro-hexagon will have 4 of their `k = 1` Resolution 8 neighbors in `Parent_A` (Shard 2) and 3 neighbors in `Parent_B` (Shard 7). Group `gridDisk` cells by their computed `cellToParent(c, 5)` first and issue **1 pipelined call per distinct parent shard** (at most 2–3 shards on a corner seam) so Redis Cluster never throws a `CROSSSLOT Keys in request don't hash to the same slot` error!
- **Device Clock Skew Poisoning Staleness Checks**: Hundreds of cheap Android handsets run with system clocks drifted 45 seconds into the past or 2 minutes into the future. If you score driver freshness using the phone's self-reported `device_timestamp`, drifted phones either get instantaneously discarded as "stale" or stay artificially "fresh" for 2 minutes inside tunnels! Use `device_timestamp` *only* to order packet sequence per device, and stamp index freshness strictly with **server ingestion epoch time**.

## 🧠 Spot the Architecture Flaw

A ride-delivery startup deploys a **12-node Redis Cluster** for **80,000 online couriers**. Every 4 seconds, couriers write to a plain Redis Set `SADD cell:{h3_res9_id} {courier_id}` (using **Resolution 9**, `~174 m` edge length, with **no `{parent}` hash tags**) and `SET courier:{courier_id} <json_coords> EX 20`.

When an order arrives (`8,000 dispatch lookups/sec` during dinner rush), each dispatch pod runs `gridDisk(restaurant_cell, k = 3)` (**37 Resolution 9 cells**), fires **37 parallel `SMEMBERS` commands** across the Redis Cluster, fetches each returned `courier:{id}` key (`GET`) to check if it expired, and sends all live couriers to their OSRM routing server.

During Friday dinner rush, total Redis RAM usage is barely **`420 MB` out of `96 GB`**, yet Redis CPU pins at `100%`, OSRM pods crash-loop on timeouts, and dispatch p99 explodes from `40 ms` to **`2,400 ms`**. **Identify the three compounding architectural bugs and calculate the exact Redis command amplification they caused.**

<details>
<summary>Check your reasoning</summary>

1. **Extreme Redis Command & Cross-Shard Amplification (`> 2.5 Million Redis Commands/sec!`)**:
   - Without `{res5_parent}` hash tags, 37 Resolution 9 keys scatter across **all 12 Redis Cluster shards** on every single request (`tail-latency amplification`: a 15 ms jitter on *any* of the 12 nodes stalls 100% of orders!).
   - Worse: `8,000 RPS × 37 SMEMBERS = 296,000 SMEMBERS/sec`, PLUS because plain Redis Sets (`SADD`) never auto-remove expired courier IDs when `courier:{id}` expires after 20 seconds, `cell:{h3_res9}` accumulates **thousands of dead ghost courier IDs from earlier in the day**! Calling `GET courier:{id}` on 300 live + ghost IDs per request triggers **$8,000 \times 300 = 2,400,000\text{ individual Redis GETs/sec}$**, completely melting single-threaded Redis event loops despite tiny RAM usage!
2. **Zombie Set Accumulation**: Using `SADD` without `SREM` or `ZSET` timestamp scoring leaks every courier who ever drove through that cell all day into `SMEMBERS`.
3. **Unbounded Candidate Flooding into OSRM**: In dense restaurant districts, 37 Resolution 9 cells (`~3.9 km²`) easily hold **400+ live couriers**, saturating OSRM shortest-path CPU cores at `8,000 RPS`.

**The Fix**:
- Coarsen live dispatch cells to **Resolution 8** (`k = 1` = 7 cells, expanding to `k = 2` *only* if `< 25` couriers exist), tag keys by **`{res5_parent}:cell:{res8_id}`**, and replace `SET` with a **`ZSET` scored by `server_epoch_ms`**.
- Execute **1 Lua script per touched `{res5_parent}` shard** (1–2 calls per order instead of 337+ calls!) that prunes `score < now - 20s` via `ZREMRANGEBYSCORE`, reads live IDs + local `{res5_parent}:courier:{id}` hashes atomically in-memory, and returns at most **35 pre-filtered candidates** to OSRM.

</details>

### Quick Reference: Choosing the Right H3 Resolution in Production

| H3 Resolution | Average Hexagon Area | Average Edge Length | Ideal Production System Role |
| :--- | :--- | :--- | :--- |
| **Resolution 4 / 5** | `1,770 km²` / `253 km²` | `22.6 km` / `8.54 km` | **Redis / Ringpop Shard Hash-Tag Prefix** (keeps local neighbor rings on 1 single node) |
| **Resolution 7** | `5.16 km²` | `1.22 km` | **Dynamic Surge Pricing & Supply/Demand Marketplace Heatmaps** (smooths noisy micro-boundaries) |
| **Resolution 8** | `0.737 km²` | `461 m` | **Primary City Vehicle Dispatch Index** (`k = 1` covers `~5.1 km²`, sweet spot of candidate count vs churn) |
| **Resolution 9 / 10** | `0.105 km²` / `0.015 km²` | `174 m` / `66 m` | **Dense Downtown Curbside Pickup Pins, Scooter Geofences & Airport Staging Lots** |

### Production Checklist Before Going Live With Spatial Dispatch

- **Clock Hygiene**: Stamp every location mutation with server-verified epoch milliseconds; discard or down-weight telemetry reporting horizontal GPS accuracy radius `> 50 meters`.
- **Shard Co-Location**: Group `gridDisk` cells by `{res5_parent}` before pipelining Redis calls so cross-border ring expansions never trigger `CROSSSLOT` errors.
- **Candidate Ceiling**: Hard-cap road-graph routing matrices (`<= 35–40` vehicles per query) and switch high-density airport/stadium polygons to virtual FIFO dispatch queues.
- **Atomic Handoff**: Keep spatial discovery eventually consistent (`ZSET` scored by freshness) while enforcing strict single-key linearizable Compare-And-Swap (`SET NX EX 20`) on driver offer claims.

**Related lessons** · [Load balancing](/architecture/17-load-balancing) · [Sharding vs partitioning](/architecture/24-sharding-vs-partitioning) · [Redis vs Memcached](/architecture/28-redis-vs-memcached) · [Ride matching and delivery](/architecture/90-ride-matching-and-delivery)
