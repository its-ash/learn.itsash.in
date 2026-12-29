---
title: "Memory and streaming"
description: "Keep working memory independent of file size."
section: "Performance"
tags: ["performance", "source", "bounded buffer", "transform", "sink"]
---

# Memory and streaming

💡 **In plain English**: Memory bugs in pipelines are sneaky. A 4 MB file doesn't seem bad until you load the whole thing into RAM; multiply by 1,000 concurrent requests and your 10 GB pod OOMs. Stream files, cap buffers, and use backpressure. The chapter teaches you to keep working memory independent of file size.

Imagine a multi-tenant B2B analytics platform where customers request nightly CSV or Parquet exports of their audit ledger. During month-end closing, a minor tenant exports 50,000 rows (25 MB) and succeeds in two seconds. Ten minutes later, an enterprise bank triggers an export of 180 million ledger rows (90 GB raw data).

In a naive application that queries all rows into an in-memory array, serializes them into a giant string buffer, and uploads the finished blob to object storage, that single request allocates tens of gigabytes of heap, stalls garbage collection across every concurrent user thread on the worker, and triggers the Linux Out-Of-Memory (OOM) killer—terminating the container mid-flight and leaving zero progress saved.

A Principal Architect designs data movement pipelines around a strict invariant: **working memory must be a function of concurrency and chunk size, never total dataset size**. Whether an export moves 10 megabytes or 10 terabytes, the worker pod should hold at most a couple of bounded byte buffers in RAM, propagating backpressure from the slowest network sink all the way back to the database read cursor so producers pause automatically the millisecond downstream storage slows down.

::request-flow{notes="Read one bounded page under a stable cursor.|Stop accepting chunks when the buffer fills.|Process records without retaining earlier pages.|Checkpoint only output the destination has acknowledged." actions="Read,Consume,Write,Pause" fork="2" branch="Pause source" reason="Sink slows down" steps="Source/Bounded buffer/Transform/Sink"}
::

::mask-matrix{title="Export strategies as the dataset grows to 500 million rows" columns="Working RAM, PgBouncer, Crash resume, MVCC impact" rows="Load-all array,bad;RAM grows as O(N) with the full file,good;runs in the plain pool,bad;restarts from byte 0,warn;pins the snapshot until done|Server cursor,good;O(1) per fetched page,bad;sticky session mode only,bad;cursor dies with the DB socket,bad;pins the xmin horizon for hours|Keyset + S3 multipart,good;held slabs only O(1),good;releases the socket between pages,good;resumes at last_id and next part,good;commits every 15 ms"}
::

> **Quick Prediction**: Suppose your worker reads rows using a streaming database iterator and calls an asynchronous network write for each chunk without awaiting completion or checking buffer drain. Does the iterator keep memory bounded?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No.** When a fast local database produces 150 MB/s and the network sink only drains 5 MB/s, queuing every produced chunk into unbounded asynchronous write promises accumulates 145 MB/s of unread buffers in heap closures—recreating the exact same OOM crash as loading the whole file at once. True streaming requires **end-to-end backpressure** where a full sink buffer pauses source reads.
>
> </details>

## Production Topology & Component Wiring

A production streaming pipeline decouples request acceptance from data transport and enforces bounded flow control across every network hop:

1. **Client & Edge Proxy (Cloudflare → Envoy / NGINX Ingress)**:
   - For interactive browser downloads under ~1–2 GB, Envoy or NGINX sits in front of the stateless streaming worker pool with **response buffering explicitly disabled** (`proxy_buffering off` in NGINX) so chunks flush directly to the client TCP socket instead of accumulating on the proxy's local disk or RAM.
   - For multi-gigabyte enterprise exports, tying up an ingress HTTP connection for 40 minutes is fragile; instead, the API writes an export job row, returns `HTTP 202 Accepted` with a status endpoint, and delegates transfer to a background streaming worker writing directly to Amazon S3 or Google Cloud Storage, eventually issuing a pre-signed HTTP `Range`-capable download URL.

