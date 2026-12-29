---
title: "Schema migration without downtime"
description: "Evolve stored data while old clients remain active."
section: "Infrastructure"
tags: ["infrastructure", "expand schema", "backfill", "switch reads", "contract"]
---

# Schema migration without downtime

💡 **In plain English**: Two rules keep schema changes safe: (a) **expand first, contract later** — add nullable columns / new tables before you ship code that uses them; (b) never lock a hot table during peak. PostgreSQL's `ALTER TABLE ... ADD COLUMN` takes an ACCESS EXCLUSIVE lock if a long SELECT holds a page — set `lock_timeout: 2s` first.

A rapidly growing marketplace stores 120 million customer profiles in PostgreSQL with a single free-text `address` column (`"742 Evergreen Terrace, Springfield, IL 62704"`). To support real-time regional tax calculation and automated carrier labels, the team must replace `address` with structured `street`, `city`, `postal_code`, and `country_code` columns enforced as `NOT NULL`—while `8,000 RPS` of live checkout queries and profile edits hit the `users` table 24/7.

A well-meaning developer bundles the change into one Tuesday deployment: running `ALTER TABLE` to add and constrain columns, executing a bulk `UPDATE users SET ...`, dropping `address`, and rolling out the new API containers. Within four seconds, PostgreSQL queues behind an **`ACCESS EXCLUSIVE` table lock**, every concurrent `SELECT` and `UPDATE` on `users` piles up behind that lock queue, all 60 API pods exhaust their connection pools in under a second, and when the panicked team rolls the Kubernetes pods back to the previous image, the old pods crash with `ERROR: column "address" does not exist`!

A Principal Architect designs persistence changes around one unbreakable distributed-systems truth: **database schemas and multi-pod application fleets never transition at the same instant**. Because old application pods (`v1`), canary pods (`v2`), queued background messages, and long-running transactions coexist in flight, every breaking schema change must execute as a four-stage **Expand → Dual-Write & Throttled Backfill → Verify Parity & Switch Reads → Contract** state machine spread across independent releases.

::request-flow{notes="Add optional fields before removing old ones.|Copy old records in batches under version checks.|Compare both representations before changing the reader.|Remove legacy fields only after the final client migrates." actions="Add,Reconcile,Remove,Retry" fork="2" branch="Conflict queue" reason="Retry newer edits" steps="Expand schema/Backfill/Switch reads/Contract"}
::

::mask-matrix{title="Lock footprint of each migration step when done right" columns="Catalog lock, Data rewrite, Live traffic" rows="Nullable ADD COLUMN,good;<5 ms metadata only,good;no heap touch,good;nothing blocks|CHECK NOT VALID,good;<5 ms to attach,good;no scan,good;NULL writes stop|VALIDATE CONSTRAINT,good;no ACCESS EXCLUSIVE held,good;no scan,good;SELECT-INSERT-UPDATE stay live|Bundle UPDATE in one deploy,bad;ACCESS EXCLUSIVE queue,bad;120M rows rewritten,bad;60 pods exhaust pools"}
::

> **Quick Prediction**: Suppose your background backfill cursor finishes walking from `id = 1` to `id = 120,000,000` with zero unhandled crashes. Does a completed cursor prove every single row in the `users` table is now migrated and consistent?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No!** While your cursor walked forward over 13 hours, old `v1` pods still running during an early canary window (or legacy cron/microservice writers someone forgot to audit, or conflicted rows skipped into a retry queue) could have inserted or updated rows *behind* your cursor with `NULL` structured fields! Never trust cursor completion alone—always verify zero remaining `v1` writers, run a final indexed reconciliation check (`SELECT COUNT(*) WHERE postal_code IS NULL`), and validate dual-read parity before switching reads or enforcing `NOT NULL`.
>
> </details>

## Production Topology & Component Wiring

Running a zero-downtime schema migration on a live OLTP database wires lock-guarded DDL runners, dual-writing application versions, replica-lag-aware backfill workers, and parity verifiers across four clean deployments:

1. **Stage 1 — Expand Schema (Metadata-Only DDL with Strict Lock Timeout)**:
   - A dedicated migration runner connects **directly to Primary PostgreSQL** (bypassing PgBouncer `transaction` pooling so session parameters stick) and executes **`SET lock_timeout = '1500ms'; SET statement_timeout = '5000ms';`** before adding nullable columns (`ADD COLUMN street TEXT, ADD COLUMN postal_code TEXT, ...`).
   - Adding nullable columns (or non-volatile constant defaults in Postgres 11+) updates only system catalog metadata in `<5 ms` without touching 120 million heap rows. If a long query prevents acquiring the brief catalog lock within `1.5s`, the runner aborts immediately and retries with jittered backoff—**never** sitting in Postgres's lock wait queue where it would block all incoming `SELECT`s!
   - Any supporting indexes are built online via **`CREATE INDEX CONCURRENTLY`** (or a partial index `WHERE postal_code IS NULL` to accelerate reconciliation!).

2. **Stage 2 — Deploy `v2` Dual-Write Code + Replica-Throttled Backfill Worker**:
   - **App Fleet (`v1` → `v2`)**: `v2` writes **both** legacy `address` and structured `street / city / postal_code / country_code` atomically in every `INSERT`/`UPDATE` (bumping `row_version = row_version + 1`), while **continuing to read exclusively from `address`**. If `v2` needs an emergency rollback to `v1`, `address` is 100% up-to-date!
   - **Keyset Backfill Worker & Conflict Queue**: Scans unmigrated historical rows in small `2,000-row` primary-key batches (`WHERE id > $cursor ORDER BY id LIMIT 2000`), parses `address`, and updates rows under an **optimistic concurrency guard** (`WHERE id = $id AND row_version = $read_version AND postal_code IS NULL`). If a live customer edited their profile 10 milliseconds earlier, `0 rows` match and the stale backfill copy is safely discarded (unparseable addresses route to a **Conflict Queue** for geocoder cleanup).
   - **Replication & IOPS Feedback Loop**: After every batch, the worker queries `pg_stat_replication` (`max(replay_lag)`); if any read replica lags beyond `1.5 seconds`, the worker pauses automatically until WAL replay drains.

3. **Stage 3 — Shadow Dual-Read Parity Check & Feature-Flagged Read Cutover (`v3`)**:
   - `v3` reads both representations on live requests, serves the legacy result (initially), compares structured vs legacy output asynchronously, and increments `schema_parity_mismatch_total` on any discrepancy.
   - Once parity holds at `100.000%` and `SELECT id FROM users WHERE postal_code IS NULL LIMIT 1` returns zero rows, an operator flips a runtime feature flag switching live reads to the structured columns—**while keeping dual-writes active** so flipping the flag back remains instant and lossless!

4. **Stage 4 — Online Constraint Validation & Schema Contraction (`v4` + Final DDL)**:
   - Enforce `NOT NULL` without a 20-minute `ACCESS EXCLUSIVE` table lock using Postgres's two-step pattern:
     1. `ALTER TABLE users ADD CONSTRAINT users_postal_nn CHECK (postal_code IS NOT NULL) NOT VALID;` (`<5 ms` catalog lock; immediately blocks future `NULL` writes).
     2. `ALTER TABLE users VALIDATE CONSTRAINT users_postal_nn;` (holds only `SHARE UPDATE EXCLUSIVE`—**zero blocking of live `SELECT`, `INSERT`, or `UPDATE` traffic!**—then `ALTER TABLE users ALTER COLUMN postal_code SET NOT NULL;` flips catalog metadata instantaneously in Postgres 12+!).
   - Deploy `v4` removing all SQL references, ORM field mappings, and dual-writes to `address`. Only after `v4`'s rollback window closes, drop the column (`SET lock_timeout = '1500ms'; ALTER TABLE users DROP COLUMN address;`).

## Technology Choices & Critical Parameters

