---
title: "Storage lifecycle and egress"
description: "Remove avoidable bytes without sacrificing recovery."
section: "Cost and evolution"
tags: ["cost and evolution", "hot store", "compaction", "cold archive", "expiry"]
---

# Storage lifecycle and egress

Object storage looks deceptively cheap on day one. At roughly `$0.023 per GB-month` on standard cloud object tiers, storing your first terabyte costs less than a team lunch.

Fast-forward twenty-four months on a high-growth media, document, or telemetry platform: every user upload spawns six uncompressed intermediate artifacts, debug log buckets accumulate millions of 4 KB JSON files without expiration rules, and cross-region workers pull raw blobs directly from origin buckets instead of an edge cache. Suddenly your monthly cloud storage and data-egress invoice crosses `$95,000/month`—and when an engineer tries to "save money" by blindly transitioning everything older than 7 days to deep archival storage, millions of tiny object-transition API charges and emergency retrieval penalties *increase* the bill by another `$40,000`.

A Principal Architect designs storage around **byte velocity, object granularity, and egress topology** rather than raw gigabyte price alone.

Every byte written to disk must declare three things at birth: **how hot it will be read**, **whether it is an irreplaceable source of truth or a rebuildable derivative**, and **which network path consumers will use so origin egress approaches zero**.

When a cloud invoice explodes, most teams look at the wrong line item. They stare at `$0.023 per GB-month` hot storage pricing and write hasty archival scripts, completely missing the three true killers of cloud storage unit economics:

- **Uncompacted micro-object request amplification** (`PUT`, `LIST`, and lifecycle transition fees charged per 1,000 objects regardless of whether each object is `2 KB` or `2 GB`).
- **Unshielded internet and NAT Gateway egress** (`$0.045–$0.090 per GB`—meaning reading an object **just four times** over the public internet costs `15x` more than storing it for an entire month!).
- **Immortal intermediate artifacts and orphaned multipart chunks** accumulating silently outside business retention bounds.

::request-flow{notes="Keep frequently accessed originals immediately available.|Group smaller files to control overhead where appropriate.|Price retrieval delays as well as monthly storage.|Check retention exceptions before deleting anything." actions="Select,Archive,Expire,Keep" fork="2" branch="Hot objects" reason="Keep frequently read items" steps="Hot store/Compaction/Cold archive/Expiry"}
::

::scale-bars{title="Egress vs storage cost of one terabyte read" bars="Storage for one month,2,23 dollars|Read four times over NAT,200,450 dollars|Read four times via CDN,2,free origin egress"}
::

Quick thought experiment: Your logging pipeline writes **50 million 2 KB JSON events per day** (100 GB/day) directly into Amazon S3 Standard, and you attach an S3 Lifecycle rule to transition every object immediately after 24 hours into Glacier Flexible Retrieval (`$0.0036/GB-month`) to save storage costs. What happens on your next AWS invoice?

<details>
<summary>Check your reasoning</summary>

**You lose a fortune on per-object transition fees and minimum billable object padding.** First, S3 charges roughly **$0.03 per 1,000 lifecycle transition requests** into Glacier: transitioning 50 million tiny files per day costs $50,000 \times \$0.03 = \$1,500/\text{day}$ (**$45,000/month** in transition API fees alone!) to archive just 3 TB/month of data worth ~$69 in Standard storage. Second, archival tiers add **32 KB–40 KB of metadata overhead per object** and enforce minimum 90-day or 180-day storage durations, inflating a 2 KB file's billed footprint by up to $20\times$. You must **compact** small files into 128 MB–512 MB Parquet/Zstandard bundles *before* any tier transition.

</details>

## Production Topology & Component Wiring

A cost-efficient, recoverable storage architecture separates **ingestion, compaction, origin tiering, and zero-egress edge delivery**:

1. **Direct-to-Object Upload & Prefix Classification**:
   - Clients never stream multi-megabyte uploads through application pods. Stateless API servers validate tenant quotas and mint short-lived (`TTL = 15m`, byte-size bounded) pre-signed `PUT` URLs pointing directly to partitioned object prefixes:
     - `sources/` — irreplaceable user-uploaded masters (`Versioning = Enabled`, checksum verified).
     - `scratch/` — ephemeral transcoding/OCR intermediates (`3-day hard auto-expiry`, unversioned).
     - `public-renditions/` — immutable content-addressed deliverables served behind CDN caching.