2. **Stateless Streaming Worker Pool (Bounded Ring Buffer & Concurrency Semaphore)**:
   - Each worker pod runs inside a strict Linux cgroup v2 memory ceiling (for example, `1 GiB`) and enforces an in-process semaphore capping active streams (e.g., `max_concurrent_streams = 8`).
   - Each stream allocates a fixed **double-buffer ring** (typically two or three `8–16 MB` byte slabs): while Slot A fills with newly serialized records from the database cursor, Slot B drains over TLS to the destination sink.
   - If Slot B has not finished flushing when Slot A fills, the transform thread blocks, which in turn halts the next database page fetch.

3. **Database Source (Dedicated Read Replica + Stateless Keyset Pagination vs Session Cursor)**:
   - Server-side cursors in PostgreSQL (`DECLARE ... CURSOR`) hold live state on a single backend Postgres process inside an open transaction, which means they **cannot** traverse PgBouncer in `transaction` pooling mode and they pin the PostgreSQL MVCC `xmin` horizon for the life of the export.
   - Production pipelines therefore prefer **stateless keyset pagination** (`WHERE tenant_id = $1 AND (created_at, id) > ($last_ts, $last_id) ORDER BY created_at, id LIMIT 5000`) routed through transaction-pooled PgBouncer to a dedicated reporting read replica, releasing the database connection between every 15-millisecond page fetch.

4. **Transform Stage (Zero-Retention Streaming Serializer & Compressor)**:
   - Rows are formatted directly into reusable byte buffers as UTF-8 CSV, Newline-Delimited JSON (`application/x-ndjson`), or bounded Parquet Row Groups.
   - Formatted bytes pipe directly through a streaming `zstd` or `gzip` sliding-window compressor (`<2 MB` dictionary state per stream) without retaining object references to earlier pages, allowing young-generation garbage collection or stack buffer reuse to recycle memory in $O(1)$ space.

5. **Destination Sink & Atomic Checkpoint Store (S3 Multipart Upload + Redis / Postgres Cursor)**:
   - The sink flushes fixed-size parts (`16 MB` per part for S3 Multipart Upload, supporting up to 10,000 parts = `160 GB` per file).
   - Only **after** S3 returns `HTTP 200 OK` and a cryptographic `ETag` for Part `K` does the worker write `(last_id, s3_upload_id, part_number, etag)` to PostgreSQL or Redis—guaranteeing crash recovery resumes cleanly from Part `K + 1` with zero duplicate or missing rows.

## Technology Choices & Critical Parameters

Choosing the wrong cursor strategy, ORM session mode, or proxy buffer parameter silently converts a streaming pipeline back into an unbounded memory accumulator.

| Layer / Component | Production Choice | Critical Parameter | Recommended Setting & Behavior at Limit |
|---|---|---|---|
| **Reverse Proxy** | NGINX / Envoy | `proxy_buffering` & `proxy_max_temp_file_size` | Set `proxy_buffering off` (or send header `X-Accel-Buffering: no`) on streaming routes. When left `on`, NGINX reads upstream at 10 Gbps and spills up to `1024m` per connection onto node `/var/cache/nginx`, triggering Kubernetes `DiskPressure` pod evictions. |
| **PostgreSQL Source** | Keyset Pagination vs Server Cursor | `page_size` (`2,000–10,000`) & `idle_in_transaction_session_timeout` | Fetch `5,000` rows per stateless keyset query. Avoid multi-hour `REPEATABLE READ` cursors on OLTP primaries: pinning `xmin` blocks `AUTOVACUUM` from reclaiming dead tuples across the entire database. |
| **PostgreSQL Replica** | Dedicated Reporting Read Replica | `max_standby_streaming_delay` & `hot_standby_feedback` | Keep `max_standby_streaming_delay = 30s` on user-facing replicas; use a dedicated analytics replica (or keyset queries lasting `<50ms` each) so WAL vacuum replay never aborts exports with `canceling statement due to conflict with recovery`. |
| **Stream Runtime** | Go Bounded Channels / Node.js Streams / JVM Reactive Streams | `highWaterMark` / Channel Buffer Capacity | Set `highWaterMark` to `64 KB–4 MB` (or bounded channel depth `= 2` slabs). Unbounded `Promise.all` or unbounded channels decouple read speed from write speed and cause heap OOM. |
| **Object Storage Sink** | Amazon S3 / GCS Multipart Upload | `PartSize` (`16 MB`), `Concurrency` (`2–3`), Lifecycle Abort | S3 enforces a `5 MB` minimum part size and `10,000` maximum parts (`16 MB × 10,000 = 160 GB` ceiling; use `64 MB` parts for `640 GB` files). Add a `24h` S3 Lifecycle `AbortIncompleteMultipartUpload` rule so crashed jobs never leak hidden storage bills. |
| **Container Memory Guard** | Kubernetes cgroups v2 + Runtime GC | `limits.memory` vs `GOMEMLIMIT` / `-Xmx` | Set managed runtime soft heap cap (`GOMEMLIMIT=800MiB` or `-Xmx750m`) at **75–80%** of `limits.memory: 1Gi` so garbage collection reclaims buffers aggressively before the Linux kernel issues `SIGKILL` (`exit code 137`). |

