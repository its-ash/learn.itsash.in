---
title: "Synchronous vs asynchronous work"
description: "Define exactly what an acknowledgment promises."
section: "Communication"
tags: ["communication", "submission", "durable job", "worker", "status endpoint"]
---

# Synchronous vs asynchronous work

On the first morning of the month, 45,000 corporate accounting teams click **Generate Monthly Statement** within a ten-minute window. Rendering each PDF statement requires querying twelve months of ledger rows, computing tax rollups, formatting multi-page tables, and uploading a signed archive—an operation that takes 14 to 22 seconds of sustained CPU and I/O.

A naive engineering team handles that button click inside the incoming HTTP request handler. Within twelve seconds, every worker thread in the application pool is blocked waiting on PDF rendering.

NGINX hits its upstream timeout at 15 seconds and returns HTTP 504 Gateway Timeout, prompting users and browser scripts to hit retry—multiplying the load while orphaned server threads continue burning CPU in the background for disconnected clients.

A Principal Architect draws a sharp contract boundary around **what an HTTP acknowledgment promises**. Fast validation, permission checks, and durable intent recording happen **synchronously** in under 50 milliseconds.

Anything whose execution time is variable, external-dependency-bound, or longer than a couple hundred milliseconds is converted into a **durable asynchronous operation**: the server persists a job row, returns **HTTP 202 Accepted** with a `Location` status URL and `Retry-After` hint, and hands execution to an isolated, concurrency-bounded worker fleet.

::request-flow{notes="Identify a statement request so retries find the same job.|Persist pending status and input before returning acceptance.|Claim work and write output to a temporary location.|Expose success only after the final result is readable." actions="Persist,Claim,Update,Accept" fork="2" branch="Job receipt" reason="Return an operation ID" steps="Submission/Durable job/Worker/Status endpoint"}
::

::scale-bars{title="Time budgets on the statement path (share of one 22 s run)" bars="Synchronous intake promise. 0.2. ≤ 50 ms|NGINX upstream timeout. 68. 504 fires at 15 s|Full PDF build. 100. 14-22 s of sustained work"}
::

**Quick thought experiment** · Suppose your API pushes a message straight into an in-memory Redis list and immediately returns HTTP 202 Accepted—before writing a job record to PostgreSQL. If the Redis primary crashes 80 milliseconds later before replicating to its replica, what happens when the client polls `GET /operations/op_9821`?

<details>
<summary>Check your reasoning</summary>

The client receives **HTTP 404 Not Found** for an operation ID your API explicitly promised was accepted! Worse, because no durable state exists, neither the user nor an automated recovery job knows whether the request is still queued or vanished forever.

Always commit the durable job record (in `PENDING` state) to primary storage *before* returning HTTP 202, and enqueue dispatch via a transactional outbox or lease-based polling query.

</details>

## Production Topology & Component Wiring

To decouple caller latency from heavy execution without losing jobs or leaking partial files, wire the synchronous intake path completely separate from the asynchronous worker fleet:

1. **Client → Edge CDN / L7 Reverse Proxy (NGINX / Envoy)**:
   - Terminates TLS, enforces per-tenant rate limits, and validates payload size limits (`client_max_body_size = 2m`).
   - Sets a strict `proxy_read_timeout` of **5 seconds** on the synchronous API tier so hung upstreams fail fast instead of pinning file descriptors and ephemeral ports.
2. **NGINX → Stateless API Intake Pool**:
   - Validates the caller's JWT, verifies tenant entitlement, and checks the client's `Idempotency-Key` (or natural deterministic key such as `tenant_id + billing_month`).
   - Opens a short transaction through **PgBouncer** (`pool_mode = transaction`) so idle HTTP sockets never hold dedicated PostgreSQL backend processes.
