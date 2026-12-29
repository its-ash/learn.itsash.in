---
title: "IoT and telemetry ingestion"
description: "Survive reconnect storms without corrupting measurements."
section: "Design challenges"
tags: ["design challenges", "device buffer", "ingest gateway", "stream", "time-series store"]
---

# IoT and telemetry ingestion

Picture an industrial telemetry platform monitoring 500,000 factory floor turbines, cold-chain trucks, and power substation sensors. During normal operation, traffic is smooth, predictable, and easy to handle. Then a regional cellular carrier suffers a two-hour outage across 50,000 devices. Those sensors do not stop sampling — they spool every temperature, vibration, and pressure measurement onto local flash storage. The moment the cellular tower recovers, all 50,000 devices attempt to establish TLS handshakes simultaneously and dump two hours of buffered backlog as fast as their modems allow.

A naive setup that treats sensor ingestion like a standard web API collapses within seconds: TLS CPU spikes to 100%, database connection pools saturate, and — worst of all — an urgent live over-temperature alert from a turbine about to catch fire sits behind six million stale historical readings from two hours ago. A Principal Architect designs telemetry ingestion around **priority lane isolation**, **bitemporal timestamps**, **deterministic sequence deduplication**, and **edge-enforced backpressure**.

### Design Challenge Brief

Design an industrial telemetry and alerting platform where field sensors buffer readings locally during network blackouts and flush them upon reconnection:
- **Scale Target**: 500,000 active sensors emitting 1 reading every 10 seconds steady-state (50,000 readings/s), surviving a regional 1-hour blackout of 100,000 devices reconnecting within a 5-minute window.
- **Alert SLA**: Live threshold alerts (e.g., boiler pressure exceeding safety limits) must fire within **3 seconds p99**, even while millions of historical backfill readings are draining.
- **Correctness Guarantee**: Out-of-order and retried packets must never double-count aggregates, overwrite newer device shadow state with stale values, or trigger false live pages from hour-old anomalies.

Sketch the request path, identify the authoritative owner of live state versus time-series history, isolate one dependency you can remove from the critical alert path, and calculate exact broker and database capacity.

### Quick Thought Experiment

Can arrival order (`ingested_at`) at your cloud gateway stand in for observation time (`observed_at`), and what happens to your dashboard's "Current Turbine Temperature" widget if 10,000 offline sensors flush buffered packets from an hour ago directly into your latest-state store?

<details>
<summary>Check your reasoning</summary>

Arrival order never equals observation order whenever networks flap, mobile carriers queue packets, or sensors retry across multiple TCP connections. If your latest-state updater blindly overwrites device state on arrival, an hour-old buffered reading of `42°C` arriving two seconds after a fresh live reading of `108°C` silently masks an active overheating emergency! You must carry both `observed_at` and `ingested_at` and enforce monotonic timestamp compare-and-set (`incoming.observed_at > stored.observed_at`) on live device shadows.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Store the original sampling time and device sequence.|Pace reconnect uploads to protect live traffic.|Partition by device and separate backfill from current alerts.|Recompute affected time windows after late events." actions="Buffer,Ingest,Store,Alert" fork="2" branch="Alert queue" reason="Prioritize urgent data" steps="Device buffer/Ingest gateway/Stream/Time-series store"}
::

::mask-matrix{title="Sink behavior during a backfill drain" columns="Live alerts, Device shadow, Hourly rollups, Cold archive" rows="Fresh live readings,good;fires within 3s,good;newest observed wins,good;open window still filling,good;lands via Kafka Connect|Hour-old flush,good;backfill skips alert topic,warn;stale 42°C loses CAS,good;dirty buckets recomputed,good;immutable replay preserved|Duplicate retried packet,good;deduped by device seq,good;same seq replay safe,good;ReplacingMergeTree hides dupes,good;raw copy kept|Future-dated packet,idle;quarantined to skew DLQ,idle;nothing to overwrite,idle;no dirty bucket marked,idle;parked in DLQ topic"}
::

