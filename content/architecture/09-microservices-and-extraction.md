---
title: "Microservices and extraction"
description: "Split a workload with independent scaling needs."
section: "Architecture patterns"
tags: ["architecture patterns", "catalog", "event log", "image service", "object store"]
---

# Microservices and extraction

Imagine a marketplace catalog team running a clean modular monolith. Updating product titles, SKUs, and prices consumes minimal CPU and commits in `5 ms`. Then enterprise merchants begin bulk-uploading raw 20-megapixel studio photographs—twenty photos per product. Every uploaded photo must be:

- auto-oriented and stripped of private GPS EXIF tags,
- color-converted to sRGB,
- encoded into four modern WebP/AVIF resolutions (`thumb`, `card`, `zoom`, `retina`).

### The mental model: extract when resource needs diverge

Within minutes of a seller batch import, `60` concurrent image uploads peg all `8` vCPUs on every monolith pod at `100%` and spike native heap allocations by `4 GB`, starving lightweight `GET /products` buyer requests and causing Kubernetes liveness probes to kill and restart catalog pods across the cluster.

Scaling the entire monolith `10×` just to buy AVIF-encoding CPU cores duplicates massive ORM heaps and PgBouncer pools wastefully.

This exact asymmetry—**cheap, latency-critical transactional state vs heavy, CPU-bound, memory-spiking, asynchronously retryable media compute**—is the textbook engineering trigger to **extract a microservice**.

::request-flow{notes="Save a product revision without waiting for image conversion.|Publish a job that names the exact source revision.|Retry conversion independently of catalog availability.|Store each output under a revision-specific key." actions="Publish,Consume,Store,Index" fork="2" branch="Search indexer" reason="Consume the same event" steps="Catalog/Event log/Image service/Object store"}
::

::scale-bars{title="Monolith pod pressure during a seller batch import" bars="Catalog write commits,5,5 ms per transaction (cheap)|Image transcode vCPUs,100,60 uploads peg all 8 vCPUs (bottleneck)|Native heap per transcode pod,25,+4 GB spike on 16 GB pods"}
::

<details>
<summary>Check your reasoning: If a seller uploads Photo A (`rev-1`) and 2 seconds later replaces it with Photo B (`rev-2`), can a delayed worker finishing `rev-1` overwrite the newer photo?</summary>

Yes—if your worker writes to a mutable object key like `products/99/latest.avif` or updates the catalog row unconditionally! To prevent out-of-order worker races (and enable safe parallel canary runs during extraction), every derived object key **must embed the immutable source revision** (`products/99/rev-2/card.avif`), and the Catalog update must guard monotonicity atomically: `UPDATE products SET active_image_rev = 2 WHERE id = 99 AND active_image_rev < 2`.

</details>

## Production Topology & Component Wiring

A Principal-grade microservice extraction isolates **network payload paths**, **compute instance families**, and **failure blast radii** simultaneously:

1. **Zero-Copy Direct Ingress to Object Storage**
   - **Seller Client → Catalog API (`POST /products/99/images/upload-ticket`)**: Catalog authenticates the merchant, allocates monotonic `image_revision = 42` in Primary PostgreSQL (`media_status = 'AWAITING_UPLOAD'`), and returns an **AWS S3 / Cloudflare R2 Presigned `PUT` URL** (`TTL = 300s`, enforced `content-length-range: 1024..26214400` bytes) scoped strictly to `s3://raw-media/products/99/rev-42/source`.
   - **Seller Client → S3 Edge**: The `12 MB` raw photograph uploads directly from the seller's browser to S3. **Zero raw image bytes ever touch NGINX or Catalog API memory!**
2. **Revision Commit & Durable Job Contract**
   - Upon upload completion, **Catalog Service** commits the revision metadata + an outbox row (`CatalogImageUploaded.v1` carrying `product_id: 99`, `revision: 42`, `raw_bucket`, `raw_key`, `expected_sha256`) in one `4 ms` PostgreSQL transaction.
   - **Outbox Relay / Debezium → Apache Kafka (`catalog.image-jobs.v1`, `48` partitions, key = `product_id`)**: Keying by `product_id` keeps sequential edits to one product ordered while distributing bulk imports across up to `48` concurrent worker pods.