Assuming an `ALTER TABLE` statement that ran in `12 ms` on your empty laptop database will also run in `12 ms` on a 300 GB production primary is one of the fastest ways to cause a P0 outage.

| Migration Operation | Engine / Tooling | Critical Parameter | Recommended Setting & Behavior at Limit |
|---|---|---|---|
| **DDL Lock Protection** | PostgreSQL (`12–17+`) | `lock_timeout` (`1500ms`) | **Mandatory on 100% of production DDL!** Even a `2ms` `ADD COLUMN` needs `ACCESS EXCLUSIVE`; if queued behind a `45s` analytics `SELECT`, Postgres queues **all new `SELECT`s and `UPDATE`s** behind the waiting `ALTER TABLE`, freezing the entire app in `<1s`! |
| **Online Index Creation** | PostgreSQL `CREATE INDEX CONCURRENTLY` | `maintenance_work_mem = '1GB'` & `INVALID` index cleanup | Runs outside a transaction block across two non-blocking table scans. If interrupted or hitting a duplicate key, it leaves an `INVALID` index that still incurs write overhead—must `DROP INDEX CONCURRENTLY` before retrying! |
| **Online `NOT NULL` / `FOREIGN KEY`** | PostgreSQL `NOT VALID` → `VALIDATE CONSTRAINT` | Lock Upgrade Avoidance (`SHARE UPDATE EXCLUSIVE`) | Standard `SET NOT NULL` (without a validated `CHECK` constraint) or standard `ADD FOREIGN KEY` holds `ACCESS EXCLUSIVE` / `SHARE ROW EXCLUSIVE` across a full table scan, blocking writes for minutes to hours. |
| **MySQL / Aurora MySQL Table Rewrites** | **`gh-ost`** (GitHub Online Schema Transmogrifier) or `ALGORITHM=INSTANT` | `--max-lag-millis=1500` & `--chunk-size=2000` | `ALGORITHM=INSTANT` adds trailing columns in milliseconds; for type changes/rebuilds, MySQL native `INPLACE` applies massive binlog blasts that lag replicas by minutes—**`gh-ost`** copies into a ghost table via binlog tailing and self-throttles whenever replica lag crosses `1.5s`. |
| **Backfill MVCC Hygiene** | PostgreSQL Table Autovacuum Overrides | `autovacuum_vacuum_scale_factor = 0.01`, `cost_limit = 2000` | Default `scale_factor = 0.20` waits until **24 million dead tuples** accumulate on a 120M-row table before vacuuming! Lowering to `0.01` (`1%`) during backfill recycles dead pages continuously every few minutes. |

## Capacity & Sizing Math

Let us calculate the **exact wall-clock duration, WAL replication bandwidth, IOPS budget, and MVCC disk bloat** before launching a backfill across **120 million `users` rows** (`600 bytes` average row width, `72 GB` base heap + `36 GB` across 4 B-Tree indexes):

| Capacity Dimension | Worked Calculation | Operational Impact & Safety Guardrail |
|---|---|---|
| **1. Backfill Duration** | `120,000,000 rows ÷ 2,500 rows/s` (`2,500` = `1,250 rows/tx × 2 tx/s`) = `48,000 s` | **`13.33 hours`** continuous (`~16 hours` with peak-hour throttling pauses). *(A 90M-row subset at `2,500 rows/s` takes exactly `10.0 hours`.)* |
| **2. Primary Write IOPS Share** | `2,500 updates/s` batched into `2` sequential PK-ordered page bursts/s ≈ `600–900` extra write IOPS | Consumes **`<6%`** of a provisioned `16,000 IOPS` NVMe/io2 primary volume, leaving `>94%` headroom for `8,000 RPS` live user traffic. |
| **3. WAL Bandwidth & S3 Archive** | `2,500 rows/s × ~900 B WAL/row` (tuple delta + index entries + periodic `full_page_writes`) = **`2.25 MB/s` (`18 Mbps`)** | Across `3` streaming read replicas = **`6.75 MB/s` (`54 Mbps`)** outbound primary NIC traffic; **`108 GB` total WAL** archived to S3 over 13.3 hours (`replay_lag` stays `<120 ms`). |
| **4. Unmanaged vs Tuned MVCC Disk Bloat** | Every Postgres `UPDATE` writes a new `640 B` tuple! Without vacuum during run: `120M × 640 B + index splits` = **`+105 GB` dead-tuple bloat (`~100%` table doubling!)** | With table `autovacuum_vacuum_scale_factor = 0.01` + `50 ms` sleep between batches so vacuum workers recycle pages in place, net table growth stays **`<8 GB`**! Still verify **`>= 150 GB` (`35%+`) free disk** before starting. |