3. **API Pool → Primary PostgreSQL (`async_operations` + `outbox` tables)**:
   - Inserts a row into `async_operations` with status `PENDING`, input parameters, `attempt_version = 0`, and a unique constraint on `(tenant_id, idempotency_key)`.
   - In the exact same ACID transaction, writes an outbox dispatch row (or relies on worker `FOR UPDATE SKIP LOCKED` polling) to feed **AWS SQS** or **RabbitMQ**.
   - Once PostgreSQL confirms the WAL flush (`synchronous_commit = on`), the API immediately caches the `PENDING` summary in Redis and returns `HTTP 202 Accepted` with `Location: /v1/operations/op_01J9X...` and `Retry-After: 3`.
4. **Work Broker → Isolated Worker Fleet**:
   - Dedicated Kubernetes worker pods pull job IDs with bounded concurrency (for example, 4 concurrent PDF builds per 4-vCPU pod).
   - Each worker atomically transitions the PostgreSQL row to `RUNNING`, increments `attempt_version`, sets `lease_expires_at = now() + 90 seconds`, and sends periodic heartbeats every 30 seconds so crashed workers never leave jobs wedged in `RUNNING` forever.
5. **Worker Fleet → Object Storage (Amazon S3 / GCS)**:
   - The worker streams the generated PDF to an isolated **temporary staging key** (`s3://statements-prod/staging/op_01J9X_v1.pdf`).
   - Only after the upload completes and SHA-256 checksums verify does the worker promote/copy the object to the immutable final key (`s3://statements-prod/final/2026-11/tenant_442.pdf`) and update the PostgreSQL job status to `SUCCEEDED` guarded by `WHERE attempt_version = $current_version`.
6. **Client → Status & Delivery Endpoint (`GET /v1/operations/{id}`)**:
   - Reads cached job state from **Redis** (populated on state transitions with a 30-second TTL, falling back to PostgreSQL read replicas).
   - While `PENDING` or `RUNNING`, returns `HTTP 200 OK` with JSON progress metadata and a progressive `Retry-After` header.
   - Once `SUCCEEDED`, verifies the caller's current RBAC permissions and issues a short-lived pre-signed S3 download URL (15-minute expiry) or an `HTTP 303 See Other` redirect.

### Operation State Machine Contract

Every durable asynchronous operation should follow an explicit, monotonic state lifecycle so clients, support tools, and workers agree on what is retryable versus terminal:

| State | Entered When | Allowed Next States | Client Action |
|---|---|---|---|
| **`PENDING`** | Intake API commits job row | `RUNNING`, `CANCELLED` | Poll after `Retry-After` or listen on SSE/WebSocket |
| **`RUNNING`** | Worker claims lease & bumps `attempt_version` | `SUCCEEDED`, `PENDING` (on retryable failure/lease expiry), `FAILED`, `CANCEL_REQUESTED` | Render progress indicator; keep polling with capped backoff |
| **`CANCEL_REQUESTED`** | User calls `POST /operations/{id}/cancel` while running | `CANCELLED`, `SUCCEEDED` (if finish won the race) | Wait for worker cleanup confirmation |
| **`SUCCEEDED`** | Final S3 artifact promoted & fenced DB update commits | *Terminal (Immutable)* | Fetch artifact via pre-signed URL |
| **`FAILED`** | Deterministic error or `attempt_version >= max_attempts` | *Terminal* (unless explicit manual replay creates new op) | Display structured `error_code` and remediation advice |
| **`CANCELLED`** | Intake cancelled while `PENDING`, or worker aborted cleanly | *Terminal* | Confirm cancellation in UI |

## Technology Choices & Critical Parameters

Choosing the wrong queue visibility timeout or HTTP gateway timer turns clean background processing into duplicate storms or thread starvation. Tune every boundary explicitly:

| Component & Role | Recommended Technology | Critical Operational Parameters | What Happens at the Limit |
|---|---|---|---|
| **L7 Reverse Proxy** | NGINX / Envoy | `proxy_read_timeout = 5s`, `keepalive = 256` upstream sockets, `client_max_body_size = 2m` | Prevents slow endpoints from exhausting ephemeral ports or holding open file descriptors during backend slowdowns. |
| **Durable Job Ledger** | PostgreSQL 16 + PgBouncer | `pool_mode = transaction`, `default_pool_size = 40`, `lock_timeout = 2s`, `statement_timeout = 3s` on API role | Keeps API transactions sub-50ms; prevents 60 API pods × 20 threads from opening 1,200 direct Postgres backends. |
| **Work Broker** | AWS SQS / RabbitMQ | SQS `VisibilityTimeout = 120s` (must be $\ge 4\times$ p99 job duration), `MaxReceiveCount = 5` → DLQ; RabbitMQ `prefetch_count = 2` | If `VisibilityTimeout` is 30s and a large statement takes 35s, SQS hands the same job to a second worker mid-flight! |
| **Status Cache** | Redis 7 Cluster | `maxmemory-policy = allkeys-lru`, key TTL `30s` for `PENDING`/`RUNNING`, `3600s` for `SUCCEEDED`/`FAILED` | Absorbs aggressive client polling (`GET /operations/{id}` every 2–3s) without hammering PostgreSQL replicas. |
| **Artifact Storage** | Amazon S3 / Cloudflare R2 | Strong read-after-write consistency, staging-to-final key promotion, lifecycle rule deleting `staging/` after `24h` | Staging lifecycle cleanup reclaims orphaned multipart uploads from workers killed mid-stream by OOM or spot preemption. |

### Synchronous vs Asynchronous Decision Matrix

| Workload Characteristic | Keep Synchronous (`HTTP 200 / 201`) | Move Asynchronous (`HTTP 202 + Operation URL`) |
|---|---|---|
| **p99 Execution Latency** | Under 150 ms end-to-end | Over 500 ms, or high tail variance (p50 = 100 ms, p99 = 18 s) |
| **External Dependencies** | Local DB + in-region Redis only | Third-party webhooks, LLMs, PDF/video rendering, multi-shard SQL |
| **Failure Recovery** | Caller can immediately retry on 5xx | Worker retries transparently with backoff while user closes tab |
| **Resource Profile** | Lightweight CPU (< 5 ms CPU time, < 2 MB RAM) | Memory-heavy (hundreds of MB) or CPU-pegging per task |

## Capacity & Sizing Math

Let us size the first-of-month statement burst for **45,000 statements submitted over 10 minutes**, with a peak arrival spike of **150 submissions/second** during the busiest 60 seconds, and an acceptable maximum queue wait (SLO) of **under 2.5 minutes**:

| Sizing Metric | Formula / Inputs | Calculated Production Requirement |
|---|---|---|
| **Peak Intake DB Connections** | $150\text{ RPS} \times 0.004\text{ s}$ DB time | `0.6` active avg → **PgBouncer `default_pool_size = 20`** across 4 API pods |
| **Total Burst Compute Volume** | $45,000\text{ jobs} \times 15\text{ s}$ avg duration | **`675,000` job-seconds** (`187.5` CPU-hours) |
| **Concurrent Worker Slots** | $675,000\text{ job-s} / 750\text{ s}$ (`10m` burst + `2.5m` SLA) | **`900` concurrent worker slots** (`225` pods × 4 threads/pod) |
| **Worker Fleet Peak RAM** | `225 pods × 8 GB` (`~2.0 GB` active PDF buffers/pod) | **`1.8 TB` burst fleet RAM** (scales back to `5 pods = 40 GB` off-peak) |
| **Status Polling Read Rate** | $12,000\text{ waiting tabs} / 3\text{ s}$ poll interval | **`4,000` read RPS** served 99.8% from Redis |
| **Redis Status Memory** | $45,000 \times (220\text{ B payload} + 80\text{ B key overhead})$ | **`13.5 MB` raw** → **two `2 GB` HA Redis nodes** |
| **S3 Monthly Statement Storage** | $45,000\text{ PDFs} \times 1.2\text{ MB}$ avg size | **`54 GB/month`** (`108 Mbps` peak outbound worker upload bandwidth) |

