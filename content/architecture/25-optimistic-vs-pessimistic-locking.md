---
title: "Optimistic vs pessimistic locking"
description: "Prevent lost updates on scarce resources."
section: "Database architecture"
tags: ["database architecture", "read version", "validate", "conditional write", "commit"]
---

# Optimistic vs pessimistic locking

💡 **In plain English**: Pessimistic = grab the row lock first (`SELECT ... FOR UPDATE`); safe but throttles concurrency to one writer at a time. Optimistic = read with a version, compute, then `UPDATE ... WHERE version = $expected`; fast under low contention, but under 500 concurrent calls all reading version=N, you get ~125,000 wasted retries — quadratic blowout. Choose based on contention probability: hot flash-sale rows go pessimistic; human-typed form edits go optimistic.

### Two races on one Tuesday

Picture two very different race conditions happening on the exact same Tuesday morning. First, in your internal CRM, Support Agent Alice and Support Agent Bob both open Customer Ticket `#4819` (`version = 7`) at 9:00 AM. Alice spends four minutes typing a detailed refund note and clicks Save; ten seconds later, Bob changes a single priority dropdown and clicks Save—silently wiping out Alice's entire four-minute paragraph because his browser submitted the stale `version = 7` snapshot!

Second, at 10:00 AM, Taylor Swift concert tickets drop: **25,000 fans click "Buy Seat A-12" within the same 200-millisecond window**, and an application using naive read-check-write logic without row locks sells Seat `A-12` to **14 different credit cards** simultaneously!

Beginners either ignore concurrency completely (shipping silent **lost updates** and double-sold inventory) or wrap multi-second external Stripe HTTP calls inside pessimistic `SELECT ... FOR UPDATE` database transactions until every connection in PgBouncer freezes and deadlocks! A Principal Architect chooses concurrency control mathematically by **contention probability**, **human/network think time**, and **conflict recovery semantics**: **optimistic concurrency control (OCC)** uses lock-free version compare-and-swap (`WHERE id = $1 AND version = $2`) when conflicts are rare or span user think time, whereas **pessimistic locking** serializes short, sub-10-millisecond high-contention mutations directly inside the database lock manager in strict deterministic lock order.

::request-flow{notes="Read the record together with its current revision.|Compute an edit using that exact version.|Update only if the revision still matches.|Treat a zero-row update as a conflict requiring reconciliation." actions="Fetch,Check,Apply,Reject" fork="2" branch="Conflict" reason="Stored version changed" steps="Read version/Validate/Conditional write/Commit"}
::

::scale-bars{title="Redundant attempts at 500 concurrent callers on one hot row" bars="Pessimistic atomic UPDATE,0,1 attempt per unit sold with zero retries|Optimistic CAS round 1,99.8,499 of 500 attempts are wasted retries|Optimistic CAS full retry storm,99.6,500 useful attempts inside 125250 total updates"}
::

<details>
<summary>Check your reasoning: Quick thought experiment before diving in</summary>

**Scenario**: 500 concurrent requests arrive simultaneously to decrement inventory on a single flash-sale SKU (`stock = 500`). If you use **Optimistic Locking** (`READ stock, version` → `UPDATE ... SET stock = stock - 1, version = version + 1 WHERE sku = $1 AND version = $v`) with automatic retry loops on conflict (`0 rows updated`), how many total database `UPDATE` attempts will execute to sell all 500 units?

**Answer**: Up to **`500 × 501 / 2 = 125,250` database queries** (a **250× retry storm**)! In round 1, all 500 pods read `version = 1`; **1 wins** and **499 fail** and retry. In round 2, 499 pods read `version = 2`; **1 wins** and **498 fail** and retry! Under high contention on a single hot row, optimistic locking collapses into quadratic `O(N²)` wasted database CPU, whereas a single atomic `UPDATE skus SET stock = stock - 1 WHERE sku = $1 AND stock >= 1` executes **exactly 500 row-locked operations** (`O(N)`) with zero retries!

</details>

## Production Topology & Component Wiring

In production, concurrency control spans three distinct layers—HTTP conditional headers across human think time, pooled short database transactions, and idempotent external side-effect boundaries:

1. **Human / UI Think-Time Boundary (HTTP `ETag` + `If-Match` Optimistic Guard)**:
   - **Never hold a database connection or row lock open while waiting for a human or an external third-party API!**
   - `GET /v1/tickets/4819` reads PostgreSQL via `db-reader`, closes the database transaction immediately, and returns `ETag: "v7"` to Alice's browser.
   - Four minutes later, Alice's browser sends `PATCH /v1/tickets/4819` with `If-Match: "v7"`. The API pod executes a single atomic statement on Primary: `UPDATE tickets SET notes = $1, version = version + 1 WHERE id = 4819 AND version = 7`. If `rows_affected == 0`, the API immediately returns **`409 Conflict` (or `412 Precondition Failed`)** with the fresh `v8` payload so the UI shows a clean 3-way merge diff instead of overwriting a colleague's work.
2. **High-Contention Short Mutation Path (Pessimistic / Atomic SQL via PgBouncer)**:
   - When reserving scarce inventory (`Seat A-12` or wallet balances), the API pod acquires a connection from **PgBouncer (`pool_mode = transaction`)**, begins an explicit short transaction (`SET LOCAL lock_timeout = '1500ms'`, `SET LOCAL statement_timeout = '3000ms'`), acquires deterministic row locks (`SELECT ... FROM seats WHERE id IN ($sorted_ids) ORDER BY id ASC FOR UPDATE`), validates business invariants, inserts an immutable `reservations` record (`status = 'HELD'`, `expires_at = NOW() + INTERVAL '8 minutes'`), and **`COMMIT`s in < 4 milliseconds**—releasing the row lock and PgBouncer connection *before* ever calling Stripe!
3. **External Payment Completion (Two-Step Reservation / Saga)**:
   - With the seat safely held via database state (`status = 'HELD'`), the stateless pod calls Stripe outside any DB transaction using an `Idempotency-Key`. When Stripe responds (or sends a webhook 800 ms later), a second `< 3 ms` transaction transitions `HELD → CONFIRMED` (or a background reaper / lazy check releases expired holds back to `AVAILABLE`).

## Technology Choices & Critical Parameters

Selecting the right locking primitive depends on contention rate, transaction duration, and whether the invariant spans one row, multiple existing rows, or *non-existent* phantom ranges:

| Concurrency Mechanism | Engine Primitive | Ideal Contention & Duration | Critical Parameters | Failure Mode at the Limit |
| :--- | :--- | :--- | :--- | :--- |
| **Optimistic Version CAS (`version` / `ETag`)** | `UPDATE ... SET version = version + 1 WHERE id = $1 AND version = $2` | Low contention (`< 5%` conflict rate) OR multi-second/minute human UI edits | Monotonic integer `version` (avoid low-res 1-second timestamps due to sub-second collisions!), bounded jittered backoff if auto-retrying | High contention (`> 20%` conflict) triggers `O(N²)` retry storms that saturate DB CPU while p99 latency explodes. |
| **Single-Statement Conditional Pushdown** | `UPDATE inv SET qty = qty - $n WHERE id = $1 AND qty >= $n RETURNING qty` | Very high contention on numeric counters/quotas (`1,000–5,000` updates/s on 1 row) | Implicit microsecond row lock held only for the single C-level executor step (**no multi-round-trip app lock hold!**) | Even single-statement updates cap around ~`3,000–6,000 TPS` on 1 single physical row due to WAL flush + tuple lock queue; beyond that, split into sub-buckets or Redis/TigerBeetle. |
| **Pessimistic Row Lock (`FOR NO KEY UPDATE`)** | `SELECT ... FOR NO KEY UPDATE` (or `FOR UPDATE SKIP LOCKED` for job queues) | High contention multi-step check + multi-table mutation (`< 10 ms` total tx time!) | `lock_timeout = 1.5s`, `deadlock_timeout = 1s`, prefer `FOR NO KEY UPDATE` over `FOR UPDATE` in PG when PK isn't changing! | `FOR UPDATE` in PG blocks child table foreign-key `INSERT` checks on that parent row! `FOR NO KEY UPDATE` avoids unnecessary FK lock contention. |
| **Snapshot / Serializable Isolation (`SSI`)** | PostgreSQL `ISOLATION LEVEL SERIALIZABLE` (`SQLSTATE 40001`) | Complex multi-row/phantom invariants (e.g., *"no doctor on-call shift overlap"* where no single row exists yet to lock!) | Mandatory client retry loop on `40001` (`serialization_failure`), `max_pred_locks_per_transaction` | Forgetting `40001` retry handling turns expected serialization aborts into `500 Internal Server Error` user crashes; also examine PG `btree_gist` `EXCLUDE USING gist` constraints for native range-overlap prevention! |
| **Distributed Lease Lock (Redis / etcd)** | etcd Lease + Revision Fencing Token (avoid unfenced single-node `SET NX PX` for data correctness!) | Coordinating coarse external work (cron leader, minimizing duplicate external API calls)—**never** as sole DB corruption guard without fencing! | Monotonic **fencing token** (`lease_rev`) validated by downstream storage (`WHERE last_token <= $token`) | GC pause or NTP jump outlives Redis `PX 5000` TTL; Process A wakes up thinking it still holds the lock while Process B also holds it—corrupting unprotected storage! |

