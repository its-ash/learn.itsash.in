---
title: "Serverless execution"
description: "Handle bursty jobs with bounded concurrency."
section: "Architecture patterns"
tags: ["architecture patterns", "object upload", "trigger", "function", "result"]
---

# Serverless execution

Picture an insurance document-processing platform that sits completely idle at 3:00 AM—zero uploads, zero CPU burn—and then at 9:01 AM Eastern Time receives 48,000 scanned PDF claim packets from broker portals within four minutes.

If you provision a fixed fleet of 60 dedicated VMs to clear that 4-minute morning rush immediately, you pay for 97% idle silicon for the remaining 23 hours and 56 minutes of the day. Conversely, if you wire an S3 upload notification directly into an unthrottled serverless function (such as AWS Lambda or Cloud Run functions) with no concurrency ceiling, the cloud provider happily launches 4,000 microVMs in 15 seconds—and those 4,000 functions simultaneously open 4,000 TCP connections to a PostgreSQL primary configured with `max_connections = 300`, crashing your entire database tier instantly.

A Principal Architect views serverless functions (FaaS) not as "infinite magic compute," but as **ephemeral, single-concurrency microVMs (like AWS Firecracker) governed by Little's Law, cold-start initialization physics, and strict downstream concurrency bulkheads**. Serverless wins decisively when workload duty cycles are spiky and state lives completely outside the sandbox; it loses economically and operationally when sustained high-utilization traffic runs 24/7 or when downstream dependencies lack queue buffering and connection multiplexing.

<details>
<summary>Quick thought experiment: Your Lambda function normally finishes in 250 ms and serves 1,200 requests per second. If a downstream payment gateway slows down from 150 ms to 2.5 seconds, what happens to your active Lambda concurrency—even though user traffic stays flat at 1,200 RPS?</summary>

By Little's Law (`Concurrency = Arrival Rate × Execution Duration`), healthy steady concurrency is `1,200 RPS × 0.25 s = 300 concurrent microVMs`. The moment downstream latency jumps 10× to `2.5 seconds`, active concurrency explodes within seconds to `1,200 RPS × 2.5 s = 3,000 concurrent microVMs`! Without a per-function concurrency bulkhead and aggressive upstream socket timeouts, one slow third-party dependency can burn your entire regional account concurrency quota (often 1,000–3,000) and starve completely unrelated functions in the same cloud account.

</details>

::request-flow{notes="Store the original document under an immutable key.|Enqueue the object version so repeat delivery is identifiable.|Limit concurrent conversions to fit downstream capacity.|Publish to a deterministic location so retries converge." actions="Notify,Invoke,Store,Fork" fork="2" branch="Preview job" reason="Generate a smaller version" steps="Object upload/Trigger/Function/Result"}
::

::scale-bars{title="Little's Law at 1200 RPS: active microVMs" bars="Healthy 250 ms downstream,10,300 concurrent microVMs,flat user traffic|Downstream slows to 2.5 s,100,3000 microVMs demanded,vs a 1000-3000 quota"}
::

## Production Topology & Component Wiring

Never wire bursty storage or webhook triggers straight into unbounded serverless compute when relational databases or rate-limited APIs sit downstream. Insert an explicit shock-absorber queue and connection proxy:

1. **Client → Pre-Signed URL → Object Storage (Amazon S3 / GCS)**
   - Clients never upload 25 MB PDFs through API Gateway or function request bodies (which hit hard `6 MB–10 MB` payload limits and bill per millisecond of slow mobile upload time).
   - A lightweight control endpoint issues a short-lived pre-signed `PUT` URL targeting an immutable content-addressed S3 key (`uploads/{tenant_id}/{sha256_hash}.pdf`) with S3 Object Versioning enabled.
2. **S3 Event Notification → Durable Buffer Queue (SQS Standard + Dead-Letter Queue)**
   - S3 emits an `ObjectCreated` event carrying `bucket`, `key`, and `versionId` directly into an SQS queue rather than invoking the function directly.
   - SQS absorbs 50,000-message morning spikes effortlessly at near-zero cost, retaining jobs durably across multiple AZs for up to 14 days if downstream systems undergo maintenance.
3. **SQS Event Source Poller → Concurrency-Bounded Serverless Pool (Firecracker MicroVMs)**
   - The event source mapping pulls messages from SQS and invokes ephemeral serverless microVMs capped by an explicit **`MaximumConcurrency` ceiling** (for example, `80` concurrent microVMs) tuned to match downstream database capacity.
   - On AWS Lambda, each warm microVM executes **strictly 1 invocation (or 1 batch) at a time**, completely eliminating intra-sandbox noisy-neighbor CPU or heap contention.