1. **Synchronous Intake Tier & Database Write Load**:
   - Peak intake: **150 RPS**.
   - Each submission executes 1 transaction (~4 ms DB execution time) inserting ~600 bytes into `async_operations` plus an outbox pointer.
   - Average active DB connections required: $150\text{ req/s} \times 0.004\text{ s} = 0.6\text{ connections}$.
   - With 10× jitter and cross-AZ latency headroom, **4 stateless API pods** routed through PgBouncer (`default_pool_size = 20`) absorb 150 RPS at < 15 ms p99 latency.
2. **Worker Fleet CPU, RAM & Pod Sizing**:
   - Average job duration: **15 seconds** per statement (12s CPU PDF rendering + 3s ledger query and S3 upload).
   - Single worker slot throughput: $\frac{60\text{ s}}{15\text{ s}} = 4\text{ jobs/minute}$ ($0.0667\text{ jobs/second}$).
   - Total compute budget across the burst: $45,000\text{ jobs} \times 15\text{ job-seconds} = \mathbf{675,000\text{ job-seconds}}$.
   - Average arrival rate across the 10-minute (600s) burst: $\frac{45,000}{600\text{ s}} = 75\text{ jobs/second}$.
   - To complete all 45,000 jobs within $600\text{ s window} + 150\text{ s max tail wait} = 750\text{ seconds}$:
     $$\text{Required Concurrent Worker Slots} = \frac{675,000\text{ job-seconds}}{750\text{ seconds}} = \mathbf{900\text{ concurrent slots}}$$
   - Each worker pod runs **4 vCPUs and 8 GB RAM** handling **4 concurrent PDF threads** (~350 MB peak buffer per PDF thread = 1.4 GB + 600 MB runtime overhead = 2.0 GB active, leaving 6 GB safety margin against 99th-percentile huge enterprise ledgers).
   - Required peak worker pods: $\frac{900\text{ slots}}{4\text{ slots/pod}} = \mathbf{225\text{ worker pods}}$ during the 12.5-minute monthly surge (autoscaled via KEDA on queue drain-time metric, scaling back down to 5 baseline warm pods off-peak).
3. **Status Polling Cache Math (Redis Memory & RPS)**:
   - While up to 12,000 active tabs wait in queue, browsers poll `GET /operations/{id}` every **3 seconds** → $\frac{12,000}{3\text{ s}} = \mathbf{4,000\text{ read RPS}}$.
   - Per-key Redis footprint: `220 bytes JSON status payload + 80 bytes Redis key/dict-entry/jemalloc overhead` = **300 bytes/key**.
   - Storing all 45,000 operation records in Redis: $45,000 \times 300\text{ B} = \mathbf{13.5\text{ MB}}$ raw memory!
   - A small **2 GB HA Redis pair** (Primary + Replica across AZs) serves 4,000 read RPS at < 0.8 ms latency and < 4% of one CPU core, completely shielding PostgreSQL from polling traffic.

## Failure Modes: What Happens When You Skip This

### Failure Summary Matrix

| Failure Scenario | Root Cause | Immediate User Symptom | Primary Architectural Defense |
|---|---|---|---|
| **Shared Pod OOM Kill** | Heavy async tasks running inside sync API containers | `502 Bad Gateway` + vanished background jobs | Separate API & Worker Kubernetes Deployments |
| **Premature Status Flip** | DB `SUCCEEDED` committed before S3 upload closes | `404 NoSuchKey` or truncated PDF download | Stage to temp S3 key → verify ETag → promote → commit |
| **Lease Expiry Split-Brain** | Queue `VisibilityTimeout < p99` job duration | Duplicate webhooks, 2× metered vendor cost | `VisibilityTimeout >= 4× p99` + `attempt_version` fencing |
| **Primary Polling Stampede** | Uncached `GET /operations/{id}` every 500ms | Primary CPU 100%, slow writes & stalled workers | Redis status cache + progressive `Retry-After` headers |