### Concurrency Anomaly Matrix Across Isolation Levels

Understanding *which* database isolation level prevents *which* concurrency bug stops teams from assuming default `READ COMMITTED` protects multi-statement business logic:

| Concurrency Anomaly | What Happens Physically | PostgreSQL `READ COMMITTED` (Default) | PostgreSQL `REPEATABLE READ` (Snapshot) | PostgreSQL `SERIALIZABLE` (`SSI`) | Explicit `FOR NO KEY UPDATE` Row Lock |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Dirty Read** | Reading uncommitted changes from an active tx that later rolls back | **Prevented** | **Prevented** | **Prevented** | **Prevented** |
| **Lost Update** | Two txns read `balance = 100`, both compute `-40` in app RAM, both write `60` (`$40` vanishes!) | **VULNERABLE!** (Silent overwrite!) | **Prevented** (2nd writer aborts with `40001`!) | **Prevented** (`40001` abort) | **Prevented** (2nd reader waits on lock, sees `60`!) |
| **Non-Repeatable Read / Read Skew** | Tx reads `checking = 100`, concurrent transfer moves `100` to `savings`, Tx reads `savings = 200` (sees impossible `$300` total!) | **VULNERABLE!** | **Prevented** (consistent MVCC snapshot at first statement) | **Prevented** | Prevented on locked rows |
| **Write Skew (Disjoint Rows)** | Two doctors both check `on_call >= 2`, then each updates **their own separate row** to `off_call`, leaving `0` on call! | **VULNERABLE!** | **VULNERABLE!** (Different rows modified → zero row-write conflict!) | **Prevented** (`SIRead` predicate locks detect RW-antidependency cycle!) | Prevented **only if** locking a shared parent `schedule` row! |

### Why Unfenced Distributed Locks Fail Without Storage Fencing Tokens

Suppose you use Redis Redlock or `SET lock:invoice:99 <uuid> NX PX 5000` to stop two billing workers from double-modifying an invoice stored in S3 or an unversioned database:

1. **Worker 1** acquires the Redis lock (`TTL = 5,000 ms`) and prepares the updated invoice payload—then hits a **6,200 ms stop-the-world JVM GC pause** (or container CPU throttling stall) right before sending the write packet!
2. At `5,001 ms`, Redis expires the lock key automatically.
3. **Worker 2** acquires `lock:invoice:99`, reads the state, writes the updated `v2` invoice to storage at `5,400 ms`, and finishes cleanly.
4. At `6,200 ms`, **Worker 1 wakes up from GC**, completely unaware `6.2 seconds` elapsed, and flushes its already-serialized `v1` socket write straight over Worker 2's committed `v2` data!
5. **The Fix (Monotonic Fencing Tokens)**: Your lock service (e.g., etcd `ModRevision` or database sequence) must issue a strictly increasing integer **`fencing_token` (`33` to Worker 1, `34` to Worker 2)**, and the **storage engine itself** must enforce `WHERE max_fencing_token < $token`—rejecting Worker 1's stale token `33` because storage has already seen token `34`!