## Capacity & Sizing Math

Let us size a dedicated export worker pod handling **8 concurrent tenant streams** reading from a PostgreSQL reporting replica, compressing with `zstd`, and uploading via S3 Multipart Upload:

| Memory / Throughput Component | Formula & Unit Breakdown | Per-Stream Footprint | 8-Stream Pod Total |
|---|---|---|---|
| **1. DB Keyset Read Batch** | `5,000 rows × 500 B wire` → `~1.2 KB` hydrated runtime structs | `6.0 MB` | `48.0 MB` |
| **2. Serializer + `zstd` Window** | Reusable UTF-8 formatting slab (`2 MB`) + `zstd` level-3 state (`2 MB`) | `4.0 MB` | `32.0 MB` |
| **3. S3 Multipart Ring Buffers** | `16 MB` part size × `3` buffers (1 filling + 2 uploading concurrently) | `48.0 MB` | `384.0 MB` |
| **4. Base Process & TLS Sockets** | Binary, SDK metadata, PgBouncer + S3 TLS connection buffers | — | `110.0 MB` |
| **Raw Active Memory Subtotal** | Independent of whether total export is `50 MB` or `150 GB`! | `58.0 MB` | **`574.0 MB`** |
| **GC & Allocator Headroom (`1.35×`)** | Accounts for heap fragmentation & `madvise` page return lag | — | **`775.0 MB` peak RSS** |

**Concrete Provisioning Decisions from the Math**:

1. **Container & Runtime Limits**:
   - Provision worker pods with `requests.memory: 1Gi` and `limits.memory: 1Gi` (`Guaranteed` memory tier).
   - Configure `GOMEMLIMIT=820MiB` (or JVM `-Xmx780m`) so runtime garbage collection triggers well below the Linux cgroup OOM ceiling.
   - Enforce a hard worker semaphore of **`8` active exports per pod** while queuing excess export requests durably in SQS or Kafka.

2. **NIC & Database Bandwidth Check**:
   - If each stream reads `5,000 rows` (`2.5 MB` raw) every `100 ms` (`50,000 rows/s` per stream), 8 streams pull **`400,000 rows/s` (`200 MB/s` = `1.6 Gbps`)** inbound from the reporting replica.
   - After `4×` `zstd` compression on structured CSV/JSON, outbound S3 upload traffic drops to **`50 MB/s` (`400 Mbps`)**—leaving `>80%` headroom on a standard `10 Gbps` cloud VM network interface.
   - Exporting that enterprise bank's **180-million-row (`90 GB`)** ledger completes cleanly in `180,000,000 ÷ 50,000 = 3,600 seconds` (**60 minutes**) while pod memory stays flat at **`~740 MiB`** from minute 1 to minute 60!

## Failure Modes: What Happens When You Skip This

1. **Fake Streaming via Unbounded Async Callbacks (Producer Outruns Sink)**:
   - *Trigger*: An engineer reads rows from a fast NVMe database at `150 MB/s` using a row event emitter (`cursor.on('data', row => s3Stream.write(format(row)))`) without pausing the database stream when `s3Stream.write()` returns `false` (buffer full), while S3 throttles or a mobile client drains at `1.5 MB/s`.

   - *Exact Cascade*: Even though the code uses "stream" APIs, unread chunks pile up in the sink's internal linked-list queue at `148.5 MB/s`. Within 14 seconds, heap usage crosses `2 GiB`, GC pause times exceed 4 seconds, Kubernetes OOM-kills the container (`exit code 137`), and the job queue immediately redelivers the toxic export to the next healthy worker—knocking down the entire worker fleet like dominoes.

   - *Architectural Fix*: Enforce **pull-based demand or explicit drain backpressure** (`stream.pipeline()` in Node.js, bounded blocking channels in Go/Rust, or Reactive Streams `request(n)` in JVM) so Batch `N + 1` is never fetched from Postgres until Buffer `N` has flushed.

