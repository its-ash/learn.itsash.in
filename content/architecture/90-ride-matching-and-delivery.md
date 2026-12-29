---
title: "Ride matching and delivery"
description: "Assign one available driver despite concurrent dispatch."
section: "Design challenges"
tags: ["design challenges", "location stream", "nearby candidates", "offer lease", "assignment"]
---

# Ride matching and delivery

Imagine dispatching rides and hot food deliveries across Tokyo, London, and New York at 18:30 on a rainy Friday: **300,000 active drivers** stream GPS pings every 3 seconds while **25,000 riders/minute** tap **Request Ride** outside crowded train stations. Naive systems run `UPDATE drivers SET location = ...` and `SELECT * FROM drivers WHERE ST_DWithin(...)` directly against PostgreSQL/PostGIS on every ping, measure straight-line "as-the-crow-flies" distance across unbridged rivers, and push offers to nearby drivers without fenced lease tokens. Within minutes, `100,000` spatial index updates/second crush database CPU and `autovacuum`.

Worse still, the assignment path fails in ways that need fences as much as CPU: two concurrent riders claim the exact same curbside car, a driver already 20 meters past a highway exit receives a "1-minute pickup" that actually takes 18 minutes via U-turn, and a driver whose phone dropped into 3G right after tapping **Accept** reconnects 16 seconds later to hijack a trip already reassigned to someone else!

A Principal Architect separates **high-frequency ephemeral spatial telemetry** from **low-rate, strictly fenced ACID trip assignment**. Moving GPS coordinates flow into city-isolated in-memory **Uber H3 hexagonal spatial shards** where stale locations age out automatically; candidate drivers are ranked by **snapped road-network ETA + windowed bipartite batch matching** rather than Euclidean circles; and every 15-second driver offer carries a monotonically increasing **fencing generation (`lease_epoch`)** verified atomically against *both* rider and driver state inside the authoritative Assignment Database before confirmation.

### Design Challenge Brief

Design a city-sharded real-time dispatch and ride-matching engine supporting **300,000 concurrent active drivers globally** (`30,000` in a single dense metro), **100,000 GPS updates/second**, and **2,500 peak ride/delivery match requests/second**:

- **High-Velocity Telemetry vs Stale Ghosts**: Drivers stream `(lat, lng, bearing, speed)` every `3 seconds`; drivers entering underground garages or losing cellular data must drop out of candidate pools within `18 seconds` so riders never wait behind unreachable ghosts.
- **Exclusive Double-Sided Assignment**: Two riders standing side-by-side cannot both lock Driver `D`, and Rider `R` cannot end up with two drivers when a delayed cellular acceptance crosses a 15-second lease expiry boundary.
- **Road Reality Over Euclidean Circles**: Ranking must respect rivers, one-way streets, divided freeway directionality, and active trips finishing drop-off within `120 seconds`.
- **Dependency Removal Exercise**: Sketch the GPS ingest stream, H3 spatial index, road-graph ETA ranker, and fenced offer-lease state machine; define write ownership of location vs availability vs trip record; size RAM and database TPS; and remove one dependency (such as the Kafka Telemetry Analytics stream or ML Dynamic Surge service) to prove core dispatch continues safely.

### Quick Thought Experiment

Before viewing the reference design, ask yourself: **If the in-memory spatial index reports Driver `D9` at `(40.7580, -73.9855)` just 40 meters from a rider with a fresh 2-second-old GPS ping, is that sufficient proof to confirm `D9` is available and assign the trip?**

<details>
<summary>Check your reasoning</summary>

Never! Location telemetry and dispatch assignment evolve on completely independent timelines: `50 milliseconds` ago another batch worker may have just issued an offer lease to `D9`, `D9` may have just tapped **Go Offline**, or `D9` may currently have a passenger in the back seat. The spatial index is strictly an **advisory candidate discovery hint**—final offer leasing and trip confirmation must always execute an atomic conditional state transition (`WHERE status = 'AVAILABLE' AND lease_epoch = $expected`) against the authoritative Assignment Store.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Expire stale positions before searching.|Expand nearby cells and compare real travel times.|Give each offer a deadline and generation.|Check rider and driver state together before confirming." actions="Locate,Offer,Accept,Expire" fork="3" branch="Lease expired" reason="Match another driver" steps="Location stream/Nearby candidates/Offer lease/Assignment"}
::