2. **Event-Driven Compaction Worker Pool**:
   - High-frequency small payloads (audit events, webhook receipts, telemetry chunks) flow into **Kafka** or a hot staging prefix rather than millions of individual S3 keys.
   - Stream compaction workers (**Apache Flink / Spark / Vector**) buffer records on local NVMe and flush **`256 MB` Zstandard-compressed Parquet archives** every `300 seconds` or `256 MB`, cutting object count and metadata overhead by `100,000x`.
3. **Metadata Ledger & Legal-Hold Authority**:
   - A **PostgreSQL** catalog (behind **PgBouncer**) stores object keys, byte sizes, SHA-256 checksums, storage class states, `last_accessed_at` rollups, and `legal_hold` flags.
   - Before any destructive expiration of customer originals, a lifecycle policy or sweep worker verifies `verified_derivatives = true` and `legal_hold = false`, while a **14-day noncurrent-version soft-delete window** guards against buggy delete deployments.
4. **Zero-Egress Edge & Regional Origin Shield**:
   - External clients never fetch directly from raw `s3://` or `gs://` origin endpoints (`$0.08–$0.09/GB` internet egress).
   - Reads traverse **Cloudflare CDN / CloudFront** → **Regional Origin Shield** (collapsing cache fills across global edge POPs into a single origin pull) → **Origin Bucket** (or **Cloudflare R2** zero-egress storage for high-miss long-tail libraries).
5. **VPC Gateway Endpoints for Internal Compute**:
   - Every private Kubernetes / EC2 route table binds an **S3 / GCS VPC Gateway Endpoint** so internal batch workers, ML trainers, and transcoders read hot buckets over the internal cloud fabric at **`$0.00/GB`** rather than hair-pinning through paid NAT Gateways (`$0.045/GB`).

### End-to-End Object Lifecycle State Machine

To make sure no team accidentally deletes unverified customer uploads or archives hot assets, every object prefix follows a deterministic four-phase transition contract:

- **Phase 1 — Ingest & Checksum Seal (`Day 0`)**: Client uploads via pre-signed multipart `PUT` (`Content-MD5` / `x-amz-checksum-sha256` enforced). Incomplete multipart fragments older than `72 hours` are swept automatically.
- **Phase 2 — Hot Processing & Edge Warmup (`Days 0–30`)**: Pipeline workers read `sources/` over free in-region VPC Gateway Endpoints, write intermediates to unversioned `scratch/` (auto-purged at `Day 3`), and publish immutable content-hashed deliverables to `public-renditions/` behind **CDN + Origin Shield**.
- **Phase 3 — Compaction & Warm Instant Archive (`Days 31–365`)**: Only after the PostgreSQL catalog marks `derivatives_verified = true`, objects `>= 1 MB` in `sources/` transition to **Instant Retrieval Archive** (`~82%` cheaper storage, identical millisecond TTFB). Micro-events in `telemetry/` are compacted into `256 MB` Zstandard Parquet blocks first.
- **Phase 4 — Compliance Deep Archive or Verified Expiry (`Day 365+`)**: Regulated records move to `180-day+` **Deep Archive** (`~$1/TB-month`) until statutory retention expires; non-regulated rebuildable derivatives with zero 180-day reads expire cleanly after checking `legal_hold = false`.

## Technology Choices & Critical Parameters

Storage economics and recovery SLAs are governed by exact tier thresholds, compaction sizes, and network routing parameters:

| Layer / Mechanism | Production Technology | Critical Tuning Parameters | Economic or Operational Cliff |
| :--- | :--- | :--- | :--- |
| **Hot Origin Tier** | AWS S3 Standard / GCS Standard / Cloudflare R2 | Multipart part size `16–64 MB`; abort incomplete multipart uploads after `3 days`. | Unaborted failed multipart uploads stay invisible in standard `LIST` calls while billing full Standard GB-month rates forever! |
| **Auto-Tiering Store** | S3 Intelligent-Tiering | Minimum eligible object size `>= 128 KB`; Frequent → Infrequent (`30d`), Archive Instant (`90d`). | Charges a monthly monitoring fee per 1,000 objects (`$0.0025/1k`), which backfires if millions of `<128 KB` files enter uncompacted. |
| **Deep Cold Archive** | S3 Glacier Deep Archive / GCS Archive | Minimum storage duration `180 days`; bulk restore SLA `12–48 hours`; compacted archive size `256 MB–1 GB`. | Deleting or overwriting before 180 days triggers pro-rated early-deletion penalties; emergency bulk restores incur per-GB + per-1,000-request fees plus egress. |
| **Small-File Compaction** | Parquet + Zstandard (`zstd` level 3) | Target file size `128–512 MB`; row-group size `128 MB`; flush interval `300s`. | Files `<1 MB` destroy analytical scan throughput (`LIST`/`GET` TTFB overhead) and multiply tier-transition API bills by `1,000x`. |
| **Internal & Edge Routing** | S3 VPC Gateway Endpoint + CDN Origin Shield | `Cache-Control: public, max-age=31536000, immutable` on content-addressed hashes; VPC route-table S3 prefix binding. | Missing a VPC Gateway Endpoint sends internal Kubernetes-to-S3 traffic through a NAT Gateway at `$0.045/GB` processing surcharge! |