3. **Extracted Compute Microservice (`svc-image-transcoder`)**
   - Runs on **ARM64 compute-optimized nodes (`c7g.2xlarge`, 8 vCPU / 16 GB RAM)** in an isolated Kubernetes node pool, autoscaled via **KEDA** based on Kafka partition lag (`lagThreshold = 20`).
   - Streams `s3://raw-media/products/99/rev-42/source` over an **AWS S3 Gateway VPC Endpoint**, validates magic bytes and pixel dimensions (`<= 100 MP`) before buffer allocation, runs `libvips` pipeline transcoding, and writes immutable outputs to `s3://public-cdn/products/99/rev-42/{thumb,card,zoom,retina}.avif` with `Cache-Control: public, max-age=31536000, immutable`.
4. **Downstream Fan-Out (`Catalog` + `Search Indexer` Fork)**
   - `svc-image-transcoder` publishes `CatalogImageReady.v1` (`product_id: 99`, `revision: 42`, `variants`, `blurhash`, `dimensions`).
   - **Catalog Service** advances `active_image_rev = 42` conditionally (`WHERE active_image_rev < 42`).
   - **Search Indexer** independently consumes the exact same `CatalogImageReady.v1` event stream to update Elasticsearch/OpenSearch product cards without any synchronous coupling to either service.

### Safe Extraction Rollout Sequence (Strangler Fig Pattern)

Never extract a microservice via a Friday night big-bang cutover. Execute four reversible phases:

- **Phase 1 (Interface Seam)**: Isolate image processing behind an async internal event queue *inside* the monolith first so callers already tolerate `PENDING → READY` eventual consistency.
- **Phase 2 (Shadow Verification)**: Deploy `svc-image-transcoder` consuming `5%` of real Kafka events into a `s3://shadow-cdn/` bucket; automatically compare output byte size, resolution, and SSIM perceptual similarity score (`>= 0.99`) against monolith outputs.
- **Phase 3 (Canary Cutover)**: Shift live pointer publication by `product_id % 100` (`1% → 10% → 50% → 100%`) via feature flag while keeping old monolith workers paused on standby for instant 10-second rollback.
- **Phase 4 (Decommission)**: Delete `libvips` native C dependencies from the Catalog container image after 14 clean production days, shrinking the Catalog image from `1.1 GB` to `45 MB`.

### Pre-Extraction Checklist: Five Gates Before Cutting a Network Boundary

Before writing a single Dockerfile for a new microservice, a Principal Architect requires concrete answers to five operational gates:

| Extraction Gate | Question You Must Answer With Data | Red Flag That Means "Do Not Extract Yet" |
|---|---|---|
| **1. Data Ownership** | Which tables move 100% exclusively to the new service? | Both the monolith and new service still need direct SQL read/write access to `products`. |
| **2. Call Cardinality** | Does extraction replace `1` async event or `40` synchronous loop calls? | Callers invoke the function inside a `for` loop while rendering search result lists. |
| **3. Failure Independence** | If the new service goes 100% dark for 15 minutes, does core checkout survive? | Core monolith endpoints return HTTP `500` whenever the extracted service restarts. |
| **4. Ordering & Idempotency** | How do out-of-order deliveries and duplicate retries converge to identical state? | Output objects overwrite mutable filenames (`thumb.webp`) with no revision guard. |
| **5. Operational Readiness** | Do you have dedicated dashboards, DLQ replay tooling, and KEDA autoscaling wired? | Logs land only on pod stdout and failed jobs disappear silently on container exit. |

### Versioned Event Contract Evolution (`v1` → `v2`)

Once `Catalog` and `svc-image-transcoder` deploy on independent schedules, the Kafka message contract is their **only shared surface**:

1. **Additive Changes Stay in `v1`**: Adding optional `"focal_point_x": 0.5` defaults cleanly to center-crop (`0.5`) on older worker pods during a rolling deploy.
2. **Breaking Changes Dual-Publish**: If color-space rules or bucket topology change fundamentally, `Catalog` emits `CatalogImageUploaded.v2` alongside `.v1` (or bumps a version union) until `100%` of consumers migrate and commit `.v2` offsets.
3. **Immutable Output Isolation**: Derived S3 keys include both product revision and pipeline schema (`products/99/rev-42/p1/card.avif`), enabling effortless background re-transcoding of the entire 10-million-product catalog whenever a new codec (e.g., AVIF / JPEG XL tuning) launches!

## Technology Choices & Critical Parameters

Replacing in-process execution with an asynchronous compute microservice demands strict tuning across storage, broker polling, and native C memory bounds:

| Component & Tool | Critical Parameter | Production Setting | What Breaks at the Limit / Why It Matters |
|---|---|---|---|
| **S3 Presigned PUT** | `content-length-range` & `TTL` | `1 KB – 25 MB`, `300s` expiry | Blocks attackers from uploading a `100 GB` file using a valid presigned URL to blow up storage bills or crash workers. |
| **Kafka (`image-jobs.v1`)** | `num.partitions` | `48` partitions (`key = product_id`) | Partition count sets the hard ceiling on parallel consumers in one consumer group; `6` partitions would cap horizontal scaling at `6` pods! |
| **Kafka Consumer (Worker)** | `max.poll.records` & `max.poll.interval.ms` | `max.poll.records = 4`, `interval = 180000` (3m) | Default `max.poll.records = 500` × `0.5s/image` = `250s` processing loop, causing heartbeat timeouts and infinite consumer group rebalance storms! |
| **libvips Native Engine** | `VIPS_CONCURRENCY` & Max Pixels | `1` thread per worker slot; `<= 100,000,000` px | Prevents decompression-bomb PNGs (`50 KB` file declaring `60,000 × 60,000` px = `14.4 GB` raw RGBA bitmap) from OOM-killing worker nodes. |
| **Native Allocator (Linux)** | `MALLOC_ARENA_MAX` or `jemalloc` | `MALLOC_ARENA_MAX=2` (or `LD_PRELOAD=libjemalloc`) | Default glibc malloc creates `8 × vCPU` arenas that fragment and retain gigabytes of freed image buffers as resident RSS until OOM-killed! |
| **KEDA Autoscaler** | `lagThreshold` & `cooldownPeriod` | Scale at `16` msgs/partition; `180s` cooldown | Pre-scales compute pods as soon as upload bursts arrive rather than waiting for 5-minute trailing CPU averages. |
| **Dead Letter Queue** | `max_attempts` → `image-jobs.dlq` | `3` attempts (`2s, 10s, 30s` backoff), then DLQ | Isolates corrupted camera RAW/TIFF headers immediately instead of letting one poison file crash-loop every worker pod in turn. |

## Capacity & Sizing Math

Let us size the extracted `svc-image-transcoder` fleet for a peak marketplace onboarding surge of **60 raw photo uploads/second** (average raw upload `8 MB`, outputting 4 AVIF variants totaling `650 KB`):

### 1. Compute Core & Pod Fleet Math
- Benchmarking `libvips` on Graviton3 ARM64: decoding one `8 MB` 20-MP JPEG + generating 4 AVIF resolutions consumes **`0.50 CPU-seconds`** and **`280 MB` peak working RAM** per active transcode slot.
- Raw steady-state CPU cores required at `60 images/s`:
  - `60 uploads/s × 0.50 CPU-s =` **`30.0` continuously busy cores**.
- Adding `70%` target CPU utilization ceiling (preventing Linux CFS scheduler throttling spikes) and `1.4×` burst absorption margin:
  - `(30.0 / 0.70) × 1.4 =` **`60.0 vCPUs`**.
- **Fleet Layout**: Deploy **8 worker pods** (`8 vCPU / 8 GB RAM` each = `64 vCPUs` total), each running **`6` concurrent transcode slots** (`48` total slots mapped cleanly across `48` Kafka partitions).
- **Pod Memory Safety Margin**: `6 slots × 280 MB + 450 MB runtime/OS overhead =` **`2.13 GB` peak RSS** per pod—leaving nearly **`4×` headroom** under the `8 GB` container memory limit!

### 2. Network & NAT Bandwidth Math (The Hidden $55k Trap)
- **Catalog API Bandwidth Before vs After**:
  - *Before Extraction (proxying uploads through API)*: `60/s × 8 MB = 480 MB/s` (`3.84 Gbps`) ingress + `480 MB/s` egress to S3 = **`7.68 Gbps` NIC load** on Catalog pods.
  - *After Presigned S3 Extraction*: Catalog API only processes `60 RPS × 1.5 KB JSON =` **`90 KB/s` (`0.72 Mbps`)**—a **`5,333×` bandwidth reduction** on the transactional tier!