### Lock Selection Decision Protocol

Before writing a single mutation query, run every endpoint through these four Principal Architect rules:

1. **Does the interaction span human reading/editing time (`> 200 ms`)?**
   - Always use **Optimistic Concurrency (`version` / HTTP `ETag` + `If-Match`)** and propagate `409 Conflict` to the UI. Never keep a database connection open across client round trips.
2. **Does the operation call an external HTTP API, message broker, or object store (`Stripe`, `Twilio`, `S3`)?**
   - Split into a **3-phase Reservation State Machine**: (a) `< 3 ms` DB transaction setting `status = 'PENDING/HELD'` + unique `idempotency_key` → `COMMIT`; (b) External network call with `Idempotency-Key`; (c) `< 2 ms` DB transaction finalizing `CONFIRMED` or compensating `RELEASED`.
3. **Is it a single-row numeric quota, inventory counter, or credit balance under heavy burst contention (`> 100 writes/s`)?**
   - Push the check and mutation into **one atomic SQL `UPDATE ... WHERE stock >= $qty RETURNING stock`** statement so the tuple lock lives for microseconds inside the C executor rather than milliseconds across network round trips.
4. **Does the invariant span multiple rows or prevent overlapping time/schedule ranges?**
   - Sort existing target IDs strictly `ASC` and lock in a single `SELECT ... WHERE id = ANY($sorted) ORDER BY id ASC FOR NO KEY UPDATE`, or enforce non-overlapping intervals declaratively in PostgreSQL via `EXCLUDE USING gist (room_id WITH =, during WITH &&)`.

## Capacity & Sizing Math

Let us prove mathematically where the crossover threshold lies between Optimistic Retries, Pessimistic Multi-Trip Transactions, and Single-Statement Pushdown—and why holding locks across an external API call destroys connection pools via **Little's Law (`L = λ × W`)**.

| Checkout Locking Architecture (`2,000 req/s` Total, `800 req/s` on 1 Hot SKU) | DB Tx Hold Time (`W`) | Active PG Connections Needed (`λ × W`) | Max Single-SKU Throughput | Queries Executed per `500` Hot Sales | Result on `120`-Conn PgBouncer Pool |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Anti-Pattern: `FOR UPDATE` Held Across Stripe (`450 ms`)** | `455 ms` | **`910` connections (`758%`!)** | **`2.2 sales/s`** | `500` (all queued for minutes) | **Total site outage in `< 150 ms`** |
| **Naive Optimistic CAS Loop on Hot SKU (`800 req/s`)** | `3.0 ms` per try | `35–90` connections (retry storm) | `~180 sales/s` (40%+ fail max retries) | **`12,000–125,000` wasted CAS retries** | High DB CPU burn & false buyer errors |
| **Two-Step Hold (`FOR NO KEY UPDATE` → `COMMIT` → Stripe)** | **`3.0 ms`** | **`6` connections (`5%` of pool!)** | **`~1,250 sales/s`** | `1,500` (`SELECT` + `INSERT` + finalize) | **Zero errors, `< 15 ms` hot-key p99** |
| **Single-Statement Atomic SQL Pushdown (`UPDATE ... WHERE qty > 0`)** | **`1.8 ms` (`0.18 ms` row lock)** | **`3.6` connections (`3%` of pool!)** | **`~5,000 sales/s`** | **`500` atomic updates (`O(N)`)** | **Idle database (`< 8%` CPU)** |

### Workload Assumptions
- **Flash sale peak**: **2,000 checkout requests/s (`λ = 2,000/s`)** competing across **50 hot SKUs** (`40 requests/s` per SKU) plus **1 mega-drop SKU** receiving **`800 requests/s`**.
- **PostgreSQL + PgBouncer pool**: `default_pool_size = 120` server connections to Primary.
- **Timings**: App↔DB local AZ round-trip = `0.6 ms`; single SQL statement execution + sync WAL commit = `1.8 ms`; external Stripe payment API latency = **`450 ms` average (`2,200 ms` p99)**.