### Detailed Cascade Walkthroughs

- **Shared Thread Pool & Memory Starvation (Sync + Heavy Work on Same Pods)**:
  - *Trigger*: Engineers spawn PDF generation inside an in-process background task on the *exact same* web pods serving login, checkout, and dashboard APIs.
  - *Exact Cascade*: A 150 RPS burst spawns hundreds of concurrent PDF buffers inside web containers. Heap memory crosses the container cgroup limit (`memory.max`), firing the Linux kernel OOM-killer. Kubernetes terminates the web pod mid-flight—dropping 50 active user HTTP connections *and* destroying 8 half-finished background jobs that were only tracked in pod RAM!
  - *Architectural Fix*: Strictly isolate synchronous API pods from background worker pods in separate Kubernetes Deployments with independent CPU/RAM limits, autoscalers, and PgBouncer pools.
- **Premature Status Flip (Reader Sees `404` or Corrupted Partial File)**:
  - *Trigger*: A worker commits `UPDATE async_operations SET status = 'SUCCEEDED'` *before* closing and verifying the S3 upload stream, or overwrites a mutable S3 path over 4 seconds while CDN edge nodes cache the half-written response.
  - *Exact Cascade*: The client polls 10 milliseconds after the database commit, follows the download link, and receives an S3 `404 NoSuchKey` or caches a truncated PDF in their browser.
  - *Architectural Fix*: Enforce strict **write-staging → verify-ETag → promote-immutable-final → commit-fenced-status** ordering. Readers never learn the final artifact URL until every byte is durably sealed on S3.
- **Lease Expiry Split-Brain (Two Workers Executing the Same Job)**:
  - *Trigger*: Worker A claims job `op_77` under an SQS `VisibilityTimeout = 30s`, then hits a massive 100,000-row ledger query taking 38 seconds. At second 30.0, SQS assumes Worker A died and delivers `op_77` to Worker B.
  - *Exact Cascade*: Worker A and Worker B execute simultaneously, firing duplicate webhook notifications, double-billing metered third-party APIs, and racing to overwrite the output pointer.
  - *Architectural Fix*: Set visibility/lease timeouts $\ge 4\times$ p99 job duration, renew leases actively via a background heartbeat every $\frac{1}{3}$ lease interval, and pass the monotonic **`attempt_version` fencing token** on completion (`UPDATE async_operations SET status = 'SUCCEEDED' WHERE id = $1 AND attempt_version = $2`). If `rows_affected == 0`, the zombie worker deletes its temporary staging object and exits cleanly.
- **Polling Stampede on the Primary Database**:
  - *Trigger*: Mobile and web clients poll `GET /operations/{id}` every 500 milliseconds without `Retry-After` backoff or Redis caching, hitting Primary PostgreSQL directly.
  - *Exact Cascade*: 15,000 waiting tabs generate **30,000 SQL queries/second** on the Primary DB, saturating CPU and starving the worker fleet trying to read ledger rows and commit `SUCCEEDED` updates—making jobs run *slower*, which keeps clients polling *longer* in a self-reinforcing outage loop.
  - *Architectural Fix*: Serve status polls exclusively from Redis (backed by read replicas), enforce progressive `Retry-After` intervals (`2s → 4s → 8s → 15s`), or push completion notifications over [Server-Sent Events](/architecture/32-websockets-vs-server-sent-events).

## 💡 Tips & Tricks