Separate the **control/alert fast lane** from the **historical backfill bulk lane** at the very first edge hop. Stamp every payload with both `observed_at` (device monotonic clock anchored to GPS/NTP) and `ingested_at` (gateway wall clock), plus a `(device_id, boot_generation, sequence_number)` tuple for idempotent deduplication. Route fresh readings and threshold breaches to a dedicated low-latency Kafka topic while pacing historical drain chunks via per-device token buckets so backfill never starves live alerts.

### Concrete Traffic & Drain Path Summary

- **Live Fast Path (`< 3s` p99)**: `Field Sensor` → `Envoy mTLS / EMQX` → `Go Ingest Gateway (Live Token Bucket)` → `Kafka (telemetry.live.v1)` → `Apache Flink (Event-Time Alerting)` + `Redis Cluster (Monotonic Shadow CAS)` → `PagerDuty / Dashboard WebSocket`.
- **Paced Backfill Bulk Path**: `Field Sensor Flash Ring` → `Envoy mTLS` → `Go Ingest Gateway (Backfill Token Bucket: 1 batch / 2s)` → `Kafka (telemetry.backfill.v1)` → `Bulk Sink Worker (10k–50k row batches)` → `ClickHouse ReplacingMergeTree` + `S3 Parquet Cold Archive` + `Redis Dirty-Bucket Set (5-min Rollup Recompute)`.

</details>

## Production Topology & Component Wiring

A production telemetry pipeline separates connection termination, priority routing, stream buffering, hot state, and columnar time-series storage so no reconnect storm reaches disk unchecked:

1. **Field Device Ring Buffer**: Each embedded sensor writes measurements to a local circular flash buffer (LittleFS or SQLite WAL on industrial gateways). Payloads are encoded in compact Protobuf frames carrying `device_id`, `boot_gen`, `seq_no`, `observed_at_ms`, `priority_class` (`LIVE_ALERT`, `LIVE_TELEMETRY`, or `BACKFILL`), and sensor key-values. Devices apply **randomized reconnect jitter** (0 to 120 seconds) plus exponential backoff when carrier signal returns.
2. **Edge TLS & MQTT/gRPC Termination (Envoy + EMQX Cluster)**: Field devices connect over MQTT 5.0 (for constrained MCUs) or bidirectional gRPC over HTTP/2 (for industrial gateways) with mTLS client certificates. Envoy terminates TLS using ECDSA P-256 session tickets (avoiding full handshakes on brief flaps) and forwards frames to a stateless **EMQX** or Go **Ingest Gateway** pool.
3. **Stateless Ingest Gateway & Priority Classifier**: The Ingest Gateway validates schema, stamps `ingested_at_ms`, checks clock skew (`observed_at_ms` more than 5 minutes in the future is quarantined to a `clock-skew-dlq` topic), and enforces **dual token-bucket rate limits** per device: live readings pass unimpeded up to 2 msg/s, while `BACKFILL` batches are throttled to 1 batch (100 readings) every 2 seconds via HTTP 429 / MQTT `QUOTA_EXCEEDED` backpressure.
4. **Dual-Topic Kafka Backbone**: Instead of a single shared queue where bulk uploads bury live alerts, the gateway publishes to two isolated Kafka topics partitioned by `hash(device_id)`:
   - `telemetry.live.v1` (64 partitions, memory-resident page cache, consumed immediately by the Alert Engine and Device Shadow updater).
   - `telemetry.backfill.v1` (128 partitions, high-throughput LZ4-compressed batches, consumed at a controlled pace by bulk writers).
5. **Stream Alert Engine & Device Shadow (Apache Flink + Redis Cluster)**: Flink consumes `telemetry.live.v1` using **event-time watermarks** with bounded lateness. It evaluates stateful threshold rules (e.g., 3 consecutive readings over 95°C) and emits incidents to PagerDuty/WebSockets without waiting on the time-series database — **removing the analytical database as a dependency on the critical alert path**. Simultaneously, Redis Cluster stores each device's latest shadow state (`HSET shadow:{device_id}`), conditionally updating only when incoming `observed_at_ms` exceeds the stored timestamp via a Lua compare-and-set check.
6. **Time-Series & Cold Storage (TimescaleDB / ClickHouse + S3 Parquet)**: Bulk consumers batch 5,000–20,000 records per insert into **ClickHouse** (`ReplacingMergeTree` ordered by `(tenant_id, device_id, observed_at_ms)` using `seq_no` for background deduplication). Raw immutable batches also stream via Kafka Connect to **S3** in Zstandard-compressed Parquet files partitioned by `date` and `hour` for regulatory audit and ML replay.
7. **Late-Window Rollup Recomputer**: When `telemetry.backfill.v1` delivers records whose `observed_at_ms` falls into an already-closed hourly aggregate window, the writer marks `(tenant_id, device_id, hour_bucket)` dirty in a Redis Set. A background rollup worker recomputes only those dirty hourly buckets in ClickHouse every 5 minutes.