**Step-by-Step Batch Pacing Formula**:
1. **Pick Target Transaction Latency (`< 40 ms`)**: At `1,250 rows` per `UPDATE`, NVMe sequential index lookups + WAL fsync complete in `~28 ms`, ensuring row locks never collide noticeably with live customer profile edits.
2. **Compute Safe Inter-Batch Sleep**: Running `2 batches/second` (`2,500 rows/s`) spends `2 × 28 ms = 56 ms` working and **`944 ms` idle per second** on that single worker thread—giving background `AUTOVACUUM` and WAL senders uninterrupted disk I/O slots.
3. **Add Adaptive Lag Backoff**: Whenever `replay_lag > 500 ms`, double inter-batch sleep (`500 ms → 1,000 ms → 2,000 ms`); whenever `replay_lag > 1,500 ms`, halt batches completely until replicas drain below `300 ms`.

## Failure Modes: What Happens When You Skip This

1. **The "3-Millisecond DDL" Lock-Queue Outage (`Missing lock_timeout`)**:
   - *Trigger*: `ALTER TABLE orders ADD COLUMN metadata JSONB;` requires `ACCESS EXCLUSIVE` for only `3 ms`. An engineer runs it at 11:00 AM without `lock_timeout`, unaware that an internal financial reconciliation job started a 50-second `SELECT ... FROM orders` 10 seconds earlier (holding `ACCESS SHARE`).

   - *Exact Cascade*: `ACCESS EXCLUSIVE` conflicts with `ACCESS SHARE`, so `ALTER TABLE` enters the lock wait queue behind the 50-second `SELECT`. Because PostgreSQL prevents writer starvation by blocking **every newly arriving `ACCESS SHARE` (`SELECT`) and `ROW EXCLUSIVE` (`INSERT`/`UPDATE`) behind a queued `ACCESS EXCLUSIVE` waiter**, all `8,000 RPS` of live store queries freeze instantly for the remaining 40 seconds—exhausting all 1,200 app connections and crashing checkout site-wide!

   - *Architectural Fix*: Wrap every DDL execution in **`SET LOCAL lock_timeout = '1500ms';`** inside an exponential-backoff retry script (`max 10 attempts`). Failing fast in `1.5s` leaves live `SELECT`s flowing completely unharmed!

2. **Stale Backfill Overwriting Fresh Customer Writes (Lost Update Race)**:
   - *Trigger*: At `t = 0 ms`, the backfill worker reads `id = 88412` (`address = "Old Rd"`). At `t = 35 ms`, customer `88412` updates their address on the website via `v2` dual-write (`address = "New Ave", street = "New Ave"`). At `t = 60 ms`, the backfill worker executes `UPDATE users SET street = 'Old Rd' WHERE id = 88412;`.

   - *Exact Cascade*: The customer's live update is silently overwritten in the new column while remaining `"New Ave"` in the old column—corrupting shipping labels days later when Stage 3 switches reads!

   - *Architectural Fix*: Include **`AND postal_code IS NULL` (or `AND row_version = $snapshot_version`)** in every backfill `WHERE` clause so rows touched by live `v2` dual-writes are automatically skipped.

