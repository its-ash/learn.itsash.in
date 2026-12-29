---
title: "Public API gateway"
description: "Protect one shared backend from uneven clients."
section: "Design challenges"
tags: ["design challenges", "public endpoint", "identity", "quota", "upstream"]
---

# Public API gateway

Imagine operating the public B2B API for a logistics or payroll platform serving 400 enterprise partners over a single shared backend. Partner #1 makes 2,000 lightweight `GET /v1/shipments/{id}/status` calls per second that each finish in `3 ms` against an indexed primary key. Partner #2 runs a broken cron script firing 40 concurrent `POST /v1/reports/custom-query` requests per second—each scanning 90 days of ledger rows and holding a PostgreSQL connection and 50 ms of database CPU, making **one heavy query as expensive as 50 status reads**. At the exact same moment, Partner #3 uploads a 150 MB malformed JSON payload, and a leaked API key from Partner #4 starts scraping sequentially across tenant IDs.

A naive setup puts a basic reverse proxy in front of the monolith with a flat `1,000 requests/minute per API key` limit, validates auth tokens by querying the central Auth PostgreSQL database on every single HTTP request, trusts client-supplied `X-Tenant-Id` headers if present, and executes slow report exports synchronously over 60-second HTTP connections. Within seconds, Partner #2's 40 req/s (well below their 1,000 req/min... or a `100 req/s` flat limit!) burns 100% of the shared database connection pool, starving all 399 healthy partners, while a single flat auth-DB hiccup takes down every API route simultaneously.