2. **ORM Identity-Map Memory Leak Across Keyset Pages**:
   - *Trigger*: A developer paginates cleanly in 5,000-row batches (`WHERE id > :lastId LIMIT 5000`), flushes each batch to S3, and loops—using an ORM `Session` / `EntityManager` (Hibernate, SQLAlchemy, Entity Framework) without clearing the first-level persistence context.

   - *Exact Cascade*: To support automatic dirty-checking at transaction commit, the ORM retains a hidden hash-map reference to **every single hydrated entity** across all 36,000 loop iterations. Heap memory climbs linearly at `~1.5 KB/row`, hitting OOM around row 650,000 despite small 5,000-row SQL queries.

   - *Architectural Fix*: Bypass ORM entity hydration altogether for bulk pipelines (use raw row readers / `AsNoTracking()` / `StatelessSession`), or invoke `session.clear()` after flushing every page.

3. **MVCC Table Bloat & Replica Conflict Cancellation**:
   - *Trigger*: To get a consistent snapshot across 180 million rows, a worker opens a single 2-hour `REPEATABLE READ` cursor against PostgreSQL.

   - *Exact Cascade*: On a primary DB, pinning the snapshot `xmin` prevents `AUTOVACUUM` from reclaiming dead tuples on *any* active table in that database for 2 hours, causing hot checkout indexes to bloat 4× and p99 query latency to degrade fleet-wide. On a hot-standby read replica, incoming WAL vacuum records conflict with the open snapshot, and Postgres kills the export after `max_standby_streaming_delay` (`30s`)—truncating a live HTTP download mid-line!

   - *Architectural Fix*: Model audit/ledger tables as **immutable append-only rows** (`created_at <= $cutoff_ts AND id > $cursor`) so short `20 ms` stateless keyset queries achieve exact point-in-time consistency without holding a long transaction, or offload multi-hundred-gigabyte analytical scans to columnar storage (ClickHouse / BigQuery / Iceberg).

4. **Checkpoint-Before-Ack Silent Data Truncation**:
   - *Trigger*: A worker updates `redis.set("export:99:cursor", last_row_id)` right after pushing rows into the local `16 MB` memory buffer, *before* the S3 `UploadPart` HTTP call returns `200 OK`. Spot VM preemption terminates the pod 3 seconds later.

   - *Exact Cascade*: The replacement worker resumes from `last_row_id + 1`, silently omitting `32,000` financial rows (`16 MB`) from the final multipart file with zero errors reported to the customer.

   - *Architectural Fix*: Persist `(cursor_id, part_number, etag)` **only after** the sink fsyncs/acknowledges the part, and validate total exported row count against a final metadata footer before marking the export `COMPLETED`.

## Operational Readiness Checklist & Related Chapters

Before promoting a high-volume streaming or export service to production, verify four measurable invariants:
- **Flat RSS Under Artificial Sink Throttle**:
  - Run a `10×` container-RAM export (`10 GiB` dataset inside a `1 GiB` container) while throttling outbound egress to `1 MB/s`; RSS must flatten below `80%` of `limits.memory`.
- **Zero Proxy Disk Spill**:
  - Confirm `X-Accel-Buffering: no` / `proxy_buffering off` on every L7 proxy hop between worker and client, or route downloads exclusively through pre-signed object-storage URLs.
- **Orphan Multipart Garbage Collection**:
  - Verify an active `24-hour` `AbortIncompleteMultipartUpload` lifecycle policy on every target S3/GCS bucket.
- **Related Architecture Guides**:
  - Pair bounded memory pipelines with [Backpressure and admission control](/architecture/20-backpressure-and-admission-control), [Connection pools](/architecture/47-connection-pools), [Batching and concurrency](/architecture/48-batching-and-concurrency), and [Storage lifecycle and egress](/architecture/64-storage-lifecycle-and-egress).