To prevent accidental data loss or surprise six-figure cloud bills, classify every dataset across **four explicit lifecycle classes** before writing your first lifecycle policy rule:

1. **Class A — Irreplaceable Source Masters (`sources/`)**:
   - Customer uploads, raw financial ledgers, signed PDF contracts, and database base-backups + WAL segments.
   - **Rule**: Enable **Bucket Versioning** + `14-day` noncurrent version retention (or immutable **Object Lock** for regulated records). Keep `0–30 days` in **Hot Standard** for active re-processing and immediate DR, transition `>30 days` (only objects `>= 1 MB`) to **Instant Retrieval Archive** (`~$0.004/GB-mo`), and transition `>365 days` compacted compliance bundles to **Deep Archive** (`~$0.00099/GB-mo`).
2. **Class B — Deterministic Rebuildable Derivatives (`public-renditions/`)**:
   - Transcoded 720p/1080p video rungs, resized WebP/AVIF image thumbnails, and pre-rendered search snapshots that can be regenerated from `sources/` if needed.
   - **Rule**: Unversioned (no need to pay double when re-encoding), content-addressed filenames (`/v2/<sha256>.webp`), served via **CDN + Origin Shield** with `max-age = 31536000, immutable`. Expire unused unpopular derivatives (e.g., `4K AV1` rungs on videos with `0` views in `180 days`) outright rather than archiving them—re-encoding on rare demand is cheaper than eternal storage!
3. **Class C — Ephemeral Pipeline Scratch (`scratch/`)**:
   - Uncompressed WAV audio stems, raw OCR page bitmaps, shuffle spill files, and CI build artifacts.
   - **Rule**: Unversioned prefix with a hard **`24-to-72 hour` bucket expiration rule** plus `AbortIncompleteMultipartUpload = 2 days`. Zero human cleanup scripts required; even if a worker crashes mid-job, object storage sweeps the orphaned scratch bytes automatically.
4. **Class D — High-Velocity Micro-Events (`telemetry/`, `audit-logs/`)**:
   - Millions of `0.5–10 KB` JSON webhook payloads, CDN access logs, and clickstream records.
   - **Rule**: **Never apply tier-transition rules directly to raw micro-objects.** Compact continuously into `256 MB` Zstandard Parquet partitions (`year=2026/month=12/day=27/part-001.parquet`), delete raw staging files once compacted, and transition the `256 MB` Parquet blocks cleanly across cold tiers at near-zero request cost.

## Capacity & Sizing Math

Let us size and optimize a **B2B Document & Video Processing Platform** ingesting **50,000 jobs/day** over a 12-month growth window:

| Cost Component (Month-12 Steady State) | Naive Single-Bucket Setup | Lifecycle + Compaction + Edge-Shielded Design | Monthly Savings |
| :--- | :--- | :--- | :--- |
| **`scratch/` Intermediates (`5.5 TB/day`)** | `1.98 PB` in S3 Standard (`$45,540/mo`) | **`16.5 TB`** (`3-day TTL` auto-expiry = **`$380/mo`**) | **`-$45,160/mo`** |
| **`sources/` Originals (`2.0 TB/day`)** | `720 TB` in S3 Standard (`$16,560/mo`) | `60 TB` Hot (`$1,380`) + `660 TB` Instant Archive (`$2,640` + `$45` transitions) | **`-$12,495/mo`** |
| **`public-renditions/` (`1.25 TB/day`)** | `450 TB` in S3 Standard (`$10,350/mo`) | `450 TB` in Zero-Egress / Shielded Object Store (**`$6,750/mo`**) | **`-$3,600/mo`** |
| **Customer Download Egress (`800 TB/mo`)** | Direct S3 Egress @ `$0.085/GB` (`$68,000/mo`) | `94%` Byte-Hit CDN + Zero-Egress Origin (**`$2,400/mo`**) | **`-$65,600/mo`** |
| **Internal Worker Reads (`165 TB/mo`)** | Via VPC NAT Gateway @ `$0.045/GB` (`$7,425/mo`) | Via S3 VPC Gateway Endpoint (**`$0/mo`**) | **`-$7,425/mo`** |
| **Total Month-12 Infrastructure Bill** | **`$147,875 / month`** | **`$13,595 / month`** | **`-$134,280 / mo` (`90.8%` cut)** |