::scale-bars{title="Post-window dispatch latency share" bars="Driver push,77,45 milliseconds|Hungarian solve,15,8.5 milliseconds|Postgres lease commit,4,2.5 milliseconds|ETA matrix,3,1.8 milliseconds|Candidate fetch,1,0.4 milliseconds"}
::

After a two-second batch window closes, ≈ 58 milliseconds separate the solver's decision from the driver's screen; inside the window itself offers wait an average 1.0 seconds, so the bars above cover only the post-window part of the budget.

### Reference Architecture Walkthrough

1. **City-Isolated Telemetry Ingest & H3 Spatial Shards**: Driver apps stream `48-byte` Protobuf pings every `3 seconds` over persistent QUIC/gRPC connections to their local **Metro Cell** (`cell-nyc`, `cell-tyo`, `cell-lon`). The **Location Ingest Service** map-matches noisy GPS points onto directed road segments (`edge_id + heading`), computes the **H3 Resolution 9 hexagon**, and updates the in-memory **Spatial Index Shard** with an explicit `last_seen_ms` timestamp.
2. **K-Ring Candidate Expansion & Windowed Bipartite ETA Matching**: Every `2.0 seconds`, the Metro Batch Matcher collects open ride requests in a macro-zone, queries `kRing(pickup_h3, k = 1..3)` for idle drivers (plus `ON_TRIP` drivers within `150s` of drop-off at that hexagon) whose `now - last_seen_ms <= 18,000`, computes real driving ETAs via an in-memory **OSRM / Valhalla road-network table query** (`<2 ms`), and solves min-cost bipartite matching (Hungarian algorithm) to minimize city-wide pickup wait time.
3. **Fenced 15-Second Offer Lease (`lease_epoch`)**: Before notifying Driver `D1`, the Dispatch Service executes an atomic conditional update on the Metro **PostgreSQL Assignment DB**: `AVAILABLE → OFFERED(trip_id = T, lease_epoch = 41, expires_at = now + 15s)`. Only after that commit succeeds is the 15-second offer pushed over `D1`'s persistent QUIC socket.
4. **Dependency Removal & Recovery (Removing Kafka Telemetry Bus or Surge ML Service)**:
   - **Failure Detection**: Kafka producer buffer saturation or Surge gRPC timeout (`>40 ms`) trips a circuit breaker immediately.
   - **Blast Radius Control**: Because the Spatial Index updates directly in metro RAM from Driver Gateways (teeing asynchronously to Kafka on a non-blocking ring buffer), losing Kafka temporarily pauses historical analytics and surge recomputation while live GPS tracking, H3 lookup, ETA routing, and ACID trip matching run at **100% uptime** (using last-known cached `1.0×` base fares if Surge ML is down).
   - **Verified Recovery**: Even if an entire in-memory Spatial Shard pod crashes and restarts cold with `0` drivers in RAM, `30,000` drivers pinging every `3 seconds` repopulate **100% of active metro driver positions organically within `3.0 seconds`** without needing disk replay!

</details>

## Production Topology & Component Wiring

### 1. Cellular Metro Isolation & Persistent Driver Gateways (`QUIC / gRPC`)
- A ride in Chicago **never** interacts with a driver in Paris. Every metropolitan region deploys as an isolated **shared-nothing cell** (`cell-us-nyc`, `cell-uk-lon`, `cell-jp-tyo`) behind Geo-DNS and Envoy, containing any bad deploy or database spike to a single city!
- Gateways hold bidirectional HTTP/3 QUIC streams open to active drivers so 15-second dispatch offers arrive in `<50 ms` without waiting on slow third-party push relays (firing high-priority FCM/APNs in parallel solely as wake-up backup).

### 2. In-Memory Map-Matching & H3 Spatial Index Shards
- **Hidden Markov Model (HMM) Snapper**: Uses the driver's last 4 pings + bearing to snap noisy urban-canyon GPS onto the exact directed road edge (`northbound_i95_lane` vs `parallel_service_road`).
- **H3 Hexagon Index**: Maintains `driver_locations[driver_id]` and `hex_buckets[h3_res9_id] → Set<driver_id>` purely in RAM (`<10 MB` per metro!) mirrored across 2 active-active replicas per metro cell.