4. **Serverless MicroVM → Deterministic Output Key + RDS Proxy / PgBouncer → Primary PostgreSQL**
   - Workers write converted files to a deterministic output key (`outputs/{tenant_id}/{sha256_hash}_v1.json`) so at-least-once SQS duplicate deliveries converge cleanly via idempotent overwrite.
   - Database writes pass through **PgBouncer (`pool_mode = transaction`) or RDS Proxy**, multiplexing hundreds of short-lived microVM sockets onto 40 warm PostgreSQL backend connections.

### Choosing the Right Execution Substrate

| Workload Characteristic | Best Compute Model | Architectural Rationale |
|---|---|---|
| Spiky / low duty cycle (`<20%` daily avg utilization), `<15 min` jobs | **FaaS MicroVMs (AWS Lambda)** | Zero idle cost; scales 0 → 1,000 microVMs in seconds without warm VM overhead. |
| I/O-bound HTTP APIs needing container tooling + scale-to-zero | **Serverless Containers (Cloud Run / Knative)** | Multiplexes `40–80` concurrent I/O requests onto 1 container instance, amortizing cold starts and connection pools. |
| Sustained 24/7 high-RPS traffic (`>30%` steady utilization) | **Long-Lived Containers (Kubernetes / ECS)** | 60–75% lower compute cost per GB-second, hot JIT/L1 caches, zero cold-start tail jitter. |
| Multi-step workflows waiting hours/days on webhooks or humans | **Durable Execution / Orchestration (Temporal / Step Functions)** | Paying FaaS wall-clock RAM charges while `sleep`ing or `await`ing external callbacks wastes huge budget ("serverless pinball"). |

## Technology Choices & Critical Parameters

Every serverless platform couples memory, CPU, visibility timers, and sandbox lifecycles through specific knobs that break under naive defaults:

| Platform / Component | Execution Model | Critical Tuning Parameters | Limit Behavior & Economic Crossover |
|---|---|---|---|
| **AWS Lambda (Firecracker)** | 1 concurrent request/batch per microVM; CPU frozen between calls | `MemorySize` (`1769 MB` = 1.0 full vCPU; linear CPU/NIC scaling), `Timeout` (max `900s`), `ReservedConcurrency`, `/tmp` `EphemeralStorage` (`512 MB`–`10 GB`), `ProvisionedConcurrency` | Cold starts add `120 ms` (Go/Rust/Node) to `2.5s+` (unoptimized JVM/Python ML). Costs **2.5×–4× more** than reserved containers once 24/7 average utilization exceeds ~30%. |
| **Cloud Run / Knative** | Multi-request concurrency per container (`1` to `1000`) | `containerConcurrency = 1` for CPU/memory-heavy PDF/FFmpeg jobs; `40–80` for async I/O APIs; `min-instances`, `max-instances`, `--no-cpu-throttling` (only if background flush needed) | Leaving `containerConcurrency = 80` (default!) on a function that allocates `250 MB` per PDF crashes the container immediately (`80 × 250 MB = 20 GB` OOM!). |
| **SQS Trigger & DLQ Coupling** | Pull-based shock absorber before serverless compute | **`VisibilityTimeout >= 6 × FunctionTimeout`**, Event Source Mapping **`MaximumConcurrency`**, `BatchSize = 1`–`10`, `ReportBatchItemFailures = true`, DLQ `maxReceiveCount = 3`–`5` | Setting Lambda `ReservedConcurrency` *without* SQS `MaximumConcurrency` causes the SQS poller to hit `429` throttles and dump valid messages prematurely into the DLQ! |
| **PgBouncer / RDS Proxy** | Connection pooler shielding PostgreSQL / MySQL | `pool_mode = transaction`, `default_pool_size = 40`, client DB handle initialized in **global module scope** (`max = 1` per single-concurrency microVM) | Initializing DB clients *inside* the request handler leaks sockets across warm invocations and adds `30–70 ms` of TLS + Postgres `fork()` latency to every call. |

## Capacity & Sizing Math

Let us run the exact Little's Law concurrency, queue drain time, and dollar crossover math for our **48,000-document morning rush** plus 12,000 daytime uploads (`60,000 PDFs/day` total):

