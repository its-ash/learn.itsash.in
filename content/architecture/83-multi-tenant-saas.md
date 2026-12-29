---
title: "Multi-tenant SaaS"
description: "Balance customization with isolation and recovery."
section: "Design challenges"
tags: ["design challenges", "tenant lookup", "policy", "shared pool", "tenant partition"]
---

# Multi-tenant SaaS

You are the Principal Architect for a B2B operational reporting and workflow SaaS serving **2,000 corporate tenants**. Nineteen hundred and ninety-nine of them are small and mid-market businesses paying `$250 to $2,500/month`—meaning provisioning 2,000 separate database clusters and 2,000 isolated Kubernetes worker pools would destroy your gross margins on idle memory alone.

Then **Tenant #2000** (a Fortune 100 logistics enterprise) signs a `$1.8M/year` contract bringing two brutal production constraints:
- Their automated warehouse integrations ingest `400 million rows`, and every afternoon their finance analysts schedule massive cross-quarter rollup queries that consume **50% of your entire 200-worker compute fleet and flush shared database buffer caches**.
- Their compliance team adds a non-negotiable contractual SLA: *"If one of our regional admins accidentally runs a bad bulk-delete script at `14:15:00 UTC`, you must restore **ONLY our tenant's data** back to `14:14:30 UTC` within **30 minutes**—with zero data rollback and zero downtime for any other customer, and full row-count verification before reattaching live traffic."*

In a naive single-pool SaaS architecture (one monolithic PostgreSQL database filtering `WHERE tenant_id = ?` in application queries + one global FIFO RabbitMQ/Celery worker queue):
- Tenant #2000 enqueues 600 heavy report jobs into the shared FIFO queue, starving 1,999 smaller businesses whose 2-second invoice exports sit stuck behind them for 14 minutes (**Noisy-Neighbor Starvation**).
- One developer ships a new analytics endpoint missing `AND tenant_id = current_tenant` on a secondary `JOIN`, exposing Tenant A's confidential payroll figures to Tenant B (**Cross-Tenant Data Breach**).
- Rolling back a full-cluster disk snapshot to `14:14:30` is impossible without erasing 15 minutes of committed transactions belonging to the other 1,999 innocent companies!

### Your Design Challenge

Before opening the reference architecture below, sketch your own design:
1. **Request & Worker Routing**: Trace how an incoming API call or async report job resolves its verified tenant identity, enforces compute fairness across a **200-worker fleet**, and routes dynamically between **Shared Pool partitions** and **Dedicated Enterprise Silos**.
2. **Write Ownership & Live Silo Graduation**: Show how a growing customer starts inside a Shared Pool shard and migrates live into a Dedicated Silo cell with **zero data loss and sub-second write cutover**.
3. **Hot-Path Dependency Removal**: Choose **one central Control-Plane dependency to decouple** from the live Data-Plane request path so onboarding or billing database outages never take down live customer traffic.
4. **Surgical Single-Tenant Recovery**: Detail the step-by-step **30-minute Point-in-Time Recovery (PITR)** pipeline—both for the Dedicated Silo whale *and* if an SMB tenant inside a Shared Pool ever needs surgical recovery—including how you prevent duplicate webhook replays and broken auth tokens upon reattachment.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Resolve the tenant using verified account context.|Check whether the requested operation is allowed.|Limit the number of workers one customer can occupy.|Route to the assigned storage location using a versioned map." actions="Resolve,Place,Query,Place,Query" fork="2" branch="Dedicated pool" reason="Isolate a large customer" steps="Tenant lookup/Policy/Shared pool/Tenant partition"}
::