- **Worker S3 Transfer**:
  - Workers pull `60 × 8 MB = 480 MB/s` (`1.24 PB/month` at sustained load, or `~125 TB/month` at 10% daily duty cycle) from S3 and push `39 MB/s` of AVIF outputs.
  - Routing `125 TB/month` through an AWS Managed NAT Gateway (`$0.045/GB`) would burn **`$5,625/month`** (or `$55,800/mo` at 100% duty cycle) purely in NAT fees! Attaching a **free S3 Gateway VPC Endpoint** in the worker subnet drops that S3 network fee to **`$0.00`**.

### 3. Outage Survival & Backlog Drain SLA
- Suppose **Catalog Service** stays `100%` up while `svc-image-transcoder` loses an entire AZ (`3` of `8` pods drop temporarily before KEDA replaces them → `5` pods / `40 vCPUs` surviving = `80 images/s` max capacity).
- Even degraded at `5/8` fleet strength, capacity (`80/s`) exceeds peak demand (`60/s`) by `+20 images/s` (`0` backlog growth!).
- If `100%` of image workers were paused for **10 minutes** during an emergency deployment (`60/s × 600 s = 36,000` queued images), all `8` pods (`64 vCPUs` → `~108 images/s` max burst capacity minus `60/s` live arrivals = **`48 images/s` net catch-up**) drain the entire 10-minute backlog in **`36,000 / 48 = 750 seconds` (`12.5 minutes`)** with zero failed merchant saves!

### Resource Footprint Before vs After Microservice Extraction

| Architectural Metric | Monolith Handling Edits + Images Together | Catalog Monolith + Extracted `svc-image-transcoder` |
|---|---|---|
| **Catalog API Pod Sizing** | `24 × 8 vCPU / 16 GB` (`192 vCPUs`, `384 GB` RAM) | `6 × 2 vCPU / 2 GB` (`12 vCPUs`, `12 GB` RAM) |
| **Image Worker Fleet** | Embedded (steals API CPU & triggers OOMs) | `8 × 8 vCPU / 8 GB` Spot ARM64 (`64 vCPUs`, scales to `2` pods off-peak!) |
| **Catalog `POST /products` p99** | `1,850 ms` (spikes to `12s` timeouts during imports) | **`14 ms` flat** (decoupled from upload burst size) |
| **Catalog API NIC Bandwidth** | `7.68 Gbps` raw image proxy traffic | **`0.72 Mbps`** JSON metadata (`5,333×` lighter) |
| **Blast Radius of Corrupt PNG** | Crashes API process + drops 40 active buyer requests | Contained to 1 isolated worker slot; routed to DLQ in `< 1s` |

## Failure Modes: What Happens When You Skip This

### 1. Image Decompression Bomb ("Pixel Flood" OOM Cascade)
- **Trigger**: An attacker uploads a valid `48 KB` solid-color PNG file whose IHDR chunk declares `64,000 × 64,000` pixel dimensions (`4.096` gigapixels).
- **Exact Cascade**: An unguarded decoder allocates `64,000 × 64,000 × 4 bytes (RGBA) = 16.38 GB` of RAM in a single `malloc`. Inside a shared monolith, the kernel OOM-killer terminates the entire web process—dropping dozens of active buyer checkouts. Inside an unguarded worker without a DLQ retry cap, Kafka redelivers that `48 KB` message to Pod 2, then Pod 3, assassinating every worker pod across the fleet in under 15 seconds!
- **Architectural Fix**: Read image header dimensions via streaming metadata inspection *before* pixel buffer allocation (`reject if width * height > 100_000_000`), enforce strict container memory cgroups on isolated worker pods, and increment a delivery-attempt counter (or catch unrecoverable decode errors) to route bad inputs straight to `REJECTED` + DLQ on attempt #1.

### 2. Kafka Rebalance Death Spiral (`max.poll.records` Misconfiguration)
- **Trigger**: Engineers deploy `svc-image-transcoder` using the Kafka client default `max.poll.records = 500` and `max.poll.interval.ms = 300000` (`5 minutes`). During a luxury real-estate merchant import of 24-MB TIFFs taking `1.1 seconds` per image (`500 images / 1 thread = 550 seconds` batch time), the poll loop takes `9.1 minutes`.
- **Exact Cascade**: At `t = 5.0 minutes`, the Kafka Group Coordinator declares the worker dead, revokes its partitions, and triggers a group-wide rebalance. When the worker finishes at `9.1 minutes`, its offset commit is rejected (`CommitFailedException`), and a newly assigned pod pulls the **exact same 500 TIFFs** from offset 0—burning 100% CPU across 64 cores forever while **zero images ever complete**!
- **Architectural Fix**: Set `max.poll.records = 4` (so `4 × 1.1s = 4.4 seconds` per poll cycle—`40×` below `max.poll.interval.ms`) and commit offsets incrementally after each small batch.