### End-to-End Write Ownership & Dependency Removal

| Data Artifact | Single Authoritative Owner | Consistency & Ordering Rule | Failure Detection & Recovery Verification |
| :--- | :--- | :--- | :--- |
| **Raw Buffered Sample** | Field Device Flash Ring Buffer | Strictly ordered per `(device_id, boot_gen, seq_no)` until gateway `ACK` | Detect gap in `seq_no` per `(device_id, boot_gen)`; verify zero unacked flash pages post-drain |
| **Live Threshold Incident** | Apache Flink (`telemetry.live.v1` state) | Event-time watermark (`30s` bound); **Time-Series DB removed from path!** | Synthetic canary sensor injects breach every `10s`; page SRE if end-to-end canary alert > `3s` |
| **Current Device Shadow** | Redis Cluster (`shadow:{device_id}`) | Atomic Lua update iff `new.observed_at_ms > curr.observed_at_ms` | Compare shadow `ingested_at` vs `observed_at` lag distribution across connected fleet |
| **Historical Series & Rollups** | ClickHouse `ReplacingMergeTree` + S3 Parquet | Eventual deduplication on `(device_id, observed_at_ms, boot_gen, seq_no)` | Reconcile hourly row count against gateway accepted counter + dirty-bucket queue reaching `0` |

## Technology Choices & Critical Parameters

| Layer | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Edge TLS & Broker** | Envoy + EMQX 5 | `max_connections=250000` per node, TLS session ticket TTL `12h`, MQTT `keepalive=60s`, `receive_maximum=16` in-flight QoS 1 packets | Without TLS session resumption and reconnect jitter, 100k simultaneous RSA handshakes peg CPU at 100% and trigger TCP SYN drop queues. |
| **Ingest Rate Limiter** | Go Gateway + Local Token Bucket | Live bucket: `rate=2/s, burst=10`; Backfill bucket: `rate=50 readings/s (1 batch/2s)`, `max_payload_bytes=65536` | Without separate live vs backfill quotas, draining 2 hours of flash buffer starves live heartbeat packets on the same device or gateway. |
| **Streaming Bus** | Apache Kafka (KRaft) | `acks=all`, `min.insync.replicas=2`, `compression.type=lz4`, `linger.ms=20`, `batch.size=131072`, partition key=`device_id` | Partitioning randomly instead of by `device_id` scrambles per-device ordering and forces cross-node distributed locks during deduplication. |
| **Hot Device Shadow** | Redis Cluster 7 | `maxmemory-policy=noeviction`, conditional Lua timestamp check (`new_ts > curr_ts`), ~320 bytes/device hash + 80 bytes dict/jemalloc overhead | Using `SET` blindly without comparing `observed_at_ms` causes delayed backfill packets to roll the dashboard's "current temperature" backward by an hour. |
| **Time-Series Store** | ClickHouse MergeTree | `ReplacingMergeTree(ingested_at_ms)`, `ORDER BY (tenant_id, device_id, observed_at_ms, boot_gen, seq_no)`, batch insert `>=10000` rows, `parts_to_throw_insert=300` | Inserting 1 row per HTTP request into ClickHouse creates thousands of tiny disk parts per second, triggering `Too many parts` exceptions and halting writes. |
| **Stream Processor** | Apache Flink | Event-time watermark lag `30s`, RocksDB incremental checkpoints every `60s`, side-output tag `late-events` for records older than `15m` | Holding unbounded window state in RAM waiting for multi-hour offline devices exhausts Flink TaskManager heap and crashes the checkpoint loop. |

## Capacity & Sizing Math