Here is the exact step-by-step math behind every row:

1. **Per-Job Footprint & Naive Monthly Growth**:
   - Each job uploads a **`40 MB` original source** (`2.0 TB/day`), generates **`110 MB` of uncompressed intermediate frame/OCR scratch files** (`5.5 TB/day`), and publishes **`25 MB` of final compressed deliverables** (`1.25 TB/day`).
   - Total naive daily accumulation: `8.75 TB/day` $\approx$ **`262.5 TB/month`**. By Month 12, cumulative storage reaches **`3.15 PB`** (`3,150,000 GB`).
   - Naive Month-12 storage cost on S3 Standard (`$0.023/GB`): `3,150,000 * $0.023` = **`$72,450/month`**.
2. **Egress & NAT Gateway Bleed (Naive Setup)**:
   - Customers download **`800 TB/month`** of final deliverables directly via pre-signed S3 URLs at `$0.085/GB` = **`$68,000/month`**.
   - Internal worker pods pull `5.5 TB/day` (`165 TB/month`) of scratch files across a misconfigured VPC NAT Gateway (`$0.045/GB`) = **`$7,425/month`**.
   - **Total Naive Month-12 Run Rate**: **`$147,875/month`**.
3. **Architected Lifecycle & Egress Redesign**:
   - **Scratch Expiry (`3-day TTL`)**: Ephemeral `scratch/` artifacts auto-expire after 72 hours once final deliverables pass checksum verification. Steady-state scratch storage caps at `5.5 TB * 3` = **`16.5 TB`** (`$380/month`) instead of `1.98 PB`!
   - **Original Source Tiering**: Keep last 30 days of `sources/` (`60 TB`) in Hot Standard (`$1,380/month`); transition verified 31–365 day `sources/` (`660 TB`, average `40 MB` per object = only `1.5M objects/month`, costing just `$45/month` in transition requests!) to **Glacier Instant Retrieval** (`$0.004/GB` = `$2,640/month`) so infrequent customer re-encodes still complete in milliseconds.
   - **Deliverables + Edge Delivery**: Keep active `public-renditions/` (`450 TB` across 12 months) in a zero-egress / CDN-shielded tier (`$0.015/GB` storage = `$6,750/month`) with a **94% byte-weighted CDN cache hit rate** (`~$2,400/month` CDN commit) and attach a free **S3 VPC Gateway Endpoint** (`$0` NAT fee).
   - **Optimized Month-12 Run Rate**: **`$13,595/month`**—saving **`$1.61M/year`** without sacrificing recovery speed or durability.

## Failure Modes: What Happens When You Skip This

1. **Millions of Small Objects Transitioned to Cold Tiers → Invoice Shock & Restore Gridlock**
   - **Trigger**: An engineer applies a blanket bucket lifecycle policy (`Transition to Glacier after 14 days`) to a bucket containing 400 million `8 KB` webhook receipts.
   - **Exact Cascade**: Transition API charges hit **`$12,000` overnight**, billed size balloons `5x` due to `32–40 KB` per-object archival index overhead, and six months later an audit restore of 20 million objects takes **days** while costing thousands more in per-request `RestoreObject` fees.
   - **Architectural Fix**: Enforce a minimum object size filter (`ObjectSizeGreaterThan = 131072` bytes, ideally `>= 16 MB` via compaction) on every archival lifecycle rule, and compact small events into hourly/daily Parquet or tar bundles first.

2. **Premature Source Deletion Before Derivative Verification → Irrecoverable Data Corruption**
   - **Trigger**: A 24-hour expiration rule deletes uploaded `sources/` on a wall-clock timer, assuming transcoding or OCR workers always finish within an hour. During a queue backlog or poisoned encoder release, jobs sit queued for 28 hours or emit zero-byte corrupted outputs.
   - **Exact Cascade**: Lifecycle expiry permanently purges the customer's only original file before the broken derivative is detected, causing permanent data loss.
   - **Architectural Fix**: Never expire irreplaceable originals purely by upload clock time while downstream jobs are incomplete. Tag objects `verified=true` *only* after checksum and media-probe validation passes, and scope lifecycle rules strictly to tag-verified prefixes plus a 14-day versioned soft-delete buffer.