### Step-by-Step Sizing Calculation

1. **The Fatal Trap — Holding `SELECT ... FOR UPDATE` Across Stripe (`W = 455 ms`)**:
   - By **Little's Law**, concurrent locked DB connections required = `λ × W = 2,000 req/s × 0.455 s` = **910 active PostgreSQL connections** permanently tied up doing zero CPU work just waiting on Stripe sockets!
   - Because PgBouncer only has **120 connections**, **790+ requests immediately queue**, `query_wait_timeout` triggers cascading `503` failures, and on the mega-drop SKU (`800 req/s`), serialized 455 ms holds limit throughput to **`1 / 0.455 s = 2.2 sales per second`**! The 800th user in line waits `800 × 0.455 s = 364 seconds` (6 minutes!).
2. **Two-Step Hold Pattern (`SELECT ... FOR NO KEY UPDATE` + `COMMIT` Before Stripe)**:
   - Transaction time `W` = `0.6 ms (SELECT lock) + 0.6 ms (INSERT hold) + 1.8 ms (WAL commit)` = **`3.0 ms` (`0.003 s`)**.
   - Concurrent DB connections required across the entire `2,000 req/s` platform = `2,000 × 0.003 s` = **6 active connections** out of 120 (**5% pool utilization**!).
   - Single hot-row lock hold time (inside PG lock queue, *after* the query already arrived) = `~0.8 ms` → single-row pessimistic throughput reaches **`~1,250 reservations/s`**, clearing an `800 req/s` spike on 1 single SKU with `< 15 ms` lock wait!
3. **Single-Statement Atomic Pushdown (`UPDATE skus SET qty = qty - 1 WHERE id = $1 AND qty > 0`)**:
   - Eliminates the app↔DB intermediate round-trip entirely (`W_row_lock ≈ 0.18 ms` C-executor tuple lock + group-committed WAL flush).
   - Single-row throughput reaches **`~4,500–5,500 reservations/s`** on one NVMe PostgreSQL Primary (`3 active connections` total at 2,000 RPS!).
4. **Optimistic Retry Amplification Formula**:
   - If `k` concurrent requests read the *same* version inside one `3 ms` overlap window: on the mega-drop SKU (`800 req/s × 0.003 s = 2.4` concurrent contenders per window; during micro-bursts, `k = 20`), optimistic CAS fails `19 of 20` requests (`95%` conflict rate). With 5 max retries + 20 ms jitter, **> 40% of valid buyers receive false failure errors while inventory is still in stock**, and DB query volume inflates **6×**. Rule of thumb: switch from OCC to pessimistic/atomic pushdown whenever same-key overlap probability exceeds **`10–15%`**.

## Failure Modes: What Happens When You Skip This

1. **AB-BA Cross-Row Deadlock From Unsorted Multi-Item Locking**:
   - **Trigger**: Cart A checks out items `[SKU_100, SKU_200]` and locks `SKU_100` then `SKU_200`. Simultaneously, Cart B checks out `[SKU_200, SKU_100]` in the user's cart insertion order and locks `SKU_200` then tries to lock `SKU_100`.
   - **Exact Cascade**: Cart A holds `SKU_100` waiting on `SKU_200`; Cart B holds `SKU_200` waiting on `SKU_100`. Neither can ever proceed! Every implicated connection freezes for the full `deadlock_timeout` (`1,000 ms` in PostgreSQL) before the deadlock detector wakes up, aborts one transaction (`SQLSTATE 40P01`), and under high multi-item cart volume ties up dozens of pool connections in 1-second stalls.
   - **Architectural Fix**: **Sort all lock targets deterministically in ascending lexicographical/ID order** before touching the database (`ORDER BY sku_id ASC` inside a single `SELECT ... WHERE sku_id = ANY($sorted_ids) ORDER BY sku_id FOR NO KEY UPDATE`). When every transaction acquires locks in strict global `A → B → C` order, cyclic wait graphs are mathematically impossible!