Let us size for **500,000 active industrial sensors** with a **100,000-device 1-hour regional blackout recovery**:

| Metric / Tier | Calculation Formula | Raw Output | Production Provisioned Target (with Safety Headroom) |
| :--- | :--- | :--- | :--- |
| **Steady Live Ingress** | `500,000 devices / 10s` × `180 B` Protobuf | `50,000 msg/s` (`9 MB/s`) | `150,000 msg/s` gateway capacity across 6 Envoy + Go pods |
| **1-Hour Outage Backlog** | `100,000 offline devices × 360 samples/hr` | `36,000,000 readings` (`6.48 GB`) | Paced over `12 min` (`720s`) = `+50,000 backfill msg/s` |
| **Combined Recovery Peak** | `50,000 live + 50,000 paced backfill` | `100,000 msg/s` (`18 MB/s` raw, `~7 MB/s` LZ4) | `2×` steady load instead of `12×` unthrottled (`600k/s`) spike |
| **Kafka 7-Day Storage** | `50k/s × 86,400s × 7d × 75B LZ4 × RF=3` | `6.80 TB` across cluster | **6 Kafka brokers × 2 TB NVMe** (`12 TB` total, `1.75×` headroom) |
| **Redis Device Shadow RAM** | `500k × (280B hash + 90B metadata)` + `1.8 GB` dedup/dirty sets | `~1.99 GB` primary × `1.3` frag × `2` replicas = `5.17 GB` | **3 shards × 2 nodes × 4 GB RAM** (`24 GB` total for CoW fork safety) |
| **ClickHouse 90-Day Hot** | `4.32B rows/day × 22B columnar × 90d × 2 replicas` | `17.1 TB` compressed | **4 ClickHouse nodes (2 shards × 2 replicas) × 8 TB NVMe** (`32 TB`) |

### Step-by-Step Sizing Walkthrough

- **Steady-State Throughput**:
  - 500,000 devices × 1 reading per 10 seconds = **50,000 readings/s**.
  - Compact Protobuf payload: 120 bytes measurement + 60 bytes framing/metadata = **180 bytes/reading**.
  - Steady ingress bandwidth: 50,000 × 180 bytes = **9 MB/s (72 Mbps)** raw; ~3.5 MB/s on Kafka disk with LZ4 batch compression.
- **Reconnect Storm & Backfill Drain**:
  - 100,000 offline devices × 360 readings/hour = **36,000,000 buffered readings** (~6.48 GB raw).
  - If drained completely unthrottled in 60 seconds, spike rate = 36,000,000 / 60 = **600,000 extra readings/s** (12× steady load!).
  - With edge pacing (`50 backfill readings/s` max per device, staggered across a **12-minute drain target**): 36,000,000 / 720 seconds = **50,000 backfill readings/s**.
  - Combined peak during paced recovery: 50,000 live + 50,000 backfill = **100,000 readings/s** (only a clean, predictable 2× steady load).
- **Kafka Cluster Sizing**:
  - Peak write rate: 100,000 readings/s × 180 bytes = **18 MB/s** uncompressed (~7 MB/s LZ4).
  - With replication factor `RF=3` and 2 consumer groups (Flink + ClickHouse sink), broker disk write = 21 MB/s aggregate and network egress = 42 MB/s.
  - 7-day retention on Kafka: 50,000/s × 86,400 s × 7 days × 75 bytes compressed × 3 replicas = **6.8 TB** total NVMe across **6 Kafka brokers** (~1.13 TB used per broker; provision **2 TB NVMe per broker** for 1.75× headroom).
- **Redis Device Shadow RAM**:
  - 500,000 device shadow hashes × (280 bytes fields + 90 bytes Redis key/dict/jemalloc metadata) = **185 MB raw**.
  - Add 24-hour dirty-window tracking + recent deduplication bloom/ring buffers (~1.8 GB) × 1.3 fragmentation × 2 (primary + replica) = **~5.2 GB total** → three **4 GB Redis shards** (12 GB cluster) easily absorbs BGSAVE Copy-on-Write fork spikes.