3. **Missing VPC Endpoint & Cross-Region Worker Reads → Stealth Network Bankruptcy**
   - **Trigger**: Compute nodes in `us-west-2` or private subnets without an S3 Gateway Endpoint train ML models or transcode video from a bucket in `us-east-1`.
   - **Exact Cascade**: Every training epoch pulls `50 TB` across regions at `$0.02/GB` (`$1,000` per epoch) or through NAT Gateways at `$0.045/GB`, burning tens of thousands of dollars with zero visibility in storage-capacity dashboards.
   - **Architectural Fix**: Co-locate compute and hot object buckets in the exact same region, attach VPC Gateway Endpoints to every private route table via Terraform policy checks, and alert on daily `DataTransfer-Out-Bytes` and `NatGateway-Bytes` anomalies.

4. **Cold-Archive Mass Restore During Disaster Recovery → Violated RTO**
   - **Trigger**: Primary database backups and critical search index snapshots are pushed directly into Glacier Deep Archive (`12–48 hour` restore delay) to shave `$300/month` off storage bills.
   - **Exact Cascade**: When a bad schema migration corrupts production, the incident commander discovers the latest clean snapshot cannot even begin streaming bytes back for 12 hours, turning a 45-minute RTO target into a two-day company-threatening outage.
   - **Architectural Fix**: Keep at least the most recent `7–14 days` of operational DR backups and WAL archives in **Hot Standard / Instant Retrieval** storage, reserving delayed-retrieval deep archives strictly for `90-day-to-7-year` compliance retention.

## 💡 Tips & Tricks

- **Cost**: Add an automatic rule on every single bucket in your organization on Day 1: **`AbortIncompleteMultipartUpload` after 3 to 7 days**. Failed chunked uploads from flaky mobile networks silently strand terabytes of unreferenced parts that never appear in normal object listings.
- **Latency**: Use **S3 / GCS Instant Retrieval** tiers (`~$0.004/GB-month`) instead of asynchronous Glacier (`1–12 hour` delay) whenever humans or synchronous APIs might request an old invoice, tax statement, or media master; you still capture `~82%` of the storage savings without building complex async "check back tomorrow" restore state machines.
- **Sizing**: Track **Byte-Weighted Cache Hit Ratio**, not just request hit ratio, at your CDN edge. Serving 99 tiny `2 KB` JSON API responses from cache (`99%` request hit rate) while missing 1 `200 MB` video download means your **byte hit rate is below `0.1%`**, leaving your origin paying full egress bandwidth.
- **Operations**: Enable **S3 Storage Lens** or weekly **Bucket Inventory Parquet reports** grouped by prefix, storage class, average object size, and noncurrent version age; unmonitored versioned buckets where objects are frequently overwritten often hold `10x` more hidden noncurrent bytes than active head bytes!
- **Safety**: Separate compliance retention from operational lifecycle using immutable **Object Lock (Governance or Compliance mode)** on regulated audit buckets, and always verify `Delete` rules against prefix inventory counts before activating hard expiration.
- **Architecture**: Store object **checksums, byte sizes, and tenant attribution tags** in a queryable metadata table (**PostgreSQL / Iceberg**) at upload time so finance and engineering teams can run instant SQL cost-chargeback queries per customer without running slow, expensive multi-million-object `LIST` scans against buckets.

## ⚠️ Edge Cases & Gotchas