### 3. Re-Coupling the Extracted Microservice Synchronously
- **Trigger**: Frontend developers complain about handling `media_status: "PROCESSING"` states, so a backend engineer modifies Catalog's `POST /products` handler to call `svc-image-transcoder` **synchronously over gRPC** and wait for all 4 AVIF URLs before returning HTTP `200`.
- **Exact Cascade**: You now have all the operational overhead of two microservices with worse reliability than the original monolith! Whenever a batch import queues `2,000` images (`20-second` queue wait), Catalog's HTTP worker threads and PgBouncer connections block waiting on gRPC timeouts, crashing Catalog completely.
- **Architectural Fix**: Keep extracted heavy-compute services **strictly asynchronous**. Compute a tiny `40-byte` BlurHash or deterministic revision URL pattern on the client/edge so the UI renders an instant smooth preview placeholder and swaps cleanly once `media_status` flips to `READY`.

### 4. glibc Heap Fragmentation ("Ghost Memory Leak" in Native Media Workers)
- **Trigger**: Rust/Go/Node workers invoking native multi-threaded C libraries (`libvips`, `ImageMagick`, `FFmpeg`) allocate and free hundreds of uneven `4 MB – 40 MB` pixel buffers across 8 OS threads under Linux's default `glibc` allocator (`64` malloc arenas).
- **Exact Cascade**: Even though application garbage collection shows only `120 MB` of live heap, `glibc` arenas hold fragmented free pages without returning them via `madvise(MADV_DONTNEED)` to the OS. Container RSS climbs steadily from `1.2 GB` to `8.0 GB` over 6 hours until Kubernetes `OOMKilled` (`exit code 137`) terminates pods mid-job.
- **Architectural Fix**: Link or preload **`jemalloc`** (`LD_PRELOAD=/usr/lib/libjemalloc.so.2` with `MALLOC_CONF="dirty_decay_ms:1000,muzzy_decay_ms:1000"`) in media microservice containers, stabilizing RSS flat within `5%` of active working memory across months of uptime.

## 💡 Tips & Tricks

- **Litmus Test for Extraction**: Extract a service only when you have **proven asymmetric scaling/hardware needs** (GPU/CPU/RAM profile), **blast-radius/compliance isolation** (untrusted file parsing, PCI vault), or **organizational scale** (>30 engineers tripping over deployment coordination on genuinely independent data). Never extract to fix messy code—clean up the boundary inside the monolith first!
- **Zero-Purge CDN Architecture**: Because output objects live at immutable revision keys (`/products/99/rev-42/card.avif`), configure Cloudflare / CloudFront with `Cache-Control: public, max-age=31536000, immutable`. Updating a photo simply switches the database column from `41` to `42`—instant global consistency with **zero CDN cache-invalidation API calls**!
- **Cost Optimization**: Run CPU-heavy stateless extracted workers (transcoding, compression, PDF generation, ML tokenization) on **ARM64 Spot / Preemptible instances** (`70%` cheaper than On-Demand x86!). Because jobs sit safely uncommitted in Kafka until S3 write finishes, a 2-minute Spot eviction warning cleanly drains the current `0.5s` image and lets surviving pods pick up the partition seamlessly.
- **Security**: Run media-parsing microservices in a hardened sandbox: read-only root filesystem (`readOnlyRootFilesystem: true`), dropped Linux capabilities (`drop: ["ALL"]`), non-root UID, and zero outbound internet egress (NetworkPolicy allowing *only* Kafka brokers and the internal S3 VPC Endpoint)—neutralizing `ImageTragick`-style remote-code-execution CVEs.
- **Observability**: Track **end-to-end media freshness SLA** (`CatalogImageReady.timestamp - CatalogImageUploaded.timestamp`), targeting `p95 < 2.5 seconds` so human sellers never notice processing happened asynchronously.
- **Sizing**: Benchmark native C/C++/Rust media workers under **concurrent multi-slot load** rather than single-image CLI runs—L3 cache contention across 8 simultaneous AVIF encoders typically adds `15–20%` per-image CPU time compared to an isolated 1-core benchmark.

## ⚠️ Edge Cases & Gotchas