2. **Blind Optimistic Auto-Retry Overwriting Human Edits ("Fake OCC")**:
   - **Trigger**: An engineer adds a `version` column to a `documents` table, catches `OptimisticLockError` inside an API wrapper, automatically re-fetches the latest row (`version = 8`), applies the caller's full stale request payload (`req.body`) onto `version = 8`, and retries `UPDATE ... WHERE version = 8`!
   - **Exact Cascade**: Auto-retrying a **full-replacement payload** with the newly fetched version number completely defeats the entire purpose of optimistic locking—it turns OCC straight back into blind Last-Write-Wins, silently erasing the intervening user's edits!
   - **Architectural Fix**: Only auto-retry **commutative delta operations** (such as `recalculate_totals(fresh_state)` where business rules re-evaluate cleanly from fresh state). For human-authored fields, propagate `409 Conflict` all the way to the client UI so the user resolves the field diff intentionally.
3. **Write Skew Under `REPEATABLE READ` ("The Last On-Call Doctor Bug")**:
   - **Trigger**: Hospital policy states *"At least 1 doctor must remain on call per shift."* Alice and Bob are both currently `on_call = true` for Friday night. Both click "Request Time Off" simultaneously inside PostgreSQL `REPEATABLE READ` transactions: each runs `SELECT COUNT(*) FROM shifts WHERE shift_id = 99 AND on_call = true` (both see `count = 2 >= 2`!) and each updates **their own distinct row** (`UPDATE shifts SET on_call = false WHERE doctor_id = $me`).
   - **Exact Cascade**: Because Alice modified Row A and Bob modified Row B—**two completely different rows**—PostgreSQL's `REPEATABLE READ` snapshot conflict detector sees **zero overlapping row writes**! Both transactions commit cleanly, leaving **`0` doctors on call** and violating the safety invariant (**Write Skew**)!
   - **Architectural Fix**: Either materialize and lock a shared **parent aggregate resource** (`SELECT ... FROM shift_schedules WHERE shift_id = 99 FOR NO KEY UPDATE` before checking count—turning a disjoint multi-row invariant into a single-row lock!), or run at `ISOLATION LEVEL SERIALIZABLE` with `40001` retry handling.
4. **Lock Convoy Explosion Without `lock_timeout` During Schema Migrations**:
   - **Trigger**: A background worker holds an uncommitted transaction (or slow query) reading `accounts` for 45 seconds. An automated migration runs `ALTER TABLE accounts ADD COLUMN ...`, requesting an `AccessExclusiveLock` without setting `lock_timeout`.
   - **Exact Cascade**: `ALTER TABLE` queues behind the 45-second reader—and because `AccessExclusiveLock` conflicts with **everything**, PostgreSQL queues **every new `SELECT` and `UPDATE`** on `accounts` *behind* the waiting `ALTER TABLE`! Within 2 seconds, all 5,000 QPS freeze in a lock convoy and take down the entire platform.
   - **Architectural Fix**: Never run DDL or pessimistic `FOR UPDATE` queries without `SET LOCAL lock_timeout = '1500ms'`! If a lock cannot be acquired in 1.5 seconds, fail fast and retry with backoff rather than blocking the entire lock queue.

## 💡 Tips & Tricks