### 3. In-Memory Road-Graph ETA Engine (OSRM / Valhalla MLD Fleet)
- Pins the entire metropolitan road network (`~600 MB–1.4 GB` RAM) inside every stateless ETA pod using **Multi-Level Dijkstra (MLD)** partitioning so live 30-second traffic speed updates apply in `<50 ms` and `1-to-25` candidate matrix ETAs compute in `<1.8 ms` locally.

### 4. Authoritative Trip & Assignment Store (Metro PostgreSQL 17 + PgBouncer)
- **Zero GPS pings ever touch PostgreSQL.** PostgreSQL stores only `trips`, `driver_dispatch_state (driver_id, status, lease_epoch, current_trip_id, lease_expires_at)`, and `dispatch_outbox`, replicated synchronously across 2+ AZs (`RPO = 0`).
- Enforces client `Idempotency-Key` headers and partial unique index `UNIQUE (rider_id) WHERE status IN ('MATCHING', 'ASSIGNED', 'IN_PROGRESS')`.

### 5. Lease Expiry Sweeper & Kafka Telemetry Pipeline
- A `250 ms` ticker sweeps `driver_dispatch_state WHERE status = 'OFFERED' AND lease_expires_at <= NOW()`, bumping `lease_epoch = lease_epoch + 1`, adding the timed-out driver to `trip.excluded_drivers`, and returning the trip to the next 2-second batch window.
- Non-blocking **Apache Kafka** streams raw GPS trails to ClickHouse/Flink for dynamic H3 Res-7 surge heatmaps, ML ETA calibration, and post-trip fare-distance verification.

### Write Ownership Summary

| State Artifact | Single Authoritative Writer | Storage Engine | Update Rate (30k-Driver Metro) |
| :--- | :--- | :--- | :--- |
| **Snapped GPS & H3 Cell** | Location Ingest Service | In-Memory H3 Shard (+ async Kafka) | `10,000 updates/s` (`18s` hard freshness TTL) |
| **Live Road Edge Speeds** | Flink Traffic Aggregator | OSRM MLD Shared Memory Overlay | `1` bulk edge-weight swap every `30s` |
| **Driver `status` & `lease_epoch`** | Dispatch Assignment Service | Metro PostgreSQL Primary (`ACID`) | `~875 writes/s` (state transitions only!) |
| **Authoritative `trip` Lifecycle** | Dispatch Assignment Service | Metro PostgreSQL Primary (`ACID`) | `~1,050 writes/s` (create/assign/complete) |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Spatial Index** | Uber H3 in Go/Rust RAM | Resolution `9` (`~174m` hex edge) for urban search (`kRing 1..4`), Resolution `7` (`~1.22 km` edge) for surge supply/demand ratio | PostGIS R-tree updates choke at `100k` moving writes/s; rectangular Geohashes distort neighbor distances and break across seams. |
| **Staleness Filter** | Hard Timestamp Cutoff | Moving ping `3s`, parked ping `10s`, candidate eligibility `now - last_seen <= 18s`, auto-offline at `60s` | Stale ghost drivers in tunnels win matches repeatedly, burning consecutive `15s` lease timeouts while riders wait on the curb! |
| **ETA & Routing** | OSRM / Valhalla (MLD Mode) | Road graph pinned in pod RAM, MLD dynamic traffic reload `30s`, U-turn / wrong-heading penalty `+180..420s` | Euclidean Haversine distance matches drivers across rivers or 10 meters *past* a highway exit (`15m` away = `16-minute` detour!). |
| **Assignment Locking** | PostgreSQL 17 + PgBouncer | Conditional `UPDATE ... WHERE status = 'AVAILABLE' AND lease_epoch = $e`, `lock_timeout = 300ms`, `synchronous_commit = on` | Relying on eventually consistent Redis `GEOSEARCH` without ACID `lease_epoch` fences dispatches two riders to one car. |
| **Matching Solver** | Windowed Bipartite Min-Cost | `2.0s` batch window, Hungarian / Jonker-Volgenant solver capped at `300×600` local subgraph (`<12 ms` solve time) | Greedy first-come matching steals a driver 200m from Rider B to serve Rider A 3 km away, degrading fleet pickup ETAs `~18%`. |