- **ClickHouse Time-Series Storage**:
  - 4.32 billion readings/day × ~22 bytes/row (Delta + Gorilla + ZSTD columnar compression on numeric series) = **95 GB/day** compressed.
  - 90 days hot NVMe retention = **8.55 TB** × 2 replicas = **17.1 TB** across a 4-node (2 shards × 2 replicas) ClickHouse cluster with 8 TB NVMe per node.

## Failure Modes: What Happens When You Skip This

1. **Unpaced Reconnect Thundering Herd & TLS Exhaustion**:
   - *Trigger*: A cellular tower reboots and 100,000 sensors immediately retry TCP + mTLS handshakes at millisecond zero with no jitter.
   - *Exact Cascade*: Load balancer SYN queues overflow, Envoy CPU pegs at 100% computing asymmetric TLS handshakes, client 5-second timeouts expire mid-handshake, and devices enter a synchronized retry storm that locks out healthy live sensors for 40 minutes.
   - *Architectural Fix*: Enforce firmware-level **full jitter exponential backoff** (`random(0, min(120s, base * 2^attempt))`), enable **TLS 1.3 session tickets**, and shed excess new TCP connections at Envoy with circuit-breaker connection caps while keeping established live MQTT sessions priority-pinned.
2. **Row-by-Row Time-Series Write Collapse**:
   - *Trigger*: Developers configure ingestion workers to execute individual `INSERT` statements (or tiny 10-row batches) into ClickHouse or TimescaleDB for every incoming MQTT packet.
   - *Exact Cascade*: At 100,000 readings/s, ClickHouse creates thousands of unmerged storage parts per second; background compaction IOPS hit 100%, `parts_to_throw_insert=300` trips within 12 seconds, all database writes fail, and Kafka consumer lag balloons into the tens of millions.
   - *Architectural Fix*: Decouple ingestion via Kafka and flush in **micro-batches of 10,000–50,000 rows** (or every 1 second) from dedicated sink workers so storage engines write sequential, pre-sorted immutable blocks.
3. **Device Reboot Sequence Collision (Silent Data Loss)**:
   - *Trigger*: Deduplication relies solely on `(device_id, seq_no)`, where `seq_no` is an integer stored in volatile MCU RAM that resets to `1` whenever a sensor loses battery power.
   - *Exact Cascade*: Sensor #4421 reboots at 14:10 and emits `seq_no=1..500`. Because `seq_no=1..500` already existed from last week (or earlier today), the deduplicator silently drops 83 minutes of real post-reboot measurements as "duplicates."
   - *Architectural Fix*: Persist an incrementing **`boot_generation`** counter in non-volatile EEPROM/flash on every startup (or generate a random 64-bit `boot_nonce` from hardware RNG) and deduplicate on `(device_id, boot_generation, seq_no)`.
4. **Stale Backfill Triggering Midnight False Pages**:
   - *Trigger*: The alerting service evaluates threshold rules against every message arriving on a single unified telemetry stream without distinguishing event time from ingestion time.
   - *Exact Cascade*: A refrigerated truck drives out of cell coverage while loading cargo (door open, temperature briefly 14°C), cools down to -18°C five minutes later while still offline, and reconnects 3 hours later. The alert engine sees the 3-hour-old 14°C packet arrive and pages the on-call logistics operator for a "live spoilage emergency" on a truck currently sitting safely at -18°C.
   - *Architectural Fix*: Split **real-time threshold paging** (evaluated only if `ingested_at - observed_at < 5 minutes` or current device shadow is still in breach) from **historical compliance incident logging** (recording that an excursion occurred between 11:02 and 11:07).

## 💡 Tips & Tricks