- **Queue Pattern (`FOR UPDATE SKIP LOCKED`)**: When multiple worker pods pull pending tasks from a PostgreSQL table, **never** use plain `FOR UPDATE` (which serializes 50 workers behind 1 locked row!) or naive optimistic claims (which cause 49 failed CAS retries per batch). `SELECT id FROM jobs WHERE status = 'pending' ORDER BY run_at LIMIT 50 FOR UPDATE SKIP LOCKED` lets 50 workers concurrently grab 50 disjoint batches at **zero lock wait and zero conflict retries**!
- **PostgreSQL Lock Granularity**: Always prefer `FOR NO KEY UPDATE` over `FOR UPDATE` whenever your update does **not** modify Primary Key or `UNIQUE` foreign-key target columns! Plain `FOR UPDATE` assumes you might change the primary key, blocking concurrent `INSERT`s into child tables (`order_items`) that reference that parent row (`users` or `orders`) via a foreign key!
- **Safety**: Pair every retried pessimistic or optimistic mutation with a client-generated **`Idempotency-Key`** persisted inside the same database transaction (`UNIQUE (tenant_id, idempotency_key)`). Otherwise, a network timeout *after* `COMMIT` causes NGINX or the mobile client to retry and deduct the user's balance **twice**!
- **Latency**: Push simple arithmetic checks (`balance >= $debit`, `stock >= $qty`, `used_seats < max_seats`) straight into a single `UPDATE ... WHERE ... RETURNING` SQL statement instead of `SELECT` → app `if` check → `UPDATE`. Eliminating the inter-query network hop cuts lock hold duration by **4–5×**.
- **Zombie Transaction Protection**: Always set PostgreSQL `idle_in_transaction_session_timeout = '5s'` globally! If a crashed or poorly coded pod opens `BEGIN`, acquires a pessimistic `FOR NO KEY UPDATE` lock, and hangs waiting on an unhandled promise without calling `COMMIT`/`ROLLBACK`, PostgreSQL automatically terminates that zombie session after 5 seconds instead of letting 1 stuck lock block traffic for hours.
- **Operations**: Log and metric-tag every `SQLSTATE 40P01` (deadlock), `55P03` (`lock_not_available` timeout), and `40001` (serialization failure) by endpoint name—even 1 deadlock per minute in staging signals an unsorted multi-row lock order bug that will explode nonlinearly at 10× peak load.

## ⚠️ Edge Cases & Gotchas

- **Locking Zero Rows When the Record Doesn't Exist Yet ("Phantom Upsert Race")**: Running `SELECT * FROM wallets WHERE user_id = 42 FOR UPDATE` when User `42` has **no wallet row yet** returns 0 rows—and in `READ COMMITTED` / `REPEATABLE READ`, **locks nothing**! Two concurrent pods both get 0 rows and both run `INSERT`, crashing one pod with `23505 unique_violation` (or worse, inserting duplicates if a unique index was omitted!). Use atomic `INSERT ... ON CONFLICT (user_id) DO UPDATE` or lock the existing parent `users` row first.
- **Timestamp Columns Are Terrible Optimistic Lock Versions**: Using `WHERE updated_at = $old_ts` instead of an integer `version = version + 1` fails whenever two automated requests modify the same row within the same millisecond (or second on `DATETIME(0)` columns!), silently failing to detect the concurrent mutation! Always use a monotonic `BIGINT` `version`.
- **MySQL InnoDB Gap Locks Deadlocking Non-Overlapping `INSERT`s**: Under MySQL InnoDB's default `REPEATABLE READ`, running `SELECT ... FOR UPDATE` on a secondary index range or non-existent key acquires **Gap Locks / Next-Key Locks** on the *empty index interval* between existing keys! Two transactions locking the same empty gap can both succeed on the gap lock and then **deadlock each other** when both try to `INSERT` completely different IDs into that gap!
- **Unfenced Redis Distributed Locks Cannot Guarantee Storage Correctness**: If Worker A acquires a Redis lock (`TTL = 10s`), freezes in a 12-second stop-the-world JVM GC pause or network stall, Redis expires the lock and grants it to Worker B (`T = 11s`), and Worker A resumes at `T = 12s` and writes to an unversioned database or S3 object—**Worker A corrupts Worker B's state**! Storage mutations **must** still validate an optimistic version or monotonic fencing token at the storage layer itself.
- **ORM Dirty-Checking Hidden Trap**: Many ORMs generate `UPDATE users SET col1 = ?, col2 = ?, ..., version = 8 WHERE id = 1 AND version = 7` including *all 30 columns* loaded in memory—even when the code only intended to update `last_login_ip`, triggering unnecessary optimistic conflicts against profile edits! Scope high-frequency background status/counter fields into separate tables or narrow column updates.

## 🧠 Spot the Architecture Flaw

A ticket marketplace runs **60 Node.js API pods** behind NGINX connected via PgBouncer (`default_pool_size = 100`, `pool_mode = transaction`) to a single Primary PostgreSQL database (`max_connections = 150`).