| Sizing Step | Formula / Relationship | Calculated Value |
|---|---|---|
| **Peak Morning Arrival Rate (`λ_peak`)** | `48,000 PDFs / 240 seconds` (4-minute 9:00 AM burst) | **200 jobs / sec** |
| **Per-Job Resource & Duration (`W`)** | `1,769 MB` RAM (`1.0 vCPU`), `120 MB` `/tmp` scratch, `2.0s` mean (`4.5s` p99) | **2.0 seconds** per PDF |
| **Unbounded Concurrency Spike** | `λ_peak × W_mean` = `200/s × 2.0s` (`900` microVMs at p99!) | **400–900 microVMs** (exceeds safe DB limit!) |
| **Bounded Concurrency Cap (`L_max`)** | Tuned to keep batch DB load `<= 80` connections (`MaximumConcurrency = 80`) | **80 active microVMs** max |
| **Sustained Drain Throughput (`μ`)** | `L_max / W_mean` = `80 microVMs / 2.0 seconds` | **40 jobs / sec** steady completion |
| **Peak Queue Backlog at Minute 4** | `(200/s arrival - 40/s service) × 240 seconds` | **38,400 queued PDFs** in SQS |
| **Time to Drain Remaining Backlog** | `38,400 jobs / 40 jobs/sec` (+ `240s` initial burst window) | **960s (16 min)** drain → **20 min total** (`<30 min` SLA!) |

- **Serverless vs Reserved VM Economic Crossover**:
  - **Spiky Workload (`60k docs/day` = `1.8M docs/month`)**: `1.8M × 2.0s × 1.73 GB` = **`6.23M GB-seconds/month`**. At `~$0.00001667 / GB-s`, Lambda compute costs **`~$104/month`** (+ `$2` SQS). Provisioning fixed VMs capable of handling `200 jobs/sec` (`400 vCPUs` = twenty-five `16-vCPU` nodes 24/7) costs **`~$5,500/month`** (**50× more expensive**).
  - **Steady 24/7 Workload (`200 jobs/sec` nonstop all month = `518.4M docs/month`)**: Lambda compute jumps to **`~$30,000/month`**, whereas twenty-five reserved `16-vCPU` worker VMs running at 80% utilization cost **`~$4,400/month`**—demonstrating why high-duty-cycle workloads should graduate from FaaS to long-lived worker containers!

### Inside a Firecracker MicroVM Lifecycle (Cold vs Warm Physics)

Understanding what physically executes during each phase of a serverless invocation explains every tuning rule in this chapter:

1. **Phase 1 — Cold Sandbox Placement & Boot (`80–180 ms` infrastructure)**:
   - When concurrent requests exceed existing warm sandboxes (`L > warm_count`), the provider control plane selects a bare-metal worker host, boots a lightweight Firecracker microVM kernel + rootfs snapshot, attaches a virtual network device (plus VPC Hyperplane ENI mapping if VPC-attached), and starts the language runtime supervisor.
2. **Phase 2 — Artifact Download & Global Module Init (`40 ms` to `2,500+ ms` user code)**:
   - The platform downloads/mounts your zip or OCI container chunks and executes **top-level global initialization code outside your handler**: SDK imports, TLS root store parsing, JIT/interpreter warmup, and opening `1` persistent connection to RDS Proxy / PgBouncer.
   - *Crucial Billing Detail*: Modern FaaS platforms **bill for Init duration** and cap it at `10 seconds`; heavy unused imports pay both latency and dollar taxes on every scale-out wave.
3. **Phase 3 — Handler Execution (`Invoke`)**:
   - The runtime passes the SQS batch JSON into your handler function. Your vCPU slice runs unthrottled (proportional to `MemorySize`) until your function returns or hits `Timeout`.
4. **Phase 4 — Process Freeze & Warm Idle Eviction (`5–45 minutes` unbilled)**:
   - The instant your handler returns, the hypervisor **pauses the microVM clock and freezes all background threads** (`0` CPU cycles, `$0` cost).
   - If another SQS batch arrives within `~5–15 minutes`, the hypervisor **thaws** the frozen microVM in `<1 ms`, skipping Phases 1 and 2 completely and reusing the already-open PgBouncer TLS socket and `/tmp` directory!
5. **Phase 5 — Reclaim (`Shutdown`)**:
   - After extended idle periods (or periodic security host patching every few hours), the provider sends `SIGTERM` (to registered extensions/containers) and destroys the microVM permanently—proving why zero un-persisted state may ever remain inside `/tmp` or memory between calls.

### End-to-End S3 + SQS Idempotency Contract