- **Latency**: Always have sensors tag urgent threshold crossings locally at the edge (`priority=LIVE_ALERT`) and transmit their **latest live sample first** (LIFO for the single newest state, FIFO batched chunks for historical flash buffer) immediately upon reconnect so operators see current reality within 1 second.
- **Sizing**: Batch 50–200 historical readings into a single compressed Protobuf envelope on the device during backfill drain; per-message framing, Kafka headers, and ACK overhead drop by 95% compared to sending 200 individual MQTT packets.
- **Operations**: Track **two distinct lag metrics** on your dashboards: *Live Alert Ingestion Lag* (`now - observed_at` on the live topic, alert if p99 > 3s) and *Backfill Drain Age* (oldest buffered timestamp still arriving, expected to spike during outage recovery without paging SREs).
- **Cost**: Use Gorilla/XOR delta-of-delta encoding and columnar storage (ClickHouse or Parquet) rather than JSON documents in MongoDB/Elasticsearch; numeric sensor telemetry compresses 10×–18× smaller when sorted by `(device_id, observed_at)`.
- **Security**: Provision unique per-device X.509 client certificates burned into hardware TPM/secure elements (`CN = device_id`) and enforce Envoy mTLS subject-to-payload binding so a single extracted sensor credential can never spoof readings or alerts for the other 499,999 industrial turbines.
- **Safety**: Quarantine future-dated timestamps (`observed_at > ingested_at + 300s`) instead of writing them directly into your main table; a single broken RTC chip emitting year `2099` will stay pinned as the "latest reading" forever in `MAX(observed_at)` queries and corrupt partition pruning.

### Edge vs Cloud Trade-off Comparison

| Design Choice | Naive Single-Queue HTTP + JSON | Principal Dual-Lane MQTT/gRPC + Kafka + ClickHouse |
| :--- | :--- | :--- |
| **Wire Protocol** | Verbose JSON over fresh TLS 1.2 POST (`~1.2 KB/sample`) | Persistent mTLS / Session-Ticket Protobuf batches (`~180 B/sample`) |
| **Reconnect Behavior** | Immediate unthrottled dump starves live alerts | Full-jitter backoff + isolated `BACKFILL` token bucket (`50 msg/s`) |
| **Deduplication Key** | Volatile `seq_no` (collides on power loss) | `(device_id, non_volatile_boot_gen, seq_no)` |
| **Alert Dependency** | Polls Time-Series DB every 30s (fails under write load) | Stream-evaluated on `telemetry.live.v1` in Flink (`< 3s` p99, zero DB dependency) |
| **Late Data Handling** | Overwrites live gauge backward or drops late rows | Monotonic Lua shadow CAS + debounced 5-min dirty-bucket rollup recompute |

## ⚠️ Edge Cases & Gotchas

- **Clock Drift Without NTP**: Constrained sensors waking from deep sleep before acquiring an NTP sync often emit Unix epoch `1970-01-01` (`observed_at = 0..120s`). Have the firmware transmit `uptime_ms_since_sample` when unsynced so the Ingest Gateway can reconstruct `observed_at ≈ ingested_at - uptime_delta_ms` and flag the record `clock_estimated=true`.
- **High-Cardinality Tag Explosion**: Attaching dynamic strings like `firmware_build_sha`, `gps_lat_lon_exact`, or `request_uuid` as indexed series labels in Prometheus/InfluxDB causes inverted-index RAM explosion (millions of series churn). Keep high-cardinality fields as regular non-indexed columns in ClickHouse/TimescaleDB and index only stable identity `(tenant_id, device_id)`.
- **Shadow State Regression**: If two Ingest Gateway pods process a live packet (`t=10:05:00`) and a delayed retry packet (`t=10:04:30`) concurrently, a naive read-then-write in application memory races and overwrites `10:05:00` with `10:04:30`. Enforce monotonicity atomically inside Redis via a single Lua script comparing `ARGV[1] > redis.call('HGET', KEYS[1], 'observed_at')`.
- **Late-Data Rollup Thrashing**: Recomputing an entire 24-hour materialized aggregate synchronously on *every* late-arriving backfill packet multiplies database CPU by 1,000× during a reconnect storm. Debounce dirty `(device_id, hour_bucket)` keys in a Redis Set and recompute affected buckets once every 5 minutes in bulk.
- **Cellular NAT Port Exhaustion & Keepalive Storms**: Industrial cellular carriers (CGNAT) aggressively drop idle TCP/MQTT connections after `45–90 seconds`, yet setting MQTT `keepalive = 5s` across 500,000 devices generates `100,000 PINGREQ/s` of pure empty radio chatter and drains remote battery packs. Tune MQTT `keepalive = 55s` (comfortably below carrier 60–90s NAT timeouts) and use MQTT 5.0 `Session Expiry Interval` so brief radio handoffs resume without re-subscribing or losing QoS 1 state.
- **Poison Firmware Payload Blocking Partition Progress**: A bad OTA firmware update on 2,000 sensors emitting malformed NaN floats or truncated Protobuf frames can trap a Kafka consumer in an infinite crash-restart loop, freezing all healthy devices sharing those partitions. Deserialize inside a non-blocking handler that routes unparseable frames immediately to `telemetry.poison.dlq` tagged with `firmware_version` and `device_id`, advancing the partition offset cleanly.