A Principal Architect designs a Public API Gateway around **cost-weighted token buckets, per-tenant concurrency bulkheads (adaptive Little's Law limits), zero-trust header stripping with local cryptographic verification, route-specific deadlines, and async job offloading**. Request count is a vanity metric; **backend resource cost and in-flight concurrency** are what actually keep shared multi-tenant infrastructure alive.

### Design Challenge Brief

Design a high-reliability Public API Gateway serving 400 enterprise partners in front of a shared multi-tenant backend:
- **Workload skew**: `40,000` lightweight read req/s (`1` cost unit each, `4 ms` upstream p95) mixed with heavy mutation/analytics endpoints where `1` heavy request consumes `50×` the database CPU/IO time of `1` status read.
- **Hard constraints**: One runaway partner must never degrade p99 latency for the other 399 partners; auth verification must add `< 2 ms` without creating a single point of database failure; object-level tenant isolation must prevent cross-partner access.
- **Architectural task**: Sketch the L7 gateway pipeline, identify who owns coarse admission vs fine-grained object authorization, compute cost-weighted quota and concurrency budgets, choose one synchronous dependency to remove from the hot path, and explain how you shed excess load cleanly without breaking routing during control-plane outages.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Classify the route and reject oversized requests.|Resolve the authenticated partner.|Charge cost units appropriate to this operation.|Forward a bounded deadline and verified context." actions="Verify,Check,Route,Reject" fork="3" branch="Backoff" reason="Reject excess traffic" steps="Public endpoint/Identity/Quota/Upstream"}
::

::mask-matrix{title="Per-endpoint gateway controls" columns="Status read, Search, Analytics query, Export job" rows="Cost-weighted token bucket,good;1 unit per read,good;10 units per call,good;50 units per query,good;25 units then 202 Accepted job|In-flight bulkhead,good;32 concurrent reads,good;16 concurrent orders,good;4 concurrent on isolated replicas,idle;2 active jobs|Deadline injection,good;1500 ms cap,good;4000 ms cap,good;8000 ms cap,idle;Polled async job"}
::

Strip all untrusted inbound `X-Internal-*` headers at the edge, enforce route-specific body-size limits before buffering, and match the route to its cost class (`1` unit for status lookup, `10` units for search, `50` units for synchronous aggregation; convert multi-second exports into `202 Accepted` async job polls). Authenticate locally at the gateway using cached JWKS public keys (for OAuth2/JWT) or an L1-cached SHA-256 API-key hash table updated via control-plane streams. Enforce **two** orthogonal defenses: (1) **Cost-Weighted Token Bucket** (`cost_units/sec` per partner and per route tier) and (2) **In-Flight Concurrency Limit** (max concurrent active upstream requests per partner + global upstream bulkhead). Stamp a bounded `grpc-timeout` / `X-Request-Deadline-Ms` and cryptographically signed internal identity context (`X-Verified-Partner-Id`, scopes), leaving fine-grained object ownership (`does shipment X belong to partner Y?`) to the owning domain service.

**Dependency removed from critical path** · Remove synchronous Auth-Database / Control-Plane lookups on every API request (and remove long-running synchronous HTTP report generation by converting exports into durable `202 Accepted` async job IDs backed by object storage).

### Reference Architecture Trade-Offs & Design Rationale
- **Boundary of Responsibility**: The Public API Gateway owns **coarse admission, cryptographic caller identity (`partner_id`), route schema/size bounds, cost-weighted token quotas, per-tenant concurrency caps, and deadline injection**. Upstream domain services own **fine-grained object authorization (`BOLA`)** and transactional invariants (`WHERE partner_id = :verified_id`). Pushing every table's row-ownership rules up into the gateway turns the gateway into a tightly coupled distributed monolith!
- **Why Both Rate Limits AND Concurrency Limits?**: Rate limits (`cost_units/sec`) bound *arrival rate* when the backend is fast; concurrency limits (`max_in_flight`) bound *occupied connections/memory* when the backend slows down (`Little's Law: L = λ × W`). Without concurrency caps, a database latency blip from `4 ms` to `800 ms` multiplies occupied connections `200×` at the exact same legal request rate!
- **Why Control/Data Plane Separation?**: Admin portals where partners rotate keys or edit webhooks undergo frequent deploys and DB migrations. Pushing immutable xDS snapshots with local disk Last-Known-Good bootstrap guarantees the data plane forwards `80,000 RPS` even if the entire Control Plane database goes offline for an hour.

</details>

### Quick Thought Experiment: Why Fair Request Limits Cause Unfair Outages

Your gateway enforces a strict `100 requests/second` limit for every partner. Partner A sends `100 req/s` of `GET /v1/status` (`2 ms` DB CPU each). Partner B sends `60 req/s` of `POST /v1/search` (`80 ms` DB CPU each). Both partners are well inside their `100 req/s` limit—yet Partner B is consuming how many times more database capacity than Partner A, and what happens if 30 partners behave like Partner B?

<details>
<summary>Check your reasoning</summary>

Partner A consumes `100 × 2 ms = 0.20 DB CPU-cores` (`200 ms/s`). Partner B—at *fewer* requests per second (`60 req/s`)—consumes `60 × 80 ms = 4.80 DB CPU-cores` (**`24×` more database capacity than Partner A!**). If 30 out of 400 partners run that same legal `60 req/s` loop (`30 × 4.8 = 144 DB CPU-cores`), they saturate a 128-core database cluster completely while every flat request-rate counter reads `"green / within quota"`. Weighting `/v1/status = 1 unit` and `/v1/search = 40 units` under a `500 units/s` budget immediately caps `/v1/search` at `12.5 req/s/partner` while still allowing `500 req/s` of lightweight status checks, and routing `/v1/search` to an isolated read-replica bulkhead guarantees OLTP writes never starve.

</details>

## Production Topology & Component Wiring

### 1. Edge DDoS & TLS Termination (Cloudflare / AWS ALB + Envoy Edge)
Terminates TLS 1.3 (and **mTLS** for high-security financial/webhook partners), enforces HTTP/2 stream limits (`max_concurrent_streams=100`), drops bodies exceeding route limits immediately (`max_request_bytes=64KB` on status/CRUD routes; `10MB` only on explicit `/uploads` routes using presigned S3 URLs for anything larger), and strips every internal spoofing header (`X-Partner-Id`, `X-Scopes`, `X-Forwarded-User`).

### 2. Data-Plane Envoy Gateway Fleet (Strictly Decoupled from Control Plane)
Stateless **Envoy Proxy** pods (with compiled Rust/C++ filter or co-located local policy engine) hold active routing tables, route cost weights, JWKS public keys, and active API-key SHA-256 digests in **local memory** pushed via xDS from the Control Plane—**persisted to a Last-Known-Good (LKG) local disk snapshot** so new Envoy pods can cold-boot even if the Control Plane DB is completely down.

### 3. Identity & Credential Resolution (`< 0.5 ms` p99)
- **JWT / OAuth2 Bearer Tokens**: Verified 100% locally in CPU using cached asymmetric Ed25519/RS256 JWKS keys + a tiny local/Redis **revocation set** for emergency banned tokens.
- **Opaque API Keys (`pk_live_...`)**: Hashed (`HMAC-SHA256`) and looked up in an in-memory pod table (refreshed via Redis Pub/Sub / xDS revocation stream within `500 ms` of key rotation) with Redis L2 fallback. Zero SQL queries on the hot path!

### 4. Dual-Layer Quota & Concurrency Engine (Local Batching + Redis Cluster)
- **Layer A — Cost-Weighted Rate Limiter**: Every `(method, route_template)` carries a calibrated `cost_weight` (`GET /status = 1`, `POST /orders = 5`, `POST /analytics/query = 50`). Envoy/rate-limit pods lease local micro-batches of tokens (syncing rolling counters every `50–100 ms` asynchronously with Redis Lua GCRA buckets), returning HTTP `429 Too Many Requests` with `Retry-After`, `RateLimit-Remaining`, and `X-Request-Cost` headers.
- **Layer B — Per-Tenant & Global In-Flight Concurrency Bulkheads**: Even a partner within their token rate limit can destroy your backend if an upstream DB shard slows down from `5 ms` to `2,000 ms` (causing `100 req/s × 2s = 200` stuck DB connections). The gateway caps **concurrent in-flight requests per partner** (`32` cheap reads, `4` heavy queries) and isolates heavy analytics routes onto a separate upstream read-replica pool.

### 5. Verified Context Propagation & Upstream Domain Services
Gateway attaches a short-lived signed internal JWT (`partner_id`, `tier`, `scopes`, `trace_id`) plus a strict **deadline header** (`X-Deadline-Epoch-Ms`). Upstream services enforce **Object-Level Authorization** (`WHERE partner_id = :verified_partner_id AND shipment_id = :id`) and pass the remaining deadline directly into PostgreSQL `SET LOCAL statement_timeout` so cancelled gateway requests immediately abort abandoned SQL queries.

### 6. Async Job Offload for Heavy Exports
Any operation exceeding `500 ms` expected DB work (`POST /v1/exports`) never holds an open gateway proxy connection: it charges `25` quota units, enqueues a job in Kafka/SQS, immediately returns `202 Accepted` with `Location: /v1/jobs/{job_id}`, and delivers final CSV/Parquet downloads via short-lived presigned S3 URLs.

| Endpoint Class | Calibrated Cost Weight | Gateway Timeout | Max Per-Partner In-Flight | Upstream DB Target Pool |
| :--- | :--- | :--- | :--- | :--- |
| `GET /v1/shipments/{id}/status` | `1 unit` (`2 ms` DB) | `1,500 ms` | `32` concurrent | Core Replica / Primary Pool (`400` conns) |
| `POST /v1/orders` (Idempotent) | `5 units` (`10 ms` DB) | `4,000 ms` | `16` concurrent | Core Primary OLTP Pool (`400` conns) |
| `POST /v1/analytics/query` | `50 units` (`100 ms` DB) | `8,000 ms` | `4` concurrent | Isolated Analytics Replica Pool (`100` conns) |
| `POST /v1/exports` (Async Job) | `25 units` (Admission) | `2,000 ms` (`202`) | `2` active jobs | Kafka Queue → Offline Worker Pool |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **L7 Gateway Data Plane** | Envoy Proxy (xDS + Rust Wasm/ext_proc or Kong/APISIX data-plane mode) | `max_request_bytes=65536` (default), route `timeout=3000ms` (reads) / `8000ms` (writes), `retry_on` disabled for non-idempotent POSTs without `Idempotency-Key` | Gateway auto-retrying timed-out `POST` or heavy queries without retry budgets triggers a `3×` retry storm that finishes killing a degraded database. |
| **Rate-Limit Algorithm** | Cost-Weighted GCRA (Generic Cell Rate Algorithm) in Redis 7 | Atomic Lua script tracking TAT (Theoretical Arrival Time); Partner Enterprise budget = `2,000 cost_units/s`, Standard = `250 cost_units/s`; Redis `timeout=15ms` fail-fallback to local pod quota (`global_limit / pod_count`) | Naive fixed-window counters (`1-minute buckets`) allow a `2×` boundary spike at `12:00:59` + `12:01:00`, slamming upstream DB pools with double peak load. |
| **Concurrency Bulkheads** | Envoy Circuit Breakers + Adaptive Concurrency Filter | Per-partner max in-flight = `32` (reads) / `4` (heavy); Global upstream cluster `max_requests=1500`, `max_pending_requests=256`, `max_retries=3` (cluster-wide concurrent retry cap!) | Leaving Envoy's default `max_requests=1024` un-tuned across 40,000 RPS causes false `503 UC` overflows, while setting it to `infinity` lets slow DB locks pile up 50,000 queued sockets. |
| **Deadline Propagation** | End-to-End Timeout Budget | Gateway subtracts elapsed hop time and forwards `X-Remaining-Budget-Ms`; App sets Postgres `SET LOCAL statement_timeout = remaining_ms` | Gateway times out client at `3,000 ms` with `504`, **but Postgres keeps running the 45-second runaway SQL query**, zombie-locking connections while the partner retries! |
| **Control/Data Plane Split** | Immutable xDS Snapshots + Local Disk LKG Bootstrap | Control-plane config validation canary (`1` pod before fleet push); `0` runtime control-plane DB calls on request path | Coupling gateway request routing to live PostgreSQL/Admin API reads turns a routine control-plane schema migration into a 100% global API outage. |

## Capacity & Sizing Math

Let's size our shared platform and gateway for **400 partners**, **40,000 sustained RPS** (`80,000 RPS` burst), and a **shared backend database budget**:

### 1. Backend Cost-Unit Calibration
- Suppose our primary transactional backend + read-replica pool safely sustains **`160` database CPU-seconds per wall-clock second** (`160` effective DB cores across primary + replicas at `70%` target max utilization).
- Calibrate endpoint weights directly from p90 measured database CPU/IO execution time:
  - `GET /v1/status`: `2 ms` DB time → define **`1 Cost Unit = 2 ms DB work`**. Total safe global backend budget = **`80,000 Cost Units/s`**.
  - `POST /v1/orders`: `10 ms` DB time → **`5 Cost Units`**.
  - `POST /v1/analytics/query`: `100 ms` DB time → **`50 Cost Units`**.
- **Mathematical Isolation Proof**: At `80,000 Cost Units/s` global ceiling and `2,500 Cost Units/s` max quota for an Enterprise partner, one partner can burst **`2,500` status reads/s** *or* at most **`50` heavy analytics queries/s** (`50 × 50 = 2,500 units`), consuming at most **`3.1%` of total backend capacity**. Under a naive `2,500 req/s` flat request counter, `2,500` heavy queries/s would demand `125,000 Cost Units/s`—**`156%` of total global DB capacity from a single customer!**

### 2. Upstream Concurrency & Connection Pool Sizing (Little's Law)
- Peak traffic mix (`35,000/s` cheap reads at `4 ms` avg latency + `4,000/s` writes at `15 ms` + `400/s` heavy queries at `120 ms`):
  - Cheap reads in-flight: `35,000 × 0.004 s = 140` concurrent requests (`35,000 units/s`).
  - Writes in-flight: `4,000 × 0.015 s = 60` concurrent requests (`20,000 units/s`).
  - Heavy queries in-flight: `400 × 0.120 s = 48` concurrent requests (`20,000 units/s`).
  - **Total active upstream concurrency = `248` in-flight requests** (`75,000 Cost Units/s`).
- **Physical Pool Bulkheading**: Route heavy queries to an isolated **Analytics Read-Replica Pool** capped at `100` PgBouncer server connections (`max 4 in-flight per partner`), and route status/CRUD to the **Core OLTP Pool** capped at `400` PgBouncer server connections. Even if 25 partners simultaneously saturate heavy queries (`25 × 4 = 100` analytics connections maxed out), Core CRUD `GET/POST` operations suffer **`0 ms` connection queue wait**!

### 3. Envoy Fleet, Bandwidth & Rate-Limit Redis Sizing
- **Envoy Data-Plane Pods**: Each 8-vCPU Envoy pod handles `~12,000` TLS 1.3 + local JWT/API-key auth + rate-limit-checked RPS at `50%` CPU → `80,000 burst RPS / 12,000 = 6.7 pods` → deploy **12 Envoy pods across 3 AZs** (`4` per AZ, surviving a full AZ outage below `65%` CPU).
- **Gateway Network Bandwidth**: `80,000 burst RPS × 4 KB` average request+response JSON envelope = `320 MB/s` (`2.56 Gbps` across 12 pods = `213 Mbps/pod`).
- **Rate-Limit Redis Cluster**: `400` partners × `25` route-buckets × `140 bytes` (GCRA TAT timestamp + Redis `dictEntry`/jemalloc metadata) = **`1.4 MB` total RAM**! Memory is trivial—**single-core packet rate is what matters**. Across a 3-primary Redis cluster (`3` primaries + `3` replicas), `80,000 RPS` direct checks = `26,667` Lua ops/s/shard (`~25%` CPU), and with `50 ms` local Envoy token-lease batching (`20 syncs/s × 12 pods × 400 active partners`), Redis drops to `< 10,000 ops/s` (`< 8%` CPU).

## Failure Modes: What Happens When You Skip This

### 1. Flat Request-Count Rate Limiting → "Legal Quota" Backend Meltdown
- **Trigger**: Every partner gets `1,000 req/s`. One partner switches from polling `/v1/shipments/{id}` (`2 ms`) to polling unpaginated `/v1/shipments?updated_since=last_month` (`150 ms` scan) at `800 req/s`.
- **Exact Cascade**: The gateway sees `800 < 1,000` and lets 100% of traffic through! `800 req/s × 0.150 s = 120` continuously pinned Postgres cores—exhausting the shared DB pool in 2 seconds and causing `504 Gateway Timeout` for all 399 healthy partners.
- **Architectural Fix**: Charge **calibrated Cost Units** per endpoint (plus dynamic cost adjustments or response-header post-debiting for variable-page queries), enforce strict `limit <= 100` cursor pagination at gateway schema validation, and cap per-tenant in-flight concurrency on expensive routes to `4`.

### 2. Gateway Timeout Without Upstream Cancellation → Zombie Query Pileup
- **Trigger**: Partner #12 triggers slow queries. Envoy times out at `5,000 ms` and returns `504` to Partner #12, whose SDK immediately retries 3 times.
- **Exact Cascade**: Closing the HTTP socket between Envoy and the App Server (or App Server and PgBouncer) does **not** automatically cancel an active PostgreSQL query unless cancellation/statement timeouts are wired! Partner #12's 3 retries spawn **4 parallel copies** of the same 30-second SQL scan per request, locking up 100% of DB workers long after the gateway disconnected.
- **Architectural Fix**: Propagate remaining deadline headers (`X-Deadline-Ms`), bind context cancellation in the app runtime to abort DB drivers on client disconnect, **and** execute `SET LOCAL statement_timeout = <remaining_ms>` inside every transaction so Postgres self-terminates orphaned work instantaneously.

### 3. Header Spoofing / Broken Object-Level Authorization (BOLA)
- **Trigger**: Downstream microservices trust `X-Partner-Id` assuming "the gateway set it," OR the gateway checks `X-Partner-Id` authentication while `/v1/orders/{order_id}` fetches `SELECT * FROM orders WHERE id = $1` without filtering by `partner_id`.
- **Exact Cascade**: If any path forgets to strip client-supplied `X-Partner-Id` (or hits an internal load balancer directly), an attacker impersonates any tenant; even with valid gateway auth, Partner A calls `GET /v1/orders/99812` belonging to Partner B and steals competitor data.
- **Architectural Fix**: Configure Envoy `request_headers_to_remove` on the untrusted external listener before auth filters run, sign internal context with short-lived mTLS/JWT verified by upstream middleware, and enforce mandatory tenant scoping (`WHERE partner_id = current_setting('app.partner_id')` via Postgres RLS or repository guard) in the owning domain service.

### 4. Rate-Limit Redis Outage → Fail-Closed Outage vs Fail-Open Stampede
- **Trigger**: The rate-limit Redis cluster suffers a network partition or failover freeze for 12 seconds.
- **Exact Cascade**: If Envoy **fails closed** on Redis errors, 100% of all 400 partners get `500/503` even though the backend is completely healthy. If Envoy **fails completely open** (`unlimited`), an active scraper or runaway loop immediately floods the backend unchecked.
- **Architectural Fix**: Configure a `15 ms` timeout on Redis rate-limit checks and **fail degraded to an in-memory local pod token bucket** set to `(partner_quota / active_gateway_pod_count) × 1.2`. All normal partners continue seamlessly with zero outage while abusive spikes remain bounded within ~20% of normal quota.

### Overload Detection, Load Shedding & Recovery Verification
- **Adaptive Load Shedding (CoDel / Little's Law)**: Monitor upstream `p95` queue/service latency in Envoy's Adaptive Concurrency filter. When backend `p95` doubles above baseline (`4 ms → 12 ms`), automatically shed lowest-priority requests first (batch/analytics `503 Retry-After: 5`, then bursty top-talker tenants) while keeping baseline reads/writes for well-behaved partners at `99.99%` success.
- **Verifying Clean Recovery**: Ramp global concurrency limits back up additively (AIMD — Additive Increase, Multiplicative Decrease) only while upstream `5xx/timeout` rate stays `< 0.2%` and PgBouncer `cl_waiting` queue remains `0` for 60 consecutive seconds.

## 💡 Tips & Tricks

- **Operations**: Expose standard IETF `RateLimit` headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, plus `X-Request-Cost` and `Retry-After` on `429`) on **every** response—well-behaved partner SDKs automatically self-pace when they see `RateLimit-Remaining` dropping toward zero, preventing `429` storms before they happen.
- **Resilience**: Enforce a **cluster-wide retry budget** in Envoy (e.g., max `10%` active requests can be retries, or `max_retries=32` globally) and **never** auto-retry `POST/PATCH/DELETE` at the gateway unless the client supplied an `Idempotency-Key` header and the failure occurred before bytes were written to an upstream socket (`connect-failure`, `refused-stream`).
- **Security**: Require hashed API keys with recognizable prefixes (`sk_live_...`) and high-entropy bodies + CRC checksums so GitHub/GitLab secret scanners can detect leaked partner keys automatically and trigger your revocation webhook within seconds.
- **Architecture**: Separate **Workload Lanes** behind the gateway—route `/v1/analytics/*` and `/v1/search/*` to dedicated read-replica upstream clusters so even a worst-case analytical query bug physically cannot touch primary OLTP write capacity.
- **Config Safety**: Validate every gateway routing/rate-limit config change through an automated shadow linter + single-pod canary before xDS fleet rollout; a bad regex route match pushed globally to all Envoy pods is the #1 self-inflicted Tier-0 outage in platform teams.

## ⚠️ Edge Cases & Gotchas

- **Post-Execution Cost Misestimation**: Some endpoints (`GET /v1/events?since=...`) look cheap before execution if `0` rows match, or expensive if `10,000` rows match. Pre-charge a base admission cost (`5` units) at the gateway, cap `LIMIT 200` per page, and optionally report actual DB milliseconds back in an upstream response header (`X-Upstream-Cost`) to debit additional tokens from the partner's bucket asynchronously!
- **Slowloris & Chunked Body Decompression Bombs**: A partner sends `Content-Encoding: gzip` with a `40 KB` compressed payload that expands into a `900 MB` JSON bomb inside the upstream app server's JSON parser (`OOMKilled`). Either disallow compressed request bodies on standard CRUD routes or enforce streaming decompression byte caps (`max_decompressed_bytes`) before buffering.
- **JWKS Rotation Lockout**: When an identity provider rotates signing keys (`kid`), partners start presenting tokens signed with the new `kid` within milliseconds. If your gateway only refreshes JWKS every `60 minutes`, valid partners get `401 Unauthorized` for an hour. Cache JWKS for `15 minutes` **plus** trigger an asynchronous singleflight JWKS refresh (rate-limited to `1 fetch / 10 seconds` to block attacker random-`kid` cache-busting DoS!) whenever an unknown `kid` arrives.
- **Connection Coalescing / NAT IP Sharing**: Never apply strict IP-based rate limits ahead of API-key validation for B2B partners—20 enterprise customers hosted on the same AWS `us-east-1` NAT gateway or corporate proxy can share egress IP ranges or SaaS integration runners (Zapier/Workato), causing noisy-neighbor IP blocks across unrelated customers.
- **GraphQL / Batch Endpoint Cost Multiplier**: If your API exposes `/graphql` or `POST /v1/batch` accepting 50 sub-requests in one HTTP envelope, counting the envelope as `1` request lets clients bypass every rate limit by `50×`. Parse batch array length / AST query depth & field weights at admission and charge the summed cost *before* upstream execution.

## 🧠 Spot the Architecture Flaw

A B2B SaaS gateway runs **10 Envoy pods** in front of an Order Service connected via PgBouncer (`default_pool_size=200` connections to Primary Postgres). They configure:
- Per-partner rate limit: **flat `300 requests/second`** stored in a single Redis instance (with Envoy configured to **fail open with unlimited quota** if Redis takes `> 10 ms`, and **3 automatic retries** on `504` gateway timeouts across all HTTP methods).
- Gateway route timeout = `4,000 ms`, while the Order Service uses default PostgreSQL settings (`statement_timeout = 0` / disabled).
- Partner #47 launches a backfill loop sending **`200 req/s` of `POST /v1/orders/bulk-reconcile`** (no `Idempotency-Key`), where each request takes `1,500 ms` of Primary Postgres lock/CPU time.

Trace the exact math of how Partner #47 collapses the entire platform within 10 seconds despite staying `33%` below their `300 req/s` rate limit, and specify the fixes.

<details>
<summary>Check your reasoning</summary>

**The Exact Collapse Math**:
1. **Concurrency Overload Under "Legal" RPS**: `200 req/s × 1.5 s = 300 concurrent Postgres queries` demanded by Partner #47 alone! Because PgBouncer only has `200` server connections total across all 400 partners, `100` requests immediately queue inside PgBouncer while all 200 DB connections saturate at 100% CPU—pushing query latency past `4,000 ms`.
2. **4× Retry Amplification + Orphaned `statement_timeout=0` Queries**: At `4,000 ms`, Envoy times out **and automatically retries the non-idempotent `POST` 3 times**! Because Postgres has `statement_timeout = 0`, the original `POST` queries *keep executing in Postgres* while Envoy injects `3×` duplicate `POST` calls (`800 req/s` effective demand, causing duplicate bulk reconciliations and corrupting state unless idempotent!).
3. **Fail-Open Blind Spot**: If Redis blips `>10 ms` under load, failing completely open removes all rate enforcement instead of falling back to local per-pod quotas.

**The Architectural Fixes**:
1. **Cost-Weighted Quotas + Async Job Pattern**: Price `bulk-reconcile` at `100 Cost Units` (or better, convert it into an async `202 Accepted` background job queue) and cap per-partner in-flight concurrency on heavy routes to **`2–4` concurrent requests**, isolating read-heavy reconciliations away from the Primary OLTP pool.
2. **Disable Gateway Auto-Retries on Non-Idempotent `POST`s** + enforce cluster-wide retry budgets (`<= 10%` active requests).
3. **Propagate Deadlines to Postgres**: Pass remaining timeout budget from Envoy so the app executes `SET LOCAL statement_timeout = '3800ms'`, ensuring Postgres kills abandoned queries before the gateway gives up.
4. **Fail Degraded to Local In-Memory Token Buckets** (`partner_cost_budget / 10 pods`) whenever Redis exceeds `10 ms`.

</details>

**Related lesson** · [API gateways](/architecture/59-api-gateways)