- **Operations**: Never delete failed or completed job rows immediately; retain terminal operation records (`SUCCEEDED`, `FAILED`, `CANCELLED`) with structured error codes for 7–30 days so customer support and automated retry scripts can audit exact failure reasons.
- **Idiom**: Model cancellation as a **two-step handshake** (`CANCEL_REQUESTED` → `CANCELLED`). Returning `HTTP 202` on `POST /operations/{id}/cancel` acknowledges the signal honestly while giving the active worker a few seconds to abort its database query, delete S3 staging files, and transition cleanly to `CANCELLED`.
- **Sizing**: Drive worker autoscaling (KEDA / CloudWatch) off **estimated queue drain time** ($\frac{\text{queue\_depth} \times \text{avg\_duration}}{\text{active\_slots}}$), never worker CPU%! Worker CPU stays pinned at 90% whether the queue holds 10 seconds of work or 4 hours of backlog.
- **Latency**: For bimodal tasks (where 90% finish in 60 ms and 10% take 15 seconds), persist the `operation_id` upfront, wait up to a strict `150 ms` internal timer on a fast path, and return `HTTP 200 OK` immediately if done—or `HTTP 202 Accepted` with `Location: /v1/operations/{id}` the instant the `150 ms` budget expires!
- **Safety**: Require [client idempotency keys](/architecture/39-idempotency-and-retries) on job submission (`POST`). Returning the *already-running* `PENDING` or `RUNNING` operation URL when an impatient user clicks "Generate" five times eliminates 80% of wasted burst compute.
- **Cost**: Run stateless, fault-tolerant background worker pods on **Cloud Spot / Preemptible VMs** (60–75% cheaper than On-Demand) by catching `SIGTERM` (`terminationGracePeriodSeconds = 60`), immediately releasing or heartbeating active job leases, and letting on-demand API pods hold the synchronous front door.

## ⚠️ Edge Cases & Gotchas

- **Replica Lag on Immediate Client Poll (`202` Followed Instantly by `404`)**: The client receives `HTTP 202` with `Location: /v1/operations/op_99` and fires `GET /v1/operations/op_99` 12 milliseconds later. If your status handler misses Redis and queries an asynchronous PostgreSQL read replica lagging by 60 milliseconds, it returns `HTTP 404 Not Found`! Always populate the initial `PENDING` Redis cache key *synchronously* before returning `HTTP 202` (and fall back to Primary on cache miss if the ULID timestamp encoded in `op_99` is less than 5 seconds old).
- **Poison-Pill OOM Loop Killing the Entire Worker Fleet**: One malformed enterprise account triggers a 10 GB memory allocation inside a native PDF library, causing the Linux kernel to `SIGKILL` (OOM) the worker container before any `try / catch` block runs. If retry count is only incremented in a catch block, the broker redelivers that poison job infinitely—killing all 225 worker pods one after another! Always rely on broker-side `ApproximateReceiveCount` (SQS) or increment `attempt_version` in PostgreSQL **at claim time before loading the payload**, quarantining to a Dead-Letter Queue after 3–5 claims.
- **Authorization Drift Between Submission and Result Download**: User Alice triggers a confidential payroll export at 09:59 AM (`HTTP 202`), is removed from the HR admin group at 10:00 AM, and polls `GET /v1/operations/op_55` at 10:01 AM to grab the S3 link. Never treat an `operation_id` UUID as permanent bearer capability—re-check tenant ownership and live RBAC permissions on every status and download call.
- **Fat Payloads Bloating Queue & WAL**: Embedding a 12 MB CSV upload directly inside an SQS/RabbitMQ message or PostgreSQL `JSONB` job column stalls WAL replication and exhausts broker RAM. Issue a pre-signed S3 upload URL for large inputs first, then pass only the S3 key + SHA-256 digest in the job submission.
- **Noisy-Neighbor Tenant Monopolizing All 900 Worker Slots**: If one mega-enterprise submits 40,000 backdated report jobs via API, a single FIFO queue starves 5,000 smaller tenants for 12 minutes! Enforce **per-tenant fair queuing / concurrency caps** (e.g., max 40 active worker slots per `tenant_id` via partitioned virtual queues or Redis semaphore) so small tenants still finish in 15 seconds during a whale tenant's batch import.