### Operational Runbook: Outage Detection & Recovery Verification

1. **Detecting a Regional Blackout vs Platform Outage**: Monitor *Connected Fleet Ratio by Carrier/Region* alongside *Canary Synthetic Heartbeat Latency*. If 80,000 devices on Carrier X drop offline simultaneously while synthetic probes and Carriers Y/Z remain at `< 200 ms`, classify as external carrier blackout and pre-warm backfill sink worker replicas before reconnection begins.
2. **Containing Reconnect Blast Radius**: Verify Envoy circuit breakers (`max_pending_requests`, TLS handshake concurrency limit) and Ingest Gateway `BACKFILL` token buckets hold live topic consumer lag (`telemetry.live.v1`) below `1 second` throughout the drain window.
3. **Verifying Complete Recovery**: Confirm (a) connected device count returns within `99.8%` of pre-outage baseline, (b) `telemetry.backfill.v1` lag returns to `0`, (c) ClickHouse dirty hourly-rollup set in Redis drains to `0`, and (d) per-device sequence-gap audit reports zero unrecovered flash segments.

## 🧠 Spot the Architecture Flaw

An IoT team deploys a fleet of **200,000 smart electricity meters**, each reporting 1 JSON payload (500 bytes) every 15 seconds. All meters publish through AWS NLB to 12 Node.js ingestion pods, which validate the JSON and execute a direct parameterized `INSERT INTO meter_readings ... ON CONFLICT (device_id, seq_no) DO NOTHING` into a single hefty Primary PostgreSQL instance (`64 vCPU, 256 GB RAM, max_connections=500`, each Node pod configured with a 40-connection pool). During normal days, CPU sits comfortably at 35%.

After a 45-minute regional substation fiber cut affecting **80,000 meters**, connectivity returns. Every meter immediately flushes its buffered readings at up to 20 HTTP POSTs/second (1 reading per POST). Within 18 seconds, live grid-overload alerts stop firing across the entire country — including unaffected regions. **Calculate why this collapses and name the architectural fixes.**

<details>
<summary>Check your reasoning</summary>

1. **The Peak RPS Explosion**: Normal load is 200,000 / 15 = **13,333 inserts/s**. When 80,000 meters reconnect without jitter or backfill rate-limiting and each fires 20 single-reading POSTs/s, ingress jumps by **1,600,000 requests/s** (120× normal load) for 80,000 × 180 buffered readings = 14.4 million rows.
2. **Connection Pool & B-Tree IOPS Collapse**: Twelve Node pods × 40 connections = **480 active Postgres connections** (right under `max_connections=500`, leaving zero headroom if HPA scales Node pods to 15, which immediately triggers `FATAL: sorry, too many clients already`). Worse, `ON CONFLICT (device_id, seq_no)` forces Postgres to probe a massive multi-terabyte B-Tree unique index for random historic `(device_id, seq_no)` keys not in shared buffers, turning sequential writes into random disk reads and saturating NVMe IOPS and WAL lock contention.
3. **Head-of-Line Global Outage**: Because unaffected live meters and reconnecting backfill meters share the exact same HTTP pool and synchronous Postgres write path, all 480 database connections block on slow B-Tree page reads, starving live grid-overload alerts nationwide.
4. **The Fix**: Add **firmware reconnect jitter + batching** (100 readings per compressed Protobuf POST), enforce **edge backfill token-bucket pacing** at the Ingest Gateway, decouple ingestion from storage with **two Kafka topics** (`live` vs `backfill`), evaluate live grid alerts directly off the `live` stream in memory/Flink, and bulk-insert batches of 20,000 rows into a partitioned time-series engine (TimescaleDB hypertables or ClickHouse `ReplacingMergeTree`).

</details>

**Related lesson** · [API gateways](/architecture/59-api-gateways)