3. **Premature Column Drop Crashing ORM Metadata & Cached Prepared Plans**:
   - *Trigger*: Engineers confirm business logic no longer reads `users.address`, so they run `ALTER TABLE users DROP COLUMN address` **before** deploying a code build that removes `address` from the ORM entity model (or while `SELECT *` prepared statements remain cached in JDBC/PgBouncer).

   - *Exact Cascade*: Hibernate / Prisma / GORM generates `SELECT id, email, address, street FROM users` from its compiled class definition—immediately throwing `SQLException: column users.address does not exist` on **100% of user lookups**! Even raw `SELECT *` server-prepared statements fail with `ERROR: cached plan must not change result type`.

   - *Architectural Fix*: Never use `SELECT *` in application queries; deploy `v4` explicitly unmapping/ignoring the deprecated column across 100% of pods **first**, wait out `v4`'s rollback window, and execute `DROP COLUMN` in a separate post-deploy cleanup ticket.

4. **Downstream CDC / Webhook Storm from 120-Million-Row Backfill**:
   - *Trigger*: A Debezium WAL-tailing connector streams `users` table changes into Kafka, feeding an Elasticsearch sync worker, Snowflake warehouse loader, and a "Profile Changed" security-alert email service. The team starts a `2,500 rows/s` backfill without warning downstream teams.

   - *Exact Cascade*: `120 million` synthetic `UPDATE` events flood Kafka, backing up Elasticsearch indexing by 9 hours and **sending millions of false `"Your account address was just modified!"` security emails** to sleeping customers!

   - *Architectural Fix*: Tag backfill transactions (`SET LOCAL app.migration_backfill = 'true'` or execute via a dedicated `migrator_role` DB user) and filter non-semantic backfill updates out at the CDC connector / outbox layer.

## Pre-Flight Migration Runbook & Related Chapters

Before executing Stage 1 of any schema migration on a table exceeding `10 million rows` or `1,000 RPS`, sign off on five pre-flight checks:
- **Direct Session Connection**:
  - Confirm the migration runner connects directly to Primary Postgres (bypassing PgBouncer `transaction` pooling) with `lock_timeout = '1500ms'` explicitly verified.
- **Disk & Autovacuum Headroom**:
  - Verify `>= 35%` free primary/replica disk space and temporarily lower table `autovacuum_vacuum_scale_factor` to `0.01` before starting a bulk backfill.
- **Replica Lag Circuit Breaker**:
  - Confirm the backfill worker automatically pauses whenever `max(pg_stat_replication.replay_lag) > 1.5s`.
- **Downstream CDC Notification**:
  - Confirm Debezium, data warehouse pipelines, and customer-notification consumers filter out synthetic backfill mutations.
- **Related Architecture Guides**:
  - Pair online migrations with [Indexes and access paths](/architecture/22-indexes-and-access-paths), [Replication vs clustering](/architecture/23-replication-vs-clustering), [Optimistic vs pessimistic locking](/architecture/25-optimistic-vs-pessimistic-locking), and [Canary and blue-green releases](/architecture/52-canary-and-blue-green-releases).

### Expand-Contract Compatibility Timeline

Tracking which application version reads and writes which column at every deployment milestone guarantees instant, zero-data-loss rollback at any point:

| Release Milestone | Database Schema State | Active App Reads From | Active App Writes To | Safe Instant Rollback To Previous App? |
|---|---|---|---|---|
| **Stage 1 (`DDL Expand`)** | `address (NOT NULL)` + `street..country (NULL)` | `address` (`v1`) | `address` (`v1`) | **Yes** (new columns are nullable & ignored) |
| **Stage 2 (`v2` + Backfill)** | Both present; backfill filling historical `NULL`s | `address` (`v2`) | **Both `address` & `street..`** | **Yes** (`address` remained 100% populated!) |
| **Stage 3 (`v3` Read Flip)** | `100%` rows populated (`parity == 100%`) | **`street..`** (via flag) | **Both `address` & `street..`** | **Yes** (flip feature flag back to `address` in `1s`!) |
| **Stage 4a (`v4` Stop Old)** | `street..` validated `NOT NULL`; `address` made nullable | `street..` (`v4`) | `street..` only (`v4`) | Only after `v3→v4` soak (must make `address` nullable *before* stopping dual-write!) |
| **Stage 4b (`DDL Contract`)** | `DROP COLUMN address` | `street..` (`v4`) | `street..` (`v4`) | Point of completion (rollback window closed) |