### Pattern Comparison: In-Memory Buffering vs Server Cursor vs Keyset Streaming

Before tuning low-level buffer thresholds, compare how the three common export architectures behave as dataset size grows from `50,000` rows to `500,000,000` rows:

| Export Pattern | Working RAM Complexity | PgBouncer `transaction` Compatible? | Crash-Resumable Mid-File? | OLTP Primary MVCC Impact |
|---|---|---|---|---|
| **Load-All Array (`SELECT *`)** | $O(N)$ — crashes past container limit | Yes (until timeout/OOM) | No — restarts from byte `0` | Pins snapshot until query finishes or crashes |
| **PostgreSQL `DECLARE CURSOR`** | $O(1)$ per chunk (`fetch_size`) | **No** — requires sticky `session` mode | No — cursor state dies with DB TCP socket | **High risk** — pins `xmin` horizon across hours |
| **Stateless Keyset + S3 Multipart** | **$O(1)$** (`Concurrency × ChunkSize`) | **Yes** — releases DB socket every `15 ms` | **Yes** — resumes at `(last_id, next_part)` | **Zero** — each batch commits in `<20 ms` |

## 💡 Tips & Tricks

- **Sizing**: Size pod memory strictly from `Concurrency × SlabsPerStream × SlabBytes × 1.35`, and test it in staging by artificially throttling your sink to **500 KB/s** (`tc qdisc` network shaping or a `200 ms` per-write delay sink) while exporting a `10 GB` dataset; Resident Set Size (RSS) must plateau horizontally within 30 seconds and never climb with file size.

- **Latency**: Always pair keyset pagination (`WHERE (created_at, id) > ($ts, $id)`) with a matching composite B-Tree index `(tenant_id, created_at ASC, id ASC)`. Never use `LIMIT 5000 OFFSET 50000000`—at offset 50 million, the database still walks and discards 50 million rows on *every single page*, turning a 60-minute linear scan into a 14-day $O(N^2)$ database meltdown!

- **Cost**: Stream data directly through **`zstd` (level 3)** before hitting S3 Multipart Upload. Unlike block-all-at-once compression, streaming `zstd` uses `<2 MB` RAM per worker while shrinking CSV/NDJSON bytes by **75–85%**, cutting both S3 storage and customer internet egress charges by 4–6×.

- **Operations**: When streaming live HTTP responses (`Transfer-Encoding: chunked`), remember that HTTP `200 OK` headers flush on byte #1—if an exception occurs at row #9,000,000, you cannot send `HTTP 500`. Always emit an explicit final sentinel trailer record (e.g., `#END_OF_EXPORT rows=180000000 sha256=...`) so automated client parsers immediately detect a truncated stream instead of ingesting partial financial data!

- **Format Design**: Never exchange multi-gigabyte top-level JSON arrays (`[ {...}, {...} ]`) between services because standard DOM parsers buffer the entire document; standardize on **NDJSON (`\n`-delimited JSON objects)** or length-prefixed Protobuf frames so every consumer parses in $O(1)$ RAM.

- **Memory Pooling**: In garbage-collected languages (Go `sync.Pool`, Java `ByteBuffer` pools, Node.js pre-allocated `Buffer.allocUnsafe`), recycle your `16 MB` byte slabs across multipart uploads rather than allocating fresh `16 MB` arrays on every part—eliminating multi-gigabyte per-minute L3 cache churn and young-gen GC spikes.

## ⚠️ Edge Cases & Gotchas

- **Parquet & ZIP In-Memory Structure Traps**: Columnar formats like **Apache Parquet** buffer an entire **Row Group** (default `128 MB` in many libraries!) in memory to dictionary-encode and compress columns before flushing bytes, while **ZIP** archives accumulate a Central Directory entry (`~70–100 bytes × file_count`) in RAM until the final footer is written. Tune Parquet `row_group_size` down to `16–32 MB` inside memory-constrained pods!

- **Post-Compression S3 `5 MiB` Minimum Part Trap**: You cannot flush a raw `16 MB` input batch directly as one S3 Multipart part after compressing it `6×` down to `2.6 MB`—S3 rejects any non-final part smaller than **`5 MiB` (`EntityTooSmall`)**! Place a `16 MiB` post-compression byte ring buffer *after* `zstd`/`gzip` so S3 `UploadPart` only fires once compressed bytes cross `16 MiB`.