- **Early Deletion Penalty Math**: Infrequent Access tiers typically enforce a **30-day** minimum charge, Instant Retrieval **90 days**, and Deep Archive **180 days**. If a batch pipeline writes a `10 TB` temporary dataset into Glacier Deep Archive and deletes it 10 days later, the cloud provider still bills you for the remaining **170 days** of storage immediately upon deletion.
- **Versioned Bucket Tombstone Accumulation**: Running `DELETE` on a versioned S3/GCS bucket without specifying a `VersionId` does **not** free a single byte! It merely inserts a zero-byte `DeleteMarker` while every prior version keeps billing full Standard rates forever until an explicit **`NoncurrentVersionExpiration`** rule sweeps noncurrent versions and expired delete markers.
- **Content-Addressed Deduplication & Reference Counting**: Deduplicating identical uploads by SHA-256 hash saves huge storage space, *until* User A deletes their copy and a naive delete handler removes the underlying blob still referenced by User B. Never hard-delete content-addressed blobs inline; use reference-counted metadata tombstones swept by a delayed garbage-collection job.
- **Signed URL Cache Busting**: Attaching unique per-user AWS SigV4 query parameters (`?X-Amz-Signature=...&X-Amz-Date=...`) directly to CDN URLs causes every single viewer to miss the CDN cache because the query string differs! Terminate viewer token validation at the **CDN Edge Worker / CloudFront Signed Cookie** layer and strip auth query parameters before checking the CDN cache key.
- **Glacier Restore Throttling & Temp Copy Double-Billing**: Restoring an archived object in S3 does not move it back to Standard permanently—it creates a temporary warm copy for `N` days while you pay for *both* the Deep Archive bytes and the temporary Standard bytes simultaneously. Size `N` tightly (e.g., `3–5 days`) so restored datasets do not double-bill for a month.
- **Cross-Cloud Multi-Region Backup Replication Loops**: Configuring bidirectional bucket replication (`Bucket A <-> Bucket B`) without strict prefix/replica-metadata filtering or coupling continuous backups across cloud providers without compressed delta deduplication can silently double egress transfer invoices every billing cycle.

## 🧠 Spot the Architecture Flaw

An online course platform stores **120 TB** of HD lecture videos in an `us-east-1` S3 Standard bucket (`Versioning = Enabled`). To serve **250,000 daily students**, their Node.js API validates each student's session and generates a unique **S3 Pre-Signed `GET` URL** (`expires = 3600s`), placing **CloudFront** in front of the S3 domain with default cache behavior (which forwards and keys on all query strings). Simultaneously, to cut storage costs on older lectures, an engineer adds a lifecycle rule transitioning all objects in the bucket (including **85 million 4 KB closed-caption `.vtt` cue chunks** and thumbnail JSON manifests) to **S3 Standard-IA** after 30 days, and runs a nightly cleanup script calling `s3.deleteObject(key)` on `5 TB/day` of temporary preview encodes without configuring `NoncurrentVersionExpiration`.

Identify the **three massive cost disasters** hidden in this setup and fix each one.

<details>
<summary>Check your reasoning</summary>

**Disaster 1 — 0% CDN Cache Hit Rate Due to Pre-Signed Query Strings**:
- Every student receives a unique `?X-Amz-Date=...&X-Amz-Signature=...` query string. Because CloudFront's default cache key includes the full query string, 250,000 students watching the *exact same* `500 MB` lecture trigger **250,000 separate cache misses** back to S3 and eliminate edge cache reuse!
- *Fix*: Switch to **CloudFront Signed Cookies** (or validate JWTs in a CloudFront Function / Cloudflare Worker before cache lookup), configure the CDN cache policy to **exclude auth query parameters** from the cache key, and authenticate CloudFront → S3 via **Origin Access Control (OAC)** with Origin Shield enabled.

**Disaster 2 — 128 KB Minimum Size Penalty on 85 Million 4 KB Files**:
- S3 Standard-IA enforces a **`128 KB` minimum billable object size** plus `$0.01 per 1,000` transition requests. Those 85 million `4 KB` files (`340 GB` actual data) are billed as `85,000,000 * 128 KB` $\approx$ **`10.88 TB`** (**`32x` size inflation!**), plus `$850` upfront in transition fees and per-retrieval charges on hot lecture captions!
- *Fix*: Add an explicit `ObjectSizeGreaterThan: 131072` (or `1048576`) filter and prefix scoping (`videos/` only) on the lifecycle rule, and merge tiny caption chunks into single per-video `.vtt` files served with immutable CDN `Cache-Control` headers.

**Disaster 3 — Ghost `5 TB/day` Growth From Unexpired Noncurrent Versions**:
- Calling `s3.deleteObject(key)` on a versioned bucket only writes a `DeleteMarker`, leaving `5 TB/day` (`150 TB/month` = **`$3,450/month` compounding every single month!**) of "deleted" temporary preview encodes retained indefinitely as noncurrent versions!
- *Fix*: Move temporary preview encodes to an unversioned `scratch/` prefix (or add `NoncurrentVersionExpiration = 7 days` + `ExpiredObjectDeleteMarker = true` across the bucket).

</details>

**Related lesson** · [Browser caches and CDNs](/architecture/29-browser-caches-and-cdns)