## Capacity & Sizing Math

Let us run the exact capacity numbers for **300,000 active drivers globally** (`30,000` in our densest metro cell) and **2,500 peak ride/delivery requests/s globally** (`350/s` in the peak metro):

| Sizing Dimension | Formula & Multiplier Breakdown | Concrete Production Target |
| :--- | :--- | :--- |
| **GPS Update Rate** | `30,000 metro drivers ÷ 3s` (`300,000 ÷ 3s` global) | **`10,000 updates/s` metro (`100,000/s` global)** |
| **Telemetry Wire Bandwidth** | `10,000/s × 110 bytes` (48B Protobuf + QUIC/gRPC framing) | **`1.1 MB/s` (`8.8 Mbps`) metro (`88 Mbps` global)** |
| **In-Memory H3 Driver Table** | `30,000 drivers × 256 bytes` (struct + H3 set pointers) per metro (`300k` global) | **`7.7 MB` RAM per metro (`76.8 MB` entire planet!)** |
| **OSRM Road-Network ETA CPU** | `350 req/s × 1.8 ms` (`1-to-25` MLD matrix query per ride request) | **`0.63 vCPU-sec/s` → `4 × c7g.2xlarge` pods (`>95%` headroom)** |
| **Metro Postgres ACID Writes** | `350 creates + 525 leases + 350 confirms + 350 finishes/s` (`0` GPS pings in DB!) | **`~1,575 ACID TPS` (`<4 MB/s` WAL on 1 `16-vCPU` primary)** |
| **Cold Spatial Shard Recovery** | `30,000 drivers` auto-re-pinging every `3.0 seconds` after pod restart | **`3.0 seconds` to `100%` spatial reconstruction (`0` disk load)** |

### Worked Fenced Lease Hand-Off Timeline (`Preventing the Elevator Hijack`)

Trace exact database columns on `trips (trip_id = 500)` and `driver_dispatch_state` when Driver `D1` loses cellular signal inside an elevator right after tapping **Accept**:

| Wall Clock | Event | `driver_dispatch_state` (`D1` & `D2`) | `trips (trip_id = 500)` | Outcome |
| :--- | :--- | :--- | :--- | :--- |
| **`18:31:00.0`** | Batch Matcher selects `D1` | `D1`: `OFFERED`, `epoch = 12`, `exp = 18:31:15` | `status = OFFERING`, `offer_driver = D1`, `attempt = 1` | `15s` push offer delivered to `D1` |
| **`18:31:13.0`** | `D1` taps **Accept** in elevator | Unchanged (packet trapped offline on phone!) | Unchanged | Phone queues retry with `epoch = 12` |
| **`18:31:15.2`** | `250ms` Lease Sweeper fires | `D1`: `AVAILABLE`, **`epoch = 13`** (`12` invalidated!) | `status = MATCHING`, `excluded = [D1]`, `attempt = 2` | `Trip 500` enters `18:31:16` batch |
| **`18:31:16.0`** | Matcher offers `D2`; `D2` accepts at `:18.0` | `D2`: `ASSIGNED`, `epoch = 8`, `trip = 500` | `status = ASSIGNED`, **`driver_id = D2`**, `attempt = 2` | Rider sees `D2` approaching (`2 min`) |
| **`18:31:19.4`** | `D1` exits elevator; phone sends `Accept(trip=500, epoch=12)` | Check `D1.epoch (13) == 12` → **FALSE (`0 rows`)!** | Untouched (`driver_id` remains `D2`) | Server returns `409 Lease Expired`; `D1` cleanly re-enters pool! |

### End-to-End Dispatch & Offer Confirmation Latency Budget

- **2-Second Micro-Batch Accumulation Window**: `0–2,000 ms` (`avg 1,000 ms`, configurable down to `500 ms` in ultra-dense zones)
- **H3 `kRing(1..3)` In-Memory Candidate Fetch & `18s` Freshness Filter**: `0.4 ms`
- **OSRM MLD `1-to-25` Road-Network ETA Matrix Computation**: `1.8 ms`
- **Hungarian Min-Cost Bipartite Subgraph Solve (`200 × 400`)**: `8.5 ms`
- **PostgreSQL Multi-AZ Sync `OFFERED` Lease Commit (`lease_epoch + 1`)**: `2.5 ms`
- **Persistent QUIC Stream Push to Driver Screen**: `45.0 ms`
- **Total Compute-to-Driver-Screen Dispatch Time (Post-Window)**: **`~58 ms`**!