## 💡 Tips & Tricks

- **Safety**: Never rename columns or tables in place! `ALTER TABLE users RENAME COLUMN zip TO postal_code` finishes in `2 ms` and **guarantees errors** across the 2–15 minutes while `v1` and `v2` pods overlap during rollout! Always use Expand (`ADD postal_code`) → Dual-Write/Backfill → Switch Reads → Contract (`DROP zip`).

- **Operations**: Run **Squawk** (PostgreSQL) or **Atlas / Skeema** in GitHub Actions on every `.sql` migration file to mechanically block PRs containing `CREATE INDEX` without `CONCURRENTLY`, `ALTER COLUMN TYPE`, `ADD CONSTRAINT` without `NOT VALID`, or missing `lock_timeout`.

- **Sizing**: Have your backfill loop read `batch_size`, `sleep_ms`, and `paused` from a Redis key or config table every 10 batches. If an unexpected marketing surge hits primary CPU at 3:00 PM, on-call can pause the backfill in **1 second** with a single Redis command—no pod restart or redeploy needed!

- **Latency**: Before Stage 3 cutover, verifying zero unmigrated rows across a `120M-row` table via `SELECT COUNT(*) FROM users WHERE postal_code IS NULL` triggers an expensive `72 GB` sequential scan unless indexed. Creating a tiny temporary partial index (`CREATE INDEX CONCURRENTLY idx_users_unmigrated ON users (id) WHERE postal_code IS NULL`) shrinks to **0 bytes** as rows migrate and answers final reconciliation in **`<1 ms`**!

- **Ordering**: Remember to **`ALTER TABLE users ALTER COLUMN address DROP NOT NULL` BEFORE deploying `v4` (which stops dual-writing `address`)**! Forgetting to drop the legacy `NOT NULL` constraint before turning off legacy writes causes `100%` of new user signups on `v4` to fail with `null value in column "address" violates not-null constraint`!

## ⚠️ Edge Cases & Gotchas

- **Table Rewrite Trap**: While `ADD COLUMN tier TEXT DEFAULT 'free'` is an instant `<5 ms` catalog change in Postgres 11+, **`ADD COLUMN external_id UUID DEFAULT gen_random_uuid()`** (or any `VOLATILE` function) **physically rewrites all 120 million rows under an `ACCESS EXCLUSIVE` lock** because every existing row requires a unique evaluated UUID! Add the column nullable with no default, set the default for *future* rows (`ALTER COLUMN external_id SET DEFAULT gen_random_uuid()`), and backfill historical rows in batches.

- **Storage Overhead**: Dropping a `200-byte` `address` column in PostgreSQL merely hides the attribute in `pg_attribute` (`attisdropped = true`); existing 8 KB heap pages retain those dead bytes until rows are subsequently updated or rebuilt online via `pg_repack`.

- **Deadlock Risk**: Adding a foreign key (`ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID`) **still acquires a brief `SHARE ROW EXCLUSIVE` catalog lock on BOTH `orders` AND `users`**! If concurrent transactions lock `users` then `orders` while DDL locks `orders` then `users`, deadlocks occur—always guard DDL with `lock_timeout = '1500ms'` and deterministic lock ordering.

- **Cursor Gap Trap**: If `MIN(id) = 1` and `MAX(id) = 900,000,000,000` (64-bit Snowflake IDs!), stepping `WHERE id BETWEEN cur AND cur + 2000` runs **450 million empty queries**! Always advance your cursor via **`SELECT id FROM users WHERE id > $cursor ORDER BY id ASC LIMIT 2000`**, using the last returned `id` as the next `$cursor`.