When a fan submits `POST /checkout` to buy **2 adjacent concert seats** (`req.body.seat_ids`, e.g., `["seat_105", "seat_104"]`), the handler runs:
1. `BEGIN`
2. Loops over `req.body.seat_ids` in the order sent by the client: for each seat, executes `SELECT status, price FROM seats WHERE id = $id FOR UPDATE` and verifies `status == 'AVAILABLE'`.
3. Calls an external **fraud-scoring + payment gateway HTTPS endpoint** (`avg = 600 ms`, `p99 = 3,500 ms`) while inside the open transaction so it can cleanly `ROLLBACK` if payment is declined!
4. Updates `seats SET status = 'SOLD'` and executes `COMMIT`.

At 7:00 PM, a stadium tour goes on sale at **800 checkout requests/s**. Within **4 seconds**, the entire platform—including completely unrelated concerts and user login pages—collapses with `504 Gateway Timeout` and PostgreSQL logs floods of `40P01 deadlock detected`.

Identify **three separate architectural bugs** in those 4 steps, prove the collapse with connection math, and design the exact production fix.

<details>
<summary>Check your reasoning</summary>

1. **Bug 1 — Pool Starvation via Little's Law (`480 connections needed > 100 available`)**:
   - Calling a `600 ms` (`3,500 ms` p99) external HTTPS payment gateway **inside `BEGIN ... COMMIT`** holds both the row locks *and* the PgBouncer server connection open for `~0.61 s` per request!
   - By Little's Law: `800 req/s × 0.61 s` = **488 concurrent PostgreSQL connections** required just at average latency (and > 1,500 when payment latency hits p99!). All `100` PgBouncer connections saturate in **`100 / 800 = 125 milliseconds`**, starving user logins and every other concert sharing that database!
2. **Bug 2 — Guaranteed AB-BA Deadlocks From Unsorted Loop Locking**:
   - Fan 1 selects seats left-to-right `["seat_104", "seat_105"]` while Fan 2 selects right-to-left `["seat_105", "seat_104"]` in the stadium SVG map. Looping in client-supplied array order locks `104 → 105` vs `105 → 104`, triggering immediate **cyclic `40P01` deadlocks** that hold PgBouncer connections frozen for `deadlock_timeout = 1,000 ms` each!
3. **Bug 3 — Unsafe `ROLLBACK`-After-Payment Money Loss Trap**:
   - Worse yet, if the external payment gateway **charges the customer's card at `T = 580 ms`** and the pod crashes, drops its DB socket, or hits a timeout *before* Step 4 `COMMIT` finishes, PostgreSQL rolls back the seat to `'AVAILABLE'` (selling it to someone else!) while the first fan's credit card **stays charged**!
4. **The Principal Fix (Sorted 3-ms Hold Reservation + Idempotent Out-of-Tx Payment)**:
   - **Step A (Hold Transaction, `< 3 ms`)**: Deduplicate and **sort `seat_ids` ascending**, set `SET LOCAL lock_timeout = '1s'`, and acquire locks in one single sorted SQL call: `SELECT id FROM seats WHERE id = ANY($sorted_ids) AND (status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at < NOW())) ORDER BY id ASC FOR NO KEY UPDATE`. Verify `returned_count == requested_count`, update `status = 'HELD', hold_expires_at = NOW() + INTERVAL '7 minutes', hold_id = $uuid`, insert a `checkout_intents` row (`idempotency_key`), and **`COMMIT` immediately**! Pool usage at 800 RPS drops from `488` connections to **`800 × 0.003 s = 2.4 connections`** (`2.4%` of pool) with **zero deadlocks**!
   - **Step B (Payment Outside DB)**: Call the payment gateway with `Idempotency-Key: $hold_id`.
   - **Step C (Finalize Transaction, `< 2 ms`)**: Both synchronous completion and the gateway's signed webhook execute an idempotent `UPDATE seats SET status = 'SOLD' WHERE hold_id = $hold_id`—guaranteeing a charged card always owns its held seats even if the original API pod crashed mid-flight!

</details>