### Worked Greedy vs 2-Second Batch Matching Win
- Suppose Rider A (`00:00.100`) is `2.4 km` (`6 min`) from Driver 1, and `400 ms` later (`00:00.500`) Rider B requests `150 m` (`30 sec`) from Driver 1 while Driver 2 finishes a drop-off `500 m` (`90 sec`) from Rider A.
- **Greedy immediate dispatch** locks Driver 1 onto Rider A (`6 min` + Rider B waits `8 min` for a distant Driver 3 = **`14.0` total wait minutes**).
- **2-second windowed bipartite matching** evaluates `{Rider A, Rider B} × {Driver 1, Driver 2}` together at `00:02.000`, assigning `Driver 2 → Rider A (1.5 min)` and `Driver 1 → Rider B (0.5 min)` = **`2.0` total wait minutes** (`7×` better aggregate pickup time and `3 km` less empty city traffic!).

## Failure Modes: What Happens When You Skip This

### 1. Double-Dispatch Split-Brain (Two Riders Claim One Curbside Car)
- **Trigger**: Two concertgoers standing 5 meters apart tap **Request Ride** within `4 milliseconds`. Two parallel matcher workers read the H3 Spatial Index and both rank Driver `D9` `#1`.
- **Exact Cascade**: If workers push offer notifications *before* committing an exclusive state transition on `D9`, both riders (or two parallel trip records) bind to `D9`—creating unsafe curbside confrontations and immediate cancellations.
- **Architectural Fix**: Gate every offer emission behind an atomic database conditional transition (`UPDATE driver_dispatch_state SET status = 'OFFERED', current_trip_id = $T, lease_epoch = lease_epoch + 1 WHERE driver_id = $D AND status = 'AVAILABLE'`). Only the single winner (`1 row updated`) sends the push; the loser (`0 rows updated`) immediately steps to its `#2` ranked candidate in `<2 ms`.

### 2. Post-Expiry Reconnect Hijack (`Zombie Accept Race`)
- **Trigger**: `D1` receives Offer `(trip_id = 500, lease_epoch = 12, expires = 18:31:15)`. `D1` taps **Accept** inside an elevator at `18:31:13` (packet queued offline). At `18:31:15.200`, the server expires `epoch 12`, bumps `D1` to `epoch 13`, and assigns `trip_id = 500` to `D2` (`D2` confirms and starts driving). At `18:31:19`, `D1` steps out of the elevator and their app flushes `POST /accept {trip_id: 500, lease_epoch: 12}`.
- **Exact Cascade**: Without dual-entity epoch fencing, a naive `UPDATE trips SET driver_id = 'D1' WHERE trip_id = 500` overwrites `D2`'s confirmed assignment—sending **two cars** to one pickup while `D2` drives unpaid!
- **Architectural Fix**: Verify `driver.status == 'OFFERED' AND driver.lease_epoch == 12 AND trip.status == 'OFFERING' AND trip.current_offer_epoch == 1` inside one ACID transaction. `D1`'s stale `epoch 12` gets a clean `409 Lease Expired` response so the driver UI immediately refreshes back to `"Finding you another trip"`.

### 3. Underground Garage Ghost Chain (`2-Minute Rider Freezes`)
- **Trigger**: 35 drivers drop passengers at an underground mall level and lose LTE signal while still marked `AVAILABLE` in PostgreSQL.
- **Exact Cascade**: If candidate discovery queries PostgreSQL `status = 'AVAILABLE'` without requiring a fresh H3 spatial heartbeat (`<= 18s`), an upstairs shopper gets matched to Ghost 1 (`15s` timeout) → Ghost 2 (`15s` timeout) → Ghost 3 (`15s` timeout) → Ghost 4 (`15s` timeout), staring at `"Connecting you to a driver..."` for **over a full minute** while real street-level drivers drive past empty!
- **Architectural Fix**: Enforce an ironclad **two-gate intersection**: a candidate must be `last_seen_ms <= 18,000` in the live H3 Spatial Index **AND** `status = 'AVAILABLE'` in Assignment DB, plus sweep drivers silent `>60s` into `OFFLINE_NO_SIGNAL`.