- **Replica Lag**: On PostgreSQL hot-standby read replicas, heavy backfill vacuuming generates WAL cleanup records that can conflict with `10-second` reporting queries on replicas. Monitor `pg_stat_database_conflicts` alongside `replay_lag` throughout the backfill!

## 🧠 Spot the Architecture Flaw

A global payments platform needs to widen `ledger_entries.amount_cents` from **`INT` (32-bit signed max `$21,474,836.47`)** to **`BIGINT` (64-bit integer)** on a **400-million-row PostgreSQL table (`280 GB` heap + `190 GB` across 5 indexes, serving `12,000 RPS` live transactions)** before onboarding institutional treasury clients wiring `$50M+`.
- Remembering the lock-queue lesson, a senior engineer writes:
  `SET lock_timeout = '2s'; ALTER TABLE ledger_entries ALTER COLUMN amount_cents TYPE BIGINT;`
- They test the migration on a `50,000-row` staging clone, where it finishes cleanly in **`42 milliseconds`**.
- At 03:00 UTC Sunday (`3,000 RPS` live global card traffic), the migration job runs on production, **acquires the lock immediately in `4 ms` (`lock_timeout` does NOT trip!)**—and then **freezes 100% of global card payments for 38 straight minutes!**

Explain why `lock_timeout = '2s'` failed to protect production, what PostgreSQL physically did on disk for 38 minutes, and the exact zero-downtime migration sequence required.

<details>
<summary>Check your reasoning</summary>

**Why `lock_timeout = '2s'` Did Not Protect Them**:
1. `lock_timeout` bounds **only how long a DDL statement waits in line to ACQUIRE the lock**—it places **zero limit** on how long the DDL **HOLDS** the lock once granted! (And setting `statement_timeout = '5s'` would merely abort the rewrite at second 5 without ever finishing the migration.)
2. Widening a 4-byte `INT` to an 8-byte `BIGINT` alters the physical byte offset of every tuple on disk. PostgreSQL cannot satisfy `INT → BIGINT` via catalog metadata: the instant it acquired `ACCESS EXCLUSIVE` at millisecond `4`, Postgres spent **38 minutes physically copying and rewriting all `280 GB` of heap pages (`400M rows`) plus rebuilding every index touching `amount_cents` from scratch—holding `ACCESS EXCLUSIVE` and blocking `3,000 RPS × 2,280s = 6.84 million` live payments the entire time!** (`50,000 rows` in staging was `8,000×` smaller, hiding the `O(N)` table rewrite inside `42 ms`!)

**The Zero-Downtime `INT → BIGINT` Expand-Contract Solution**:
1. **Expand (`<5 ms` metadata lock)**: `SET lock_timeout = '1500ms'; ALTER TABLE ledger_entries ADD COLUMN amount_cents_v2 BIGINT;`
2. **Dual-Write + Backfill**: Deploy `v2` dual-writing `amount_cents` and `amount_cents_v2` (or attach an ultra-fast `BEFORE INSERT OR UPDATE` trigger `NEW.amount_cents_v2 := COALESCE(NEW.amount_cents_v2, NEW.amount_cents)` if multiple services write), then backfill `400M` historical rows in `2,500-row` keyset batches at `5,000 rows/s` (`~22 hours` online with zero table locks and `<150 ms` replica lag).
3. **Online Constraint + Cutover**: Build replacement indexes via `CREATE INDEX CONCURRENTLY` on `amount_cents_v2`; run `ADD CONSTRAINT ... CHECK (amount_cents_v2 IS NOT NULL) NOT VALID` → `VALIDATE CONSTRAINT` → `SET NOT NULL`; switch application reads and `>$21.4M` institutional writes (`v3`) to `amount_cents_v2`.
4. **Contract**: After `v3` soak completes, drop legacy `amount_cents` references (`v4`) and `DROP COLUMN amount_cents` (optionally renaming `amount_cents_v2` only if wrapped behind an explicit two-phase view or left cleanly as `amount_minor_units`). **Total downtime: `0.0 seconds`.**

</details>