- **Abandoned Presigned Uploads**: Browsers drop Wi-Fi or close tabs after uploading `15 MB` to `s3://raw-media/` without notifying Catalog. Always attach an **S3 Bucket Lifecycle Policy** expiring unreferenced staging prefixes after `7 days` so orphaned uploads don't quietly accumulate terabytes of monthly storage debt.
- **EXIF Orientation + GPS Strip Ordering**: Stripping EXIF tags *before* executing `auto_orient` discards the camera's rotation tag (`Orientation: 6`), publishing portrait smartphone photos rotated 90 degrees sideways! Always pipeline `auto_orient → strip_all_metadata → convert_srgb → resize`.
- **Shared Database Anti-Pattern**: Do **not** grant `svc-image-transcoder` SQL credentials to connect directly to `db-catalog` to write back image URLs! Sharing the Catalog database couples deployments whenever `products` tables migrate. Communicate completion strictly via the `CatalogImageReady.v1` event (or Catalog's own public gRPC/HTTP API).
- **Duplicate S3 Event Notifications**: If you trigger jobs directly from S3 `ObjectCreated` notifications instead of Catalog's transactional outbox, remember S3 delivers event notifications **at-least-once** and occasionally out of order. Always key outputs deterministically so duplicate execution is a harmless idempotent overwrite.
- **Bloated Container Cold Starts**: Stuffing full Debian + TeXLive + FFmpeg + ImageMagick into one `2.4 GB` worker container causes new KEDA-autoscaled nodes to spend `2 minutes` pulling container layers during a traffic spike! Build minimal multi-stage images (`< 110 MB`) containing only required shared libraries (`libvips` + `libaom`).
- **Animated GIF / WebP Frame Explosion**: A `3 MB` 600-frame animated GIF expands into `600` full RGBA frames (`> 2.5 GB` RAM) if decoded naively as a multi-page image buffer. Cap maximum animated frame count (`n <= 150`) or route video/animation payloads to a streaming `ffmpeg` pipeline instead of still-image decoders.

## 🧠 Spot the Architecture Flaw

A B2B SaaS team extracts monthly PDF statement generation from their billing monolith into a dedicated `StatementWorker` microservice consuming from Kafka topic `billing.statement-jobs.v1`, created with **`6` partitions**. Rendering one multi-page enterprise PDF takes **`2.0 seconds`** on a single CPU thread. Each `StatementWorker` pod requests `4 vCPUs` and runs a single-threaded sequential Kafka consumer loop (`poll → render PDF → upload S3 → commit offset`).

On the 1st of the month, Billing publishes **`120 statement jobs/second`** for 30 minutes (`216,000` statements). Watching consumer lag skyrocket, the on-call engineer scales the `StatementWorker` Deployment from **`6` pods up to `48` pods** (`192 vCPUs`).

Why does statement completion throughput stay completely frozen after scaling to 48 pods, what is the exact throughput ceiling (in PDFs/second) and total drain time as configured, and how do you fix it?

<details>
<summary>Check your reasoning</summary>

1. **Kafka's Partition Assignment Law**: Within a single Kafka consumer group, **one partition can be assigned to at most ONE active consumer pod** at a time. Because `billing.statement-jobs.v1` only has **`6` partitions**, scaling from `6` pods to `48` pods leaves **`42` pods (`168 vCPUs`) completely idle** (`0` partitions assigned, `0%` CPU)!
2. **Exact Throughput & Drain Math**:
   - Furthermore, each of the `6` active pods runs a sequential single-threaded loop despite requesting `4 vCPUs` (`3` vCPUs wasted per active pod!).
   - Maximum cluster throughput: `6 active pods × (1 PDF / 2.0 seconds) =` **`3.0 PDFs/second`**!
   - Time required to drain the 30-minute batch (`216,000` statements): `216,000 / 3.0 =` **`72,000 seconds` (`20.0 hours`!)** for a 30-minute billing run.
3. **The Architectural Fix**:
   - Increase the topic partition count to **`256` partitions** (keyed by `customer_id`, or switch to an **SQS / RabbitMQ competing-worker queue** since independent customer statements don't require cross-customer ordering).
   - Run **`4` bounded worker goroutines/threads per 4-vCPU pod** (`64 pods × 4 threads = 256 concurrent renders` across `256` partitions), lifting sustained throughput from `3 PDFs/s` to **`256 / 2.0 = 128 PDFs/second`**—keeping live lag near **zero** throughout the entire 120/s billing wave!

</details>