- **Slowloris / Backgrounded Mobile Browser Sockets**: A user who starts a live `2 GB` CSV download on mobile Safari and locks their phone screen can drop the TCP receive window to `0 bytes` for 15 minutes, holding one of your 8 scarce worker semaphore slots hostage. Enforce per-chunk write deadlines (`send_timeout 30s`) or serve downloads via S3 pre-signed URLs so S3's massive edge fleet handles slow client sockets instead of your app pods.

- **Inbound Decompression Bombs (`zip/gzip bomb`)**: Streaming hazards apply equally to **uploads**! Always wrap inbound `gzip`/`zstd` request body streams in a strict byte-counting limit reader (e.g., `500 MiB` decompressed cap); a `4 MB` payload of compressed zeros can otherwise expand into `20 GB` of streamed bytes and exhaust downstream disk or parser queues.

- **Mutable Rows Moving Forward Across Keyset Cursors**: If you paginate a mutable table by `(updated_at, id)` while another background job updates `updated_at = NOW()` on older rows, the same row can jump ahead of your cursor and appear **twice** in the same export! Always paginate exports over an **immutable monotonic sort key** (`(created_at, id)` or append-only `ledger_seq_id`).

## 🧠 Spot the Architecture Flaw

A payments team deploys a 4-pod Kubernetes service (`limits.memory: 2Gi` per pod) to stream multi-gigabyte CSV merchant settlement files directly to users over HTTPS through an **NGINX Ingress Controller**.
- Each Go pod limits concurrency via semaphore to **5 active streams**, fetches **4,000 rows per keyset query** (`~4 MB` per batch), formats CSV rows through a `4 MB` bounded Go channel, and writes directly to `http.ResponseWriter`.
- During load testing with a fast client inside the VPC (`10 Gbps`), memory per Go pod stays completely flat at **`140 MiB`** even across `40 GB` exports.
- On Friday afternoon in production, 12 merchants on slow `5 Mbps` office connections download `25 GB` files simultaneously. None of the Go pods crash—they stay at `145 MiB` RAM—yet **two Kubernetes worker nodes suffer full root-disk exhaustion (`DiskPressure`) and evict 18 unrelated production pods**, while the NGINX Ingress pods spike to `6 GiB` RAM!

What exact proxy parameter broke end-to-end backpressure, and what are the two architectural fixes?

<details>
<summary>Check your reasoning</summary>

**The Root Cause (`proxy_buffering on` in NGINX Ingress)**:
1. NGINX enables **`proxy_buffering on`** by default (spilling unread upstream bytes to `/tmp/nginx` / `/var/cache/nginx` up to `proxy_max_temp_file_size 1024m`—or unlimited if customized).
2. Because the Go pods sat on a fast `10 Gbps` cluster network while the merchants' browsers drained at only `5 Mbps` (`625 KB/s`), NGINX read full speed from the Go pods—making `http.ResponseWriter.Write()` return immediately and tricking the Go pods into thinking the sink was fast!
3. NGINX absorbed the `10 Gbps vs 5 Mbps` speed mismatch into its own memory buffers and ephemeral container overlay disk (`/var/lib/kubelet`), filling the shared worker nodes' root disks and triggering Kubernetes `DiskPressure` pod evictions across unrelated workloads.

**The Two Fixes**:
1. **Immediate Tactical Fix**: Disable proxy buffering on streaming endpoints (`X-Accel-Buffering: no` response header or `nginx.ingress.kubernetes.io/proxy-buffering: "off"`). Now TCP window backpressure propagates unbroken from the merchant's `5 Mbps` socket through NGINX straight into Go's `Write()` syscall, pausing keyset database fetches automatically with **zero disk spill** and `145 MiB` pod RAM.
2. **Principal Long-Term Topology**: Move `25 GB` transfers off live synchronous ingress entirely—have background workers stream into **S3 Multipart Upload** (`16 MB` parts) and redirect merchants (`HTTP 302`) to a **short-lived pre-signed S3 URL**, gaining free HTTP `Range` resume on broken `5 Mbps` Wi-Fi links while keeping cluster ingress 100% free for low-latency API traffic.

</details>