### Production Async Work Pre-Launch Checklist

- **Durable-Before-202 Rule**: Confirm `async_operations` commits to Primary PostgreSQL (and warms Redis `PENDING` status) *before* returning `HTTP 202 Accepted` so an immediate client poll can never `404`.
- **Lease vs p99 Execution Inequality**: Verify queue `VisibilityTimeout >= 4 × p99_job_duration` plus an active worker heartbeat every $\frac{1}{3}$ lease interval.
- **Atomic Output Publication**: Confirm workers stream artifacts to attempt-scoped staging keys (`staging/{op_id}_v{attempt}`), verify checksums, promote to immutable final keys, and fence status updates with `WHERE attempt_version = $current`.
- **Claim-Time Poison Counter**: Increment `attempt_version` (or rely on broker `ApproximateReceiveCount`) *before* executing job logic so OOM-crashing poison jobs quarantine cleanly to the DLQ after `3–5` claims.

## 🧠 Spot the Architecture Flaw

A SaaS video platform generates thumbnail sprite sheets asynchronously:
- Peak burst: **120 job submissions/second** sustained for **5 minutes** (36,000 jobs total).
- Intake API writes `PENDING` rows to PostgreSQL and enqueues job IDs to **AWS SQS** configured with `VisibilityTimeout = 30 seconds` and `MaxReceiveCount = 3`.
- Worker fleet: fixed pool of **50 Kubernetes pods**, each running **2 concurrent worker slots** (100 concurrent slots total).
- Job execution time: p50 = **12 seconds**, p95 = **24 seconds**, p99 = **42 seconds** (for 4K HDR videos; weighted average = **15 seconds**).
- Workers upload output directly to `s3://prod-media/sprites/{video_id}.jpg` and run `UPDATE jobs SET status = 'SUCCEEDED' WHERE id = $1`.

Every afternoon during peak creator uploads, two severe failures hit simultaneously: valid completed 4K videos end up quarantined in the Dead-Letter Queue while S3 thumbnails corrupt, and queue wait times explode past an hour. Identify both the **timing/correctness bug** and the **capacity math flaw**.

<details>
<summary>Check your reasoning</summary>

1. **Visibility Timeout < p99 Execution Time (Duplicate Storm & Unfenced Overwrites)**:
   - SQS `VisibilityTimeout` is **30 seconds**, while 4K jobs take up to **42 seconds**!
   - For every job running past 30 seconds (over 1,000 videos per burst), SQS assumes the first worker crashed and hands the exact same job to a *second* worker slot at `t = 30s` (and a *third* worker at `t = 60s`), burning scarce worker CPU 3× on the heaviest videos and overflowing jobs into the DLQ once `MaxReceiveCount = 3` trips!
   - Worse, because workers stream directly to the mutable final key `sprites/{video_id}.jpg` without a staging key or `attempt_version` fencing check in `UPDATE jobs`, concurrent workers overwrite and corrupt each other's uploads.
2. **18× Worker Capacity Deficit**:
   - With 100 concurrent slots and a 15-second average duration, each slot completes 4 jobs/minute—giving a total fleet throughput of **400 jobs/minute (6.67 jobs/second)** against an incoming burst of **120 jobs/second (7,200 jobs/minute)**!
   - After the 5-minute burst, $36,000 - (5 \times 400) = 34,000\text{ jobs}$ remain backed up, taking **85 minutes** to drain even without duplicate retries!
3. **The Fix**: Raise SQS `VisibilityTimeout` to **180 seconds** ($\ge 4\times$ p99 of 42s) with a 45-second worker heartbeat (`ChangeMessageVisibility`), write to attempt-scoped S3 staging keys promoted atomically alongside a fenced `WHERE attempt_version = $2` SQL update, and configure KEDA autoscaling on queue drain-time to scale toward ~900 concurrent slots when sub-10-minute completion SLAs are required.

</details>