To make every retry 100% safe across crashes and duplicate SQS deliveries:

- **Input Identity**: Key every job off the immutable pair `(s3_bucket, s3_key, s3_version_id)` rather than mutable filenames alone.
- **Claim-Check & Fencing**: Before starting a `2.0-second` OCR parse, execute a single `1-ms` query via PgBouncer: `INSERT INTO document_jobs (doc_key, version_id, status) VALUES ($1, $2, 'PROCESSING') ON CONFLICT (doc_key, version_id) DO UPDATE SET ... WHERE status != 'COMPLETED'`. If `status == 'COMPLETED'`, return success immediately in `1 ms` without burning 2 seconds of duplicate OCR CPU!
- **Deterministic S3 Publish**: Write converted artifacts to `s3://processed-claims/{tenant_id}/{doc_sha256}_{version_id}.json` using S3 conditional writes (`If-None-Match: "*"`) or atomic key overwrite, then mark `status = 'COMPLETED'` in Postgres before acknowledging the SQS receipt handle.

## Failure Modes: What Happens When You Skip This

1. **Throttled SQS Poller Dumps Healthy Customer Jobs into the Dead-Letter Queue**
   - **Trigger**: You set `ReservedConcurrency = 50` on the Lambda function to protect PostgreSQL, forget to set `MaximumConcurrency = 50` on the SQS Event Source Mapping itself, and configure `DLQ maxReceiveCount = 3`.
   - **Exact Cascade**: AWS's internal SQS poller fleet scales out independently to read thousands of messages, slams into your function's `50` concurrency wall, receives internal `429 TooManyRequests` throttles, puts the messages back on SQS with an incremented `ApproximateReceiveCount`, and after 3 rapid throttle rejections **moves thousands of completely valid customer documents into the Dead-Letter Queue without ever running 1 line of your code**!
   - **Architectural Fix**: Always enforce `MaximumConcurrency` directly on the **SQS Event Source Mapping** (so the poller itself stops dequeuing past `50`) and set `VisibilityTimeout >= 6 × FunctionTimeout`.

2. **Database Connection Exhaustion & TLS Handshake Storm**
   - **Trigger**: A developer instantiates a default ORM connection pool (`pool_size = 10`) inside a serverless handler without PgBouncer/RDS Proxy. A webhook burst spins up 250 microVMs.
   - **Exact Cascade**: Lazy connections and unclosed pools open `300+` direct TCP sockets against PostgreSQL (`max_connections = 200`). Postgres rejects connections with `FATAL: sorry, too many clients already`—taking down your customer-facing checkout web app alongside background document workers!
   - **Architectural Fix**: Instantiate **`max = 1` DB client in global module scope** (reused across warm calls), route exclusively through **PgBouncer (`pool_mode = transaction`) or RDS Proxy**, and isolate batch credentials with `ALTER ROLE batch_lambda CONNECTION LIMIT 60`.

3. **Cold-Start Timeout Amplification in Synchronous FaaS Chains**
   - **Trigger**: A mobile checkout request traverses API Gateway (`29s` max) → Auth Function → Tax Function → Order JVM Function inside a private VPC right after a release invalidates all warm sandboxes.
   - **Exact Cascade**: Three serial JVM cold starts (`3 × 3.2s = 9.6 seconds` pure initialization) breach the mobile app's `8-second` socket timeout. The mobile SDK retries twice, spawning *triple* the cold-start microVMs while the original timed-out execution finishes committing a charge nobody receives!
   - **Architectural Fix**: Never chain synchronous FaaS calls over HTTP ("serverless Russian dolls"). Consolidate synchronous endpoints into a single lean binary (`<150 ms` cold start), enable JVM SnapStart or `ProvisionedConcurrency` on latency-critical synchronous routes, and enforce [Idempotency and retries](/architecture/39-idempotency-and-retries).

4. **`/tmp` Ephemeral Disk Leak Across Warm MicroVM Reuse**
   - **Trigger**: Invocation #1 downloads a `140 MB` temporary PDF to `/tmp/job_{uuid}.pdf` and returns early on a validation warning without unlinking the file in a `finally` block.
   - **Exact Cascade**: Because Firecracker **reuses the exact same warm microVM and `/tmp` filesystem across dozens of sequential invocations**, default `512 MB` `/tmp` fills completely on the 4th warm call. Every subsequent job routed to that warm sandbox crashes instantly with `ENOSPC: no space left on device` for the next 45 minutes!
   - **Architectural Fix**: Always delete `/tmp` scratch files inside a `try / finally` block **and** sweep `/tmp` clean at the very start of every handler execution.