::mask-matrix{title="Blast radius by placement tier" columns="Shared Pool (1999 SMBs), Dedicated Silo (whale)" rows="Noisy-neighbor report floods,warn;60-worker cap frees 40 slots,good;60-150 funded HPA workers|Rogue 100000 CSV export burst,warn;80-90% of fleet stays free,idle|Cross-tenant leak attempt,good;FORCE RLS fails closed,good;isolated cluster + dedicated KMS|Bad bulk-delete at 14:15,bad;full-cluster rollback erases 15 minutes,good;isolated WAL replay + pointer flip in < 10 minutes}"
::

### Reference Architecture Decision

- **Tiered Pool + Silo Cell Architecture Driven by a Versioned Placement Directory**: Extract verified `tenant_id` exclusively from cryptographically signed OIDC/JWT claims at the API Gateway, then resolve storage and queue placement from a locally cached, S3-backed **Versioned Tenant Placement Map** (`tenant_id → {cell_id, db_shard, queue_hand, map_epoch}`).
- **Defense-in-Depth Shared Pool for the 1,999 SMB Tenants**: Pack SMB tenants onto cost-efficient Shared Pool PostgreSQL shards using composite `(tenant_id, id)` primary keys + **`FORCE ROW LEVEL SECURITY` (RLS)** bound via transaction-local `SET LOCAL` wrappers, while isolating shared async compute via **Shuffle Sharding** + per-tenant concurrency semaphores.
- **Online Silo Graduation & Surgical PITR for Enterprise Whales**: Migrate Tenant #2000 online into an isolated **Dedicated Silo Cell** (dedicated PostgreSQL cluster + independent S3 WAL archive + dedicated KMS Customer Managed Key + dedicated HPA worker pool) using logical snapshot + filtered CDC + an epoch-fenced cutover. When Tenant #2000 requests a `14:14:30` restore, replay their dedicated WAL archive into a quarantined green database, verify row/checksum invariants, and flip their Placement Map pointer atomically in `< 10 minutes` without touching any other customer.

**Worked Baseline Estimate** · Across a 200-worker fleet where one whale tenant occupies 100 workers, enforcing a per-tenant concurrency cap of `60` workers immediately frees `40` slots (`140` guaranteed slots for the other 1,999 tenants) while bounding the whale's wait—until live Silo graduation moves 100% of the whale's workload onto dedicated enterprise-funded workers.

</details>

## Production Topology & Component Wiring

### 1. Identity Edge & Static-Stable Placement Router
**Path**: Client → Envoy L7 API Gateway + In-Memory Versioned Placement Map (`placement-v1042.pb`).

- Envoy validates the caller's signed JWT or mTLS certificate, extracts immutable claims `tid` (`tenant_id`) and `tier`, and **strips any client-supplied `X-Tenant-Id` headers** at the perimeter so tenant spoofing is structurally impossible.
- Rather than querying a central tenant-registry microservice on every HTTP call, Envoy and API pods look up `tid` inside an **in-memory Versioned Placement Map**.
- Whenever the Control Plane onboards or migrates a tenant, it writes a newly signed immutable map snapshot to multi-AZ Object Storage (S3/R2) and broadcasts an asynchronous refresh hint via Redis/SNS. **The Control Plane database is 100% removed as a synchronous dependency from the live Data Plane** (Static Stability: if the Control Plane goes completely dark for 4 hours, all 2,000 existing tenants continue serving requests at `0 ms` lookup latency).

### 2. Compute Fairness & Noisy-Neighbor Containment
**Path**: Placement Router → Shuffle-Sharded Pool Queues (`1,999` SMBs) vs. Dedicated Silo Worker Pool (`Tenant #2000`).

- **Shared Pool Compute (`1,999` SMB Tenants)**: A 200-worker async reporting fleet is partitioned into **`N = 40` independent sub-queues (`5 workers` per sub-queue)**. Using **Shuffle Sharding**, each SMB tenant hashes deterministically to a virtual hand of **`k = 4` sub-queues** (capping physical blast radius at `20` workers max), paired with a Redis Lua per-tenant concurrency semaphore (`max_inflight_jobs = 8` for SMB, `60` temporary burst ceiling for pre-migration whales). Even if two rogue SMB tenants dump 100,000 heavy CSV exports simultaneously, at least 32 to 36 sub-queues (**80%–90% of the shared fleet**) remain completely uncontended!
- **Dedicated Silo Compute (`Tenant #2000`)**: The Placement Map routes Tenant #2000 directly to `cell-silo-2000`, backed by an isolated Kubernetes Horizontal Pod Autoscaler worker pool (`60–150` workers) funded directly by their enterprise contract.

### 3. Defense-in-Depth Storage & Mandatory Row-Level Security
**Path**: App Pods → PgBouncer (`pool_mode = transaction`) → Shared Pool Shards vs. Dedicated Silo PostgreSQL Cluster.

- **Shared Pool Shards (`shared-shard-01`, `shared-shard-02`)**: Every multi-tenant table enforces **`tenant_id` as the leading column of every Primary Key, Foreign Key, and B-Tree index** (`PRIMARY KEY (tenant_id, report_id)`), alongside PostgreSQL **`ENABLE ROW LEVEL SECURITY`** and **`FORCE ROW LEVEL SECURITY`** (`USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)`). Every repository call opens an explicit `BEGIN` transaction, binds `SELECT set_config('app.current_tenant', $1, true)` (`is_local = true`!), runs queries, and `COMMIT`s—failing closed to `0 rows` if context is ever omitted.
- **Dedicated Enterprise Silo (`cell-silo-2000`)**: Physically isolated PostgreSQL Primary + Reporting Read Replica + continuous WAL archiving to `s3://pitr-silo-2000/` encrypted with a tenant-dedicated KMS Customer Managed Key (CMK—enabling instant cryptographic erasure if the enterprise ever churns!).

### 4. Zero-Downtime Live Pool-to-Silo Graduation Pipeline
**Path**: Shared Pool Shard (`COPY` Snapshot + Filtered Logical WAL CDC) → New Silo DB + Storage Epoch Fence.

- When growing mid-market Tenant `#1450` upgrades to Enterprise:
  1. **Logical Snapshot & Streaming CDC**: Control Plane provisions `cell-silo-1450`, exports a consistent snapshot (`COPY (SELECT * FROM ... WHERE tenant_id = '1450')` at PostgreSQL `lsn_start`), and streams ongoing logical replication changes filtered strictly to `tenant_id = '1450'`.
  2. **Epoch-Fenced Sub-Second Cutover**: Once replication lag falls below `30 ms`, the migrator holds incoming `tid = 1450` writes at the API layer for `~500 ms`, inserts an **epoch fence record** (`migrated_at_epoch = 1043`) into `shared-shard-01`'s local fence table (causing `shared-shard-01` to immediately reject any straggler write from a pod holding stale map `v1042`!), verifies final LSN parity and row counts, and publishes Placement Map `v1043` pointing `tid = 1450 → cell-silo-1450`.
  3. **Quarantined Cleanup**: Old `tid = 1450` rows stay frozen in `shared-shard-01` for a 7-day verification window before throttled background batch deletion.

## Technology Choices & Critical Parameters

| Architectural Concern | Production Technology | Alternatives Considered | Critical Operational Parameters & Limits |
| :--- | :--- | :--- | :--- |
| **Shared Pool Schema** | **Shared Tables (`tenant_id` Leading PK) + PostgreSQL `FORCE ROW LEVEL SECURITY`** | Schema-per-Tenant (`2,000` schemas × `80` tables = `160,000` relations!) | `160,000` catalog tables in 1 PostgreSQL DB bloats `pg_class`, burns multi-GB per-backend `relcache` RAM, and wedges `pg_dump` and DDL migrations! Shared tables + RLS scale cleanly past `50,000` SMB tenants/shard. |
| **PgBouncer + RLS Safety** | **PgBouncer (`pool_mode = transaction`) + `set_config(..., true)` (`SET LOCAL`)** | Session-level `SET app.current_tenant` over pooled sockets | **Non-negotiable**: Session-level `SET` (`is_local = false`) persists after transaction commit and leaks Tenant A's identity onto Tenant B's next query when PgBouncer recycles backend connections! |
| **Noisy-Neighbor Guard** | **Shuffle Sharding (`k=4` of `N=40` Queues) + Per-Tenant Semaphores + `statement_timeout`** | Single global FIFO RabbitMQ / SQS queue | `statement_timeout = '5s'` on OLTP primary; `statement_timeout = '45s'` + `work_mem = '64MB'` on reporting replicas prevents ad-hoc multi-join aggregations from OOM-killing the primary. |
| **Surgical Tenant PITR** | **Dedicated Silo PostgreSQL + Continuous S3 WAL Archive (`pgBackRest` / `WAL-G`)** | Full shared-cluster disk snapshot rollback | `archive_timeout = '60s'` + streaming `lz4` WAL shipping; restores boot inside a quarantined VPC namespace (`recovery_target_time = '14:14:30 UTC'`) with outbound webhooks stubbed out until verified. |
| **Static-Stable Routing** | **Signed Immutable Placement Map on S3 + Local Envoy/Pod Memory & Disk Cache** | Synchronous gRPC lookup to Central Registry DB on every call | Gateways poll S3/pub-sub asynchronously every `5s` and persist last-known-good map locally; `0 ms` routing overhead and `100%` uptime during Control Plane outages. |

## Capacity & Sizing Math

Let's prove the exact storage, worker fairness, blast-radius combinatorics, and 30-minute recovery math for **1,999 SMB Pool Tenants + 1 Enterprise Whale (`Tenant #2000`)**:

| Dimension | Worked Calculation | Raw / Baseline Outcome | Production Target & SLA Margin |
| :--- | :--- | :--- | :--- |
| **Pool vs. Silo DB Storage** | `1,999 × 400k × 350 B` vs. `1 × 400M × 350 B` | `280 GB` SMB pool; `140 GB` Whale (`40 GB` scans) | **2 Shared Pool Shards (`128 GB RAM`)** + **1 Dedicated Whale Silo (`128 GB RAM`)** |
| **200-Worker Shuffle Sharding** | `N = 40` queues (`5` workers), `k = 4` queues/tenant | `C(40,4) = 91,390` unique hands (`0.0011%` overlap) | **99.9989% SMB blast isolation** + `60`-slot cap / dedicated Silo HPA |
| **Silo 30-Min PITR (`200 GB`)** | `3m` CoW boot + `17.8 GB / 150 MB/s` WAL + `3m` audit | `3.0m + 2.0m + 3.0m + 0.2m` cutover | **~8.2 Minutes verified single-tenant PITR** (`0 ms` impact on 1,999 peers) |
| **Shared-Pool SMB Extract** | `6m` sandbox PITR + `140 MB` `COPY` (`4s`) + `3m` audit/apply | `400,000` tenant rows extracted & reconciled | **~9.5 Minutes surgical SMB recovery** without rolling back shared shard |

1. **Storage & Buffer-Pool Cache Isolation**
   - `1,999` SMB tenants averaging `400,000` rows × `350 bytes` (row tuple + `(tenant_id, created_at)` B-Tree index overhead) = `~280 GB` total (`140 GB` per shard across **2 Shared Pool Shards**, keeping active 30-day working sets pinned inside `128 GB RAM` primaries + reporting read replicas).
   - `Tenant #2000` alone holds `400,000,000 rows × 350 B = 140 GB` and scans `40 GB` working sets per executive report. Isolating `#2000` onto a dedicated `16-vCPU, 128 GB RAM` Silo cluster prevents `40 GB` sequential/hash-aggregate scans from evicting all 1,999 SMB tenants' hot B-Tree pages out of shared RAM.

2. **200-Worker Fairness & Shuffle-Sharding Blast Radius**
   - Before Silo migration, capping any single shared tenant at `60` concurrent workers (`30%` of the 200-worker fleet) immediately frees `40` worker slots compared to Tenant `#2000`'s unthrottled `100-worker` consumption—guaranteeing `140` uncontended workers for the other 1,999 tenants while modestly extending `#2000`'s burst wait by `1.67×`.
   - Inside the `N = 40` sub-queue (`5 workers` each) SMB pool where each tenant draws a hand of `k = 4` sub-queues, the number of unique 4-queue hands is `40! / (4! × 36!) = 91,390`.
   - The probability that a random innocent customer shares all 4 queues with a runaway noisy SMB neighbor is **`1 / 91,390 = 0.0011%`**—eliminating `99.9989%` of noisy-neighbor queue starvation!

3. **30-Minute Dedicated Silo PITR Budget (`200 GB` Enterprise Silo)**
   - Tenant `#2000` corrupts records at `14:15:00 UTC` and demands restoration to `14:14:30 UTC` from the latest `12:00:00 UTC` cloud volume snapshot (`2h 14m 30s` WAL delta at `2.2 MB/s` write rate = `~17.8 GB` compressed WAL):
     - **Step 1 — Boot Quarantined Green Instance from `12:00:00` CoW Volume Snapshot**: Cloud Copy-on-Write volume attach + PostgreSQL startup = **`3.0 minutes`**.
     - **Step 2 — Parallel `pgBackRest` S3 Fetch & NVMe WAL Replay**: Applying `17.8 GB` of WAL at `150 MB/s` NVMe replay throughput up to `recovery_target_time = '14:14:30 UTC'` takes `17,800 MB / 150 MB/s = 119 seconds` (**`2.0 minutes`**).
     - **Step 3 — Automated Quarantine Integrity Audit**: Scripted reconciliation verifying table row counts, foreign-key closure, financial ledger sums, and suppressing pre-`14:15` outbox jobs = **`3.0 minutes`**.
     - **Step 4 — Atomic Placement Map Cutover**: Incrementing `tid = 2000` placement pointer from `silo-2000-blue` to `silo-2000-green` propagates across Envoy caches in **`< 10 seconds`**.
     - **Total Verified Recovery Time**: **`~8.2 minutes`**—comfortably beating the 30-minute SLA with **zero** impact on the other 1,999 customers!

4. **Surgical Shared-Pool Tenant Restore (When an SMB Tenant Needs Recovery)**
   - Never restore a snapshot over a live Shared Pool shard! Boot `shared-shard-01`'s snapshot + WAL to `14:14:30` inside an isolated ephemeral sandbox (`~6.0 minutes`), run `COPY (SELECT * FROM ... WHERE tenant_id = 't_42')` (`400,000 rows ≈ 140 MB` exports in **`4 seconds`**!), validate counts inside a staging table (`2.0 minutes`), and transactionally reconcile **only `t_42`'s rows** inside an RLS-scoped batch (`~1.0 minute`) = **`~9.5 minutes` total**.

## Failure Modes: What Happens When You Skip This

### 1. Cross-Tenant Data Breach via Unscoped Cache Keys or Pooled Session State
- **Trigger**: An engineer caches expensive dashboard payloads in Redis under `dashboard:summary:{slug}` omitting `tenant_id`, OR executes session-level `SET app.current_tenant = 't_acme'` across a PgBouncer `transaction`-pooled connection.
- **Exact Cascade**: Tenant B loads `/dashboards/q4-board` and receives Tenant A's cached board metrics straight from Redis—or inherits Tenant A's sticky session variable on a recycled PgBouncer backend socket, bypassing RLS and reading Tenant A's private database rows!
- **Architectural Fix**: Ban raw Redis/SQL handles in application handlers; route all persistence through a mandatory `TenantScopedContext` layer that automatically prefixes every Redis key (`t:{tid}:...`), S3 prefix (`s3://bucket/{tid}/...`), and search query filter, paired with transaction-local `SET LOCAL` and automated CI cross-tenant canary assertions.

### 2. Central Control-Plane Outage Causing a 100% Global Platform Blackout
- **Trigger**: Every incoming API call makes a synchronous gRPC lookup to a central `tenant-directory-service` (backed by one PostgreSQL instance that also runs Stripe billing webhooks and admin user management) to look up which shard hosts `tenant_id`. A bad billing migration locks the directory database.
- **Exact Cascade**: Even though every Shared Pool shard and every Dedicated Enterprise Silo is 100% healthy, all 2,000 tenants fail immediately with `503 Service Unavailable` because gateways cannot resolve placement!
- **Architectural Fix**: Enforce **Control-Plane / Data-Plane Static Stability**. Publish signed, versioned Placement Maps asynchronously to S3 cached in local gateway memory and disk so live customer traffic runs indefinitely with zero synchronous calls to the Control Plane.

### 3. Split-Brain Lost Writes During Live Pool-to-Silo Migration
- **Trigger**: Control Plane cuts Tenant `#1450` over from `shared-shard-01` to `cell-silo-1450` by publishing Placement Map `v55`. App Pod 1 refreshes `v55` immediately, while App Pod 2 still holds `v54` for 3 more seconds and commits 14 new report edits into `shared-shard-01` *after* final CDC drain finished.
- **Exact Cascade**: Those 14 edits commit `200 OK` into the decommissioned shared shard and disappear forever when the customer's next page refresh reads from `cell-silo-1450`!
- **Architectural Fix**: Commit an **atomic storage-level epoch fence** (`INSERT INTO migrated_tenant_fences(tenant_id, min_epoch) VALUES ('1450', 55)`) inside `shared-shard-01` *before* draining the final WAL LSN and publishing Map `v55`. Any stale Pod 2 attempting a write on `shared-shard-01` hits the fence check, refreshes its Placement Map to `v55`, and transparently retries against `cell-silo-1450`.

### 4. Post-Restore Side-Effect Replay & Token Lockout Storm
- **Trigger**: Operations restores Tenant `#2000`'s Silo database from `14:15:00` back to `14:14:30` and immediately points live workers and traffic at it without scrubbing side-effect queues.
- **Exact Cascade**: Scheduled executive emails and outbound ERP webhooks that already fired at `14:14:45` appear `PENDING` again inside the `14:14:30` snapshot—double-emailing executives and sending duplicate webhook sequence IDs! Meanwhile, service accounts that rotated OAuth refresh tokens at `14:14:50` suddenly fail authentication (`invalid_grant`).
- **Architectural Fix**: Always boot restored snapshots in **Quarantine Mode (`outbound_dispatch = PAUSED`)**, mark pre-incident outbox/cron jobs (`<= 14:15:00`) as `SUPPRESSED_POST_PITR` while advancing monotonic webhook sequence counters past the pre-crash high-water mark, and store auth/credential-rotation tables in an independent non-reverted identity boundary.

## 💡 Tips & Tricks

- **Composite Index Co-Location**: Place `tenant_id` first on **every primary key, foreign key, B-Tree index, and child join table** (`report_widgets(tenant_id, report_id, widget_id)`). Denormalizing `tenant_id` onto child rows lets PostgreSQL evaluate RLS policies with a single local index prefix scan (`0` parent-table joins) and clusters each tenant's data pages contiguously on disk.
- **Unit-Economics FinOps Telemetry**: Tag every OpenTelemetry span, SQL execution timer, background worker CPU counter, and S3 byte gauge with `tenant_id`. Maintaining a live **Per-Tenant Infrastructure Cost vs. Contract Margin Dashboard** flags noisy-neighbor whales early so Sales upgrades them into high-margin Dedicated Silos proactively.
- **Anti-Enumeration 404s**: Return **`HTTP 404 Not Found`** (never `403 Forbidden`) with identical response schemas whenever a user in Tenant A queries a UUID belonging to Tenant B. With RLS active, `SELECT ... WHERE id = $1` naturally returns `0 rows`, preventing cross-tenant resource enumeration.
- **Automated Recovery Chaos Drills**: Run a weekly automated CI/staging drill that corrupts synthetic rows in both a Silo tenant and a Shared Pool tenant, runs your automated shadow PITR + row-checksum verifier, and pages engineering if end-to-end verified recovery exceeds 15 minutes.
- **Cryptographic Offboarding (Crypto-Shredding)**: Encrypt each Enterprise Silo's database volumes, WAL archives, and S3 export prefixes under a dedicated per-tenant KMS Customer Managed Key (`CMK`). When an enterprise offboards under strict contractual data-destruction mandates, revoking and scheduling deletion of their single KMS key cryptographically shreds terabytes of historical backups simultaneously without rewriting shared backup tapes.

### Tenant Isolation Tier Comparison (Pool vs. Bridge vs. Silo)

| Isolation Dimension | SMB Shared Pool (`1,999` Tenants) | Mid-Market Shuffle-Pool | Enterprise Dedicated Silo (`Tenant #2000`) |
| :--- | :--- | :--- | :--- |
| **Database Placement** | Shared tables (`(tenant_id, id)` PK + `FORCE RLS`) | Dedicated PostgreSQL partition on higher-RAM shard | Physically dedicated PostgreSQL Primary + Replica + KMS CMK |
| **Async Worker Compute** | Shuffle-sharded (`k = 4` of `N = 40` queues, cap `8` jobs) | Shuffle-sharded (`k = 6`, cap `25` jobs) | Isolated Kubernetes HPA pool (`60–150` dedicated workers) |
| **Single-Tenant PITR** | Sandbox snapshot boot + `COPY WHERE tenant_id = X` (`~9.5m`) | Partition detach/extract from sandbox (`~9.0m`) | Dedicated green Silo WAL replay + Placement Map flip (`~8.2m`) |
| **Monthly Infra Floor** | `~$1.50 – $8.00 / tenant` | `~$60 – $150 / tenant` | `~$1,800+ / tenant` (funded by `$100k–$1.8M` ARR contract) |

## ⚠️ Edge Cases & Gotchas

- **PostgreSQL Table-Owner & `BYPASSRLS` Blind Spot**: Executing `ALTER TABLE reports ENABLE ROW LEVEL SECURITY` **silently bypasses RLS 100% of the time** if your application connects as the PostgreSQL role that owns the table (such as `postgres` or your DDL migration user)! Run migrations under `db_owner`, run live app pods under a least-privilege `app_runtime` role (`NOBYPASSRLS`, `NOSUPERUSER`), **and** set `ALTER TABLE reports FORCE ROW LEVEL SECURITY` on every table.
- **Global Unique Constraints Leaking Competitor Data**: Declaring `UNIQUE (custom_domain)` or `UNIQUE (connector_slug)` globally across a shared table lets Tenant B discover competitor slugs via unique-violation errors and breaks single-tenant snapshot re-imports! Scope non-global uniqueness strictly per tenant: `UNIQUE (tenant_id, connector_slug)`.
- **PostgreSQL `ANALYZE` Histogram Poisoning by Whale Tenants**: When one large tenant owns `55%` of rows in a shared table while 1,998 SMB tenants own `0.02%` each, PostgreSQL's `pg_stats` Most Common Values (MCV) planner statistics skew toward the whale—causing sudden catastrophic `Seq Scan / Hash Join` plan regressions for tiny tenants after `autovacuum` runs. Graduate any tenant exceeding `5%` of a shared shard's row count into a Silo.
- **Vector & Hybrid Search Post-Filter Recall Collapse**: In semantic search (`pgvector` HNSW or Elasticsearch kNN), retrieving global `top_k = 25` nearest neighbors *first* and filtering `WHERE tenant_id = 'small_smb'` *afterward* returns **zero hits** because all 25 nearest neighbors belong to the 400M-row whale! Always use **tenant-prefiltered ANN indexes** or per-tenant partitioned vector namespaces.
- **Background Cron & Event Consumers Bypassing HTTP Auth Middleware**: Teams religiously set `SET LOCAL app.current_tenant` inside HTTP GraphQL/REST middleware, then forget that async Kafka consumers or nightly billing rollup jobs connect using a privileged internal worker role! Never grant `BYPASSRLS` to background job workers—pass `tenant_id` explicitly in every async job envelope and run async workers through the **exact same `withTenantTransaction(tenantId, fn)` repository wrapper** as live HTTP traffic.

## 🧠 Spot the Architecture Flaw

A B2B SaaS team hosts **1,800 corporate tenants** on a shared PostgreSQL 17 cluster behind **PgBouncer (`pool_mode = transaction`, `default_pool_size = 50`)**. They properly enable `FORCE ROW LEVEL SECURITY` on `invoices` using policy `USING (tenant_id = current_setting('app.tenant_id')::uuid)`.

In their Node.js (`pg.Pool`) HTTP middleware, every incoming authenticated request executes two sequential pool queries:
1. Set tenant context: `await pool.query("SELECT set_config('app.tenant_id', $1, false)", [req.jwt.tenantId])`.
2. Fetch tenant rows: `const { rows } = await pool.query("SELECT id, vendor, amount_cents FROM invoices")`.

Every local QA test (1 developer sending requests sequentially) passes 100%. Ten minutes after deploying to production (`750 RPS` across 1,800 tenants), the CFO of **Acme Health** refreshes her Invoices dashboard and sees **Stark Defense Corp's** confidential invoices! Identify the **two exact PgBouncer + PostgreSQL bugs** that combined to cause a severe cross-tenant data breach.

<details>
<summary>Check your reasoning</summary>

**Two Fatal Connection-Multiplexing Bugs**:
1. **Two Separate Autocommit `pool.query()` Calls Over PgBouncer `transaction` Pooling**: Calling `pool.query(...)` twice without checking out one dedicated client (`client = await pool.connect()`) wrapped inside an explicit `BEGIN ... COMMIT` block executes two **separate autocommit transactions**. Under PgBouncer `pool_mode = transaction`, PgBouncer detaches and recycles the PostgreSQL backend socket **the exact microsecond Query 1 (`set_config`) finishes**! Query 2 (`SELECT ... FROM invoices`) checks out a **completely different PostgreSQL backend socket** from the 50-connection pool—one that was just used 1 millisecond earlier by Stark Defense Corp!
2. **`is_local = false` Leaving Sticky Session State on Recycled Backend Sockets**: Passing `false` as the third argument to `set_config('app.tenant_id', $1, false)` sets the PostgreSQL session variable for the **entire TCP backend connection lifetime** rather than scoping it to the current transaction (`is_local = true` / `SET LOCAL`). All 50 PgBouncer backend sockets stay permanently stamped with whichever tenant touched them last, leaking competitor rows whenever Query 1 and Query 2 hit different sockets!

**The Principal Fix**: Check out **one single dedicated client handle** per unit of work, open an explicit `BEGIN` transaction, bind context strictly transaction-local via `set_config('app.tenant_id', $1, true)` (`is_local = true`, which PostgreSQL automatically resets on `COMMIT` or `ROLLBACK`—even if an exception throws!), run queries on that exact client inside the transaction, and `COMMIT` before releasing the client. Pair this with `NULLIF(current_setting('app.tenant_id', true), '')` in the RLS policy so any uninitialized query safely fails closed with `0 rows`.

</details>

**Related lesson** · [API gateways](/architecture/59-api-gateways)