### 4. Impatient Rider Multi-Tap Spawning Three Cars
- **Trigger**: Rider taps **Request Ride** on shaky rainy-day 4G, sees a spinner for 4 seconds, kills/reopens the app (minting a fresh UUID if client code didn't persist the draft key!), and taps **Request Ride** twice more.
- **Exact Cascade**: Three active `MATCHING` trips enter the solver for the exact same person, pulling three scarce drivers off the market simultaneously and triggering two `$5` no-show cancellation disputes.
- **Architectural Fix**: Combine a persisted client `Idempotency-Key` with a database partial unique constraint `CREATE UNIQUE INDEX idx_unique_active_rider_trip ON trips (rider_id) WHERE status IN ('MATCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS')` so duplicate requests return the existing active `trip_id` idempotently.

## 💡 Tips & Tricks

- **Chained "Finishing-Soon" Dispatch**: During Friday rush hour, `85%+` of city drivers already have a passenger! Index `ON_TRIP` drivers who are `<150 seconds` from their current destination inside the H3 cell of their **upcoming drop-off point**, ranking them with `total_ETA = remaining_dropoff_time + 30s_exit_buffer + dropoff_to_new_pickup_time`. Chained dispatch unlocks `25–35%` more effective supply when cities need it most!
- **Relative Countdown Timers Over Wall Clocks**: Never tell a mobile phone `"Offer expires at 18:31:15 UTC"` and subtract `Date.now()`—if the driver's phone clock is 8 seconds fast, the Accept button expires after 7 seconds! Send **`ttl_ms = 15000` minus measured socket RTT/2** so the visual ring countdown matches the server lease timer regardless of device clock skew.
- **Urban-Canyon Map Matching**: Raw smartphone GPS bounces `15–40 meters` sideways between glass skyscrapers—easily snapping a car on `6th Avenue Northbound` onto `5th Avenue Southbound` or an overhead bridge. Feed the last `4–5` `(lat, lng, speed, compass_heading)` samples through a **Viterbi Hidden Markov Model** road snapper at ingest so OSRM routes from the true directed road lane.
- **Hot Food Delivery Three-Clock Sync**: Unlike human riders waiting on a sidewalk, restaurant meals take `12–28 minutes` to cook. Don't dispatch a courier the second an order is placed! Predict `kitchen_ready_at` and hold the order until `now >= kitchen_ready_at - courier_to_merchant_ETA - 90s` so couriers don't burn 15 minutes idling inside restaurant lobbies while food stays piping hot.
- **Per-Trip Exclusion Sets**: Store `excluded_driver_ids` (`int64[]`) on every active `trip` row so any driver who declines or times out on `Trip T` is excluded from `Trip T` for at least `5 minutes` instead of getting re-matched 2 seconds later!

## ⚠️ Edge Cases & Gotchas

- **Airport & Stadium Geofenced Virtual Queues**: Standard H3 proximity matching breaks down completely at major airports—drivers illegally circle terminals or park on highway shoulders to get closer to baggage claim! Intersect pickup coordinates against **H3 Geofence Polygons**; inside airport zones, switch automatically from proximity matching to a **FIFO Staging-Lot Virtual Queue** + terminal curb bay assignment.
- **Simultaneous Rider Cancel vs Driver Accept / Arrived Race**: Rider taps **Cancel** (`$0` fee while `MATCHING`) 5 milliseconds after Driver taps **Accept** (or **Arrived**, where a `$5` fee applies after wait window). Acquire `SELECT ... FROM trips WHERE trip_id = $T FOR UPDATE` on **both** rider cancel and driver state transitions so PostgreSQL's serialized commit log establishes one indisputable truth without race-condition fee bugs.
- **GPS Spoofing & Surge-Zone Teleportation Fraud**: Bad actors run rooted Android emulators or mock-location injectors to fake waiting inside `3.0×` airport/surge hexagons until winning a high-value fare. Validate physical kinematic plausibility (`distance / delta_t <= 160 km/h`), cellular tower / Wi-Fi BSSID correlation, IMU accelerometer vibration signatures, and hardware Play Integrity / App Attest tokens.
- **Suburb-to-Downtown Empty K-Ring Starvation**: In dense Manhattan, `kRing(pickup, k = 2)` (`19` Res-9 hexagons ≈ `2.0 km²`) yields 80 cars; in rural suburbs at 02:00 AM, `kRing(2)` yields `0` cars! Implement progressive ring expansion (`Res-9 k=2` → `Res-8 k=3` → `Res-7 k=3`, capped at `max_pickup_ETA = 22 minutes`) before returning `"No drivers nearby"`.
- **Multi-Stop / Pooled Ride Detour Bounds**: When matching a second pooled passenger (`UberX Share`) or stacked double food delivery onto an already-en-route driver, enforce hard **Detour Ceiling Constraints** (`existing_passenger_added_delay <= 4 minutes` and `strict_promised_arrival_deadline`) inside the bipartite cost matrix so batching never ruins the first customer's airport flight or melts ice cream!

## 🧠 Spot the Architecture Flaw

A delivery startup scales to **60,000 active couriers** across 5 cities, each courier sending a GPS update every **2 seconds** (`30,000 writes/second`). Their architecture stores courier locations and `status` in a single shared **PostgreSQL + PostGIS** primary table (`couriers (id, status, location GEOMETRY(Point, 4326), updated_at)`) with a GiST spatial index on `location`. Every 2-second GPS ping executes `UPDATE couriers SET location = ST_SetSRID(ST_MakePoint($1, $2), 4326), updated_at = NOW() WHERE id = $3`, and every incoming customer order (`600 orders/sec`) runs `SELECT id FROM couriers WHERE status = 'AVAILABLE' AND ST_DWithin(location::geography, $origin, 3000) ORDER BY location <-> $origin LIMIT 1 FOR UPDATE SKIP LOCKED`.

Explain **why PostgreSQL collapses completely under this workload** (hint: MVCC heap + GiST index write amplification + Euclidean vs road distance), and specify the exact architectural split that drops PostgreSQL load by **>95%**.

<details>
<summary>Check your reasoning</summary>

1. **MVCC Dead-Tuple Churn & Non-HOT GiST Spatial Index Thrashing (`30,000 Updates/sec`)**: In PostgreSQL's MVCC storage engine, every `UPDATE` allocates a brand-new tuple version and marks the old tuple dead (`1.8 million` dead rows generated every minute for just `60,000` couriers!). Worse, because the indexed `location` column changes on every ping, PostgreSQL **cannot perform HOT (Heap-Only Tuple) updates**—every single 2-second ping forces expensive R-tree **GiST bounding-box updates/page splits**, `>150 MB/s` of WAL bloat, and non-stop `autovacuum` contention that saturates disk IOPS and stalls the `600/sec` `ST_DWithin` lock scans!
2. **Global Blast Radius + Unbridged River Dispatches**: One shared DB couples all 5 cities into a single point of failure, and `ST_DWithin / <->` measures crow-flies geometry—dispatching couriers stranded on the opposite bank of a river with no nearby bridge.
- **The Fix**: **Split high-frequency ephemeral GPS telemetry from low-rate ACID state transitions**, and **isolate each city into its own cell**:
  - Stream the `30,000/s` GPS pings into **city-sharded in-memory Uber H3 Spatial Index nodes** (`60,000 couriers × 256 bytes = 15.4 MB` total RAM across all 5 cities, `0` disk IOPS, `18s` freshness cutoff) ranked by in-memory **OSRM road-network driving ETAs**.
  - Touch per-city **PostgreSQL** exclusively for discrete assignment transitions (`GO_ONLINE`, `OFFER_LEASE` with `lease_epoch`, `ACCEPT`, `COMPLETE`), slashing PostgreSQL writes from `30,000 heavy GiST spatial updates/s` down to `~1,500 tiny primary-key integer updates/s` (`>95%` IOPS reduction and `<2 ms` p99 commit latency!).

</details>

**Related lesson** · [Autoscaling and warm capacity](/architecture/19-autoscaling-and-warm-capacity)