5. **Multi-Concurrency Container OOM (`containerConcurrency` Mismatch on Cloud Run)**
   - **Trigger**: A team migrates an AWS Lambda PDF renderer (`Memory = 2 GB`, `1` request per microVM, peak per-request RAM = `350 MB`) onto Google Cloud Run (`2 GB` container) leaving Cloud Run's default **`containerConcurrency = 80`** untouched.
   - **Exact Cascade**: Under light testing (`1` request at a time), everything passes. At 9:01 AM burst load, Cloud Run routes `20` simultaneous PDF uploads into **one single `2 GB` container instance** (`20 × 350 MB = 7.0 GB` demand!), immediately `OOMKill`ing the container and dropping all 20 in-flight requests simultaneously!
   - **Architectural Fix**: Whenever migrating CPU-bound or high-memory per-request workloads to container-based serverless platforms (Cloud Run, Knative, Container Apps), explicitly set **`containerConcurrency = 1` to `4`** matching `floor((ContainerRAM - BaseRSS) / PeakPerRequestRAM)`.

## 💡 Tips & Tricks

- **Performance**: On AWS Lambda, CPU cores and network throughput scale strictly proportionally to RAM (`1,769 MB` = `1.0 full vCPU`; `256 MB` = `~0.14 vCPU` heavily time-sliced). Raising a CPU-bound JSON/crypto/PDF function from `256 MB` to `1,769 MB` often speeds execution up by `7×`, delivering **7× lower latency for nearly the exact same dollar bill**!
- **Safety**: Always enable `ReportBatchItemFailures` when processing `BatchSize > 1` from SQS or Kinesis. Without partial failure reporting, if message #10 throws a transient timeout, the runtime returns **all 10 messages** to the queue, wasting compute and risking duplicate side effects on messages 1–9.
- **Operations**: Tree-shake and minify deployment bundles aggressively. Shrinking a Python or Node.js zip artifact from `95 MB` down to `4 MB` cuts cold-start code loading and module `import` latency by `60–75%`.
- **Cost**: Use **S3 Gateway VPC Endpoints** (100% free) whenever VPC-attached functions read or write gigabytes of S3 objects; routing S3 traffic through a managed VPC NAT Gateway adds `$0.045 per GB`—often costing *more* than the serverless compute itself!
- **Sizing**: Run automated power-tuning sweeps (`128 MB`, `512 MB`, `1024 MB`, `1769 MB`, `3008 MB`) against synthetic production payloads before launch to plot the exact `(Latency × Cost)` Pareto frontier rather than guessing RAM sizes.
- **Debug**: Track a module-global `let isColdStart = true` flag (flipped to `false` after invocation #1) and emit it as a structured log dimension so p99 latency alerts distinguish cold-start bursts from actual code regressions.

### Operational Readiness Checklist Before Going Live on FaaS

Before enabling an event trigger on production customer uploads, verify every item in this six-point checklist:

1. **Disjoint Input/Output Prefixes**: Input trigger listens *strictly* on `s3://claims-Bucket/incoming/` while outputs write to `s3://claims-processed-Bucket/completed/`—making infinite self-triggering billing loops structurally impossible.
2. **Event Source Concurrency Ceiling**: `MaximumConcurrency` is set directly on the SQS Event Source Mapping (`<= 50%` of PgBouncer / downstream API capacity), never left at account-wide defaults.
3. **Timer Alignment**: SQS `VisibilityTimeout` is verified `>= 6 × FunctionTimeout`, and HTTP/DB socket timeouts inside code are strictly `< 0.8 × FunctionTimeout` so clean error logs flush before hard hypervisor termination.
4. **Dead-Letter Queue + Replay Runbook**: DLQ `maxReceiveCount = 3`–`5` is attached with a `> 0` visible-message paging alarm and a tested one-command DLQ redrive procedure.
5. **Global Connection Reuse**: TLS HTTP agents, SDK clients, and `max = 1` PgBouncer database handles are initialized at module load time with TCP keepalive enabled.
6. **Scratch Hygiene**: Every `/tmp` write executes inside a guaranteed cleanup block, and `EphemeralStorage` is sized to `>= 2.5×` the maximum accepted S3 upload object size (`Content-Length` enforced on pre-signed upload policy!).

## ⚠️ Edge Cases & Gotchas

- **Frozen Background Threads**: The exact millisecond your handler returns a response, the serverless hypervisor **freezes all vCPU threads** in the microVM until the next event arrives (which might be 20 minutes later, or never). Never fire-and-forget asynchronous telemetry flushes, audit HTTP posts, or cache cleanups after returning—`await` every promise before returning or write structured JSON to `stdout` for platform log agents.
- **At-Least-Once Duplicate Delivery**: SQS Standard queues, S3 events, and EventBridge deliver **at least once**; occasionally two microVMs execute the exact same event concurrently. Always write outputs to deterministic content-derived keys and guard SQL mutations with unique idempotency constraints (`ON CONFLICT DO NOTHING`).
- **Poison-Pill Native Segfault Loop**: If a corrupted PDF causes a C/C++ library (`poppler` / `ImageMagick` / `FFmpeg`) to segfault (`SIGSEGV`), your `try / catch` block never runs because the whole worker process dies! Without an SQS Dead-Letter Queue (`maxReceiveCount = 3`), that poison message retries every visibility interval for **14 consecutive days**.
- **Synchronous Payload Hard Cliffs**: API Gateway + Lambda responses hard-fail with `413 / 502` the instant a serialized response body exceeds **6 MB** (or `256 KB` on SQS payloads). Always pass **claim-check pointers** (`s3://bucket/key?versionId=...`) in messages and return pre-signed S3 download URLs for large generated exports.
- **Account-Wide Regional Concurrency Blast Radius**: All functions in an AWS region share one regional account concurrency pool (`1,000` default unless raised). One runaway recursive S3 trigger (a function writing an output thumbnail back into the **same** S3 bucket/prefix that triggers the function!) can spin up 1,000 microVMs in 3 seconds, starving your production auth functions and racking up a $20,000 bill over a weekend. Always write outputs to a **separate bucket or disjoint prefix** and set `ReservedConcurrency` caps!

## 🧠 Spot the Architecture Flaw

A media startup builds a serverless 4K video-thumbnail generator:

- Creators upload MP4 clips to `s3://raw-videos/`, which pushes events to an SQS queue configured with **`VisibilityTimeout = 60 seconds`** and **`DLQ maxReceiveCount = 3`**.
- The Lambda consumer runs with **`MemorySize = 512 MB`**, **`Timeout = 120 seconds`**, and SQS **`MaximumConcurrency = 200`**.
- Under normal 1080p uploads, FFmpeg extraction finishes in `18 seconds`. During a creator contest, users upload high-bitrate 4K clips that take **`75 seconds`** of CPU to decode—comfortably inside the Lambda's `120-second` timeout!

Yet operators see cloud costs triple, every 4K clip gets processed **3 times in parallel**, and many valid 4K clips end up stranded in the Dead-Letter Queue despite `0` application exceptions in logs! Trace the exact second-by-second timeline and prescribe the two parameter fixes.

<details>
<summary>Check your reasoning</summary>

**The Flaw: `VisibilityTimeout` (`60s`) Is Shorter Than Execution Time (`75s`) and `FunctionTimeout` (`120s`), Compounded by Fractional-vCPU Throttling at `512 MB`**.

1. **The Exact Timeline**:
   - `t = 0s`: MicroVM 1 dequeues the 4K job (`ReceiveCount = 1`). SQS hides the message for `60 seconds`.
   - `t = 60s`: MicroVM 1 is still healthy at 80% completion (finishes at `t = 75s`), so it has not acknowledged/deleted the message yet. Because `VisibilityTimeout = 60s` expired, SQS makes the message visible again! MicroVM 2 immediately pulls the exact same 4K clip (`ReceiveCount = 2`).
   - `t = 120s`: If MicroVM 1's older receipt handle or batch acknowledgment lags or hits concurrency contention while MicroVM 2 is still at `60s` of its `75s` run, SQS expires visibility *again* and hands the job to MicroVM 3 (`ReceiveCount = 3`)—wasting **3× compute** on identical work and pushing any further delay or partial batch retry past `maxReceiveCount = 3` straight into the DLQ!
2. **The Two Concrete Fixes**:
   - Set SQS **`VisibilityTimeout >= 6 × FunctionTimeout`** (`720 seconds` for a `120s` function timeout) so an active worker never loses lease ownership mid-execution.
   - Raise Lambda **`MemorySize` from `512 MB` (`~0.29 vCPU`) to `1,769 MB`–`3,008 MB` (`1–2 full vCPUs`)**: CPU-bound 4K FFmpeg decode drops from `75 seconds` down to `~18 seconds` without raising per-clip dollar cost!

</details>
