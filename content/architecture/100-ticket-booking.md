---
title: "Ticket booking"
description: "Keep seat holds correct at the payment deadline."
section: "Design challenges"
tags: ["design challenges", "seat selection", "expiring hold", "payment result", "ticket"]
---

# Ticket booking

Imagine a stadium concert tour announcing 30,000 seats going on sale at exactly 10:00:00 AM. At 09:59:58 AM, 450,000 fans and automated scalper bots are hovering over the "Buy" button, refreshing the seating map 5 times per second. At 10:00:00.000, 200,000 concurrent purchase requests slam into your servers, with 18,000 buyers all clicking Section A, Row 1, Seat 14 within the same 50-millisecond window.

In a naive system, three things go catastrophically wrong: first, 200,000 concurrent database transactions lock the `seats` table and blow up PostgreSQL connection pools in under two seconds. Second, developers put a 7-minute seat hold in Redis with a TTL (`SETEX hold:seat14 420 userA`), user A starts paying at minute 6:58, the Stripe webhook arrives 4 seconds late at minute 7:02 *after* Redis expired the key and let user B grab Seat 14 — and now **two paying fans show up on concert night holding valid QR tickets for the exact same physical chair**. A Principal Architect solves high-contention ticket booking with **edge virtual waiting rooms**, **single-authority versioned (fencing-token) seat state**, **inline server-time expiry evaluation**, and **hard relational uniqueness invariants**.

### Design Challenge Brief

Design a high-demand event ticket booking system for a 30,000-seat stadium drop experiencing 200,000 simultaneous purchase attempts at opening bell:
- **Zero Double-Booking Invariant**: Under no combination of concurrent clicks, GC pauses, clock skew, network retries, or late payment webhooks may two valid tickets ever be issued for the same `(event_id, seat_id)`.
- **Hold & Checkout Lifecycle**: Buyers who claim seats get an authoritative **7-minute (420-second) expiring hold** to complete payment. Abandoned or expired holds must become bookable again immediately at second 421 without waiting on lagging cron jobs.
- **Fairness & Survivability**: Seating-map reads (500,000+ RPS) must never starve seat-hold writes, and hot seats must not deadlock multi-seat adjacent selections.

Sketch the admission and reservation flow, identify the single authoritative owner of seat state, decide which external dependency must never sit inside a database transaction lock, and calculate exact admission rate, connection pool sizing, and memory footprint.

### Quick Thought Experiment

Is a background cleanup cron worker required to make expired 7-minute seat holds safe for the next buyer to claim at second 421?

<details>
<summary>Check your reasoning</summary>

No — relying on a background cleanup loop for correctness creates ghost sellouts whenever the worker lags or crashes! Expiry correctness must live **inline inside the atomic reservation transaction itself**: a seat is claimable whenever `status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at <= NOW())`, atomically bumping `hold_generation = hold_generation + 1`. Background workers are purely optional housekeeping used to refresh advisory UI caches and cancel abandoned Stripe PaymentIntents.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Read current availability without promising the seat.|Claim the seat conditionally with a unique hold generation.|Handle delayed confirmations against the recorded generation.|Issue one ticket per event and seat under a unique constraint." actions="Hold,Pay,Issue,Expire" fork="2" branch="Hold expired" reason="Allow a new buyer" steps="Seat selection/Expiring hold/Payment result/Ticket"}
::

::scale-bars{title="Load shed from edge to origin" bars="Purchase attempts at open,100,200000 buyers at 10:00|Admitted to checkout zone,1,2500 per second|Concurrent shoppers on seat map,13,25000 active cap|Origin Redis map reads,0,500000 RPS collapses to 1"}
::

Absorb the 200,000-user spike at the CDN/Edge with a cryptographically signed **Virtual Waiting Room** that admits buyers into the checkout zone at a controlled, sustainable throughput (e.g., 2,500 buyers/s). Make **Primary PostgreSQL** (fronted by PgBouncer) the single source of truth for seat transitions using a monotonically increasing **`hold_generation` fencing token** and inline `hold_expires_at < NOW()` conditional updates — never relying on Redis TTLs or background cleanup daemons for correctness. Never call Stripe inside an open DB transaction; verify `(hold_owner_id, hold_generation)` upon payment callback and issue a rapid automatic refund if a late webhook loses the race after expiry.

### Concrete Request & Confirmation Wiring Summary

- **Browsing & Queue Path**: `Fan Browser` → `Cloudflare Edge Waiting Room (Durable Object Token Admission: 2,500/s)` → `CDN 1s Micro-Cache` → `Redis Cluster Seat-Map Bitmap (30 KB/event)`.
- **Atomic Seat Hold Path (`~1.5 ms`)**: `Admitted Client` → `Stateless Booking API (Lexicographical seat_id Sort + Idempotency Key)` → `PgBouncer (Transaction Mode)` → `Primary PostgreSQL + Sync AZ Standby (Conditional Claim + hold_generation++)`.
- **Payment & Fenced Issue Path**: `Booking API` → `Stripe PaymentIntent (Tagged with hold_generation, Outside DB Lock)` → `Stripe Webhook / Callback` → `Confirmation Worker` → `Primary PostgreSQL (Match owner + hold_generation → INSERT issued_tickets UNIQUE(event_id, seat_id), ELSE Outbox Automatic Refund)`.

</details>

## Production Topology & Component Wiring

A battle-tested ticketing architecture isolates browsing spikes from transactional seat locking across six cleanly wired layers:

1. **Edge Virtual Waiting Room & Bot Defense (Cloudflare Workers + Durable Objects)**: Before any traffic reaches origin infrastructure, fans entering the sale room receive a signed queue position token (`HMAC-SHA256` with `event_id`, `queue_seq`, `admitted_at`, `expires_at`). A per-event **Durable Object** drains the queue at a tuned admission rate (e.g., `2,500 newly admitted sessions/second`, capping active concurrent shoppers on the seat map at `25,000`). Requests to `/api/holds` without a valid, unexpired edge admission cookie are rejected at Cloudflare with zero origin CPU cost.
2. **Read-Only Seat Map Cache (CDN + Redis Cluster Bitmaps/Hashes)**: The visual 30,000-seat stadium SVG availability map is served from **Redis Cluster** (`HGETALL seatmap:{event_id}`, ~60 KB compressed binary bitfield: `0=AVAILABLE, 1=HELD, 2=SOLD`) cached at the CDN edge with a `1-second` micro-TTL (`s-maxage=1, stale-while-revalidate=2`) plus WebSocket/SSE delta pushes. Even 500,000 fans watching the map generate **1 origin Redis read per second**, keeping map reads 100% decoupled from Postgres. Map availability is explicitly treated as an **advisory hint**, never a reservation promise.
3. **Stateless Booking Service & Deterministic Lock Ordering**: When an admitted fan selects up to 4 seats (e.g., Seats `A-15, A-12, A-14, A-13`), the Booking Service first validates an `Idempotency-Key` header, **sorts the requested `seat_id` array in strictly ascending order (`A-12, A-13, A-14, A-15`)** to make AB/BA database deadlocks mathematically impossible, and forwards a short single-round-trip transaction through **PgBouncer** (`pool_mode=transaction`).
4. **Authoritative Seat State & Fencing Token Engine (Primary PostgreSQL)**: PostgreSQL owns the `event_seats` table (`event_id`, `seat_id`, `status`, `hold_owner_id`, `hold_generation BIGINT`, `hold_expires_at TIMESTAMPTZ`). Claiming seats executes a single atomic conditional update evaluated against Postgres's monotonic transaction clock (`NOW()`):
   - A seat is claimable **if and only if** `status = 'AVAILABLE'` **OR** (`status = 'HELD'` AND `hold_expires_at <= NOW()`).
   - When claimed, Postgres atomically increments `hold_generation = hold_generation + 1`, sets `status = 'HELD'`, `hold_owner_id = $buyer`, and `hold_expires_at = NOW() + INTERVAL '420 seconds'`, returning the exact `hold_generation` fencing token. If fewer than all requested seats update (because another fan beat them by 1 millisecond), the transaction rolls back immediately in `< 2 ms`.
5. **Decoupled Payment Execution (Stripe PaymentIntent Outside DB Locks)**: **Removing the third-party payment gateway from the database transaction path** is non-negotiable. Once the 2 ms hold transaction commits, the Booking Service creates a **Stripe PaymentIntent** tagged with metadata `(event_id, seat_ids, buyer_id, hold_generation)` and an idempotency key `pay:{event_id}:{seat_tuple}:{hold_generation}`. No Postgres connection is held while the human types their credit card or waits on 3-D Secure bank SMS!
6. **Fenced Confirmation, Unique Ticket Ledger & Late-Webhook Compensating Refund**: When Stripe delivers `payment_intent.succeeded` (or the client returns synchronously), the Confirmation Worker starts a Postgres transaction:
   - It attempts to transition `event_seats` to `status = 'SOLD'` **only where** `status = 'HELD' AND hold_owner_id = $buyer AND hold_generation = $fencing_token` (note: if the hold technically passed 420s by 2 seconds *and nobody else claimed the seat yet*, you can safely honor the payment because `hold_generation` still matches!).
   - Inside the same transaction, it inserts into `issued_tickets` protected by a hard **`UNIQUE (event_id, seat_id)`** database constraint and writes an `outbox_events` record.
   - If `hold_generation` no longer matches (because the hold expired *and* a new buyer incremented `hold_generation` from `4` to `5`), the update affects `0 rows` — the worker immediately writes a `refund_required` outbox job that calls Stripe Refund API automatically and notifies User A cleanly.

### Seat State Machine & Fencing Token Transitions

| Transition | Required Precondition (`WHERE` Predicate) | Atomic State Mutation | Correctness Guarantee |
| :--- | :--- | :--- | :--- |
| **1. Initial Claim** | `status = 'AVAILABLE'` | `status='HELD'`, `owner=$A`, `hold_gen = hold_gen + 1`, `expires = NOW() + 420s` | Single winner via row lock; returns fencing token `gen = 1` |
| **2. Expired Re-Claim** | `status = 'HELD' AND hold_expires_at <= NOW()` | `status='HELD'`, `owner=$B`, `hold_gen = hold_gen + 1`, `expires = NOW() + 420s` | Instant takeover at `420.001s` without cron; fencing token advances to `gen = 2` |
| **3. On-Time (or Uncontested Late) Payment** | `status = 'HELD' AND owner = $A AND hold_gen = 1` | `status='SOLD'` + `INSERT INTO issued_tickets UNIQUE(event_id, seat_id)` | Succeeds even if webhook arrived at `422s` *provided* nobody bumped `hold_gen` to `2`! |
| **4. Superseded Late Webhook** | `owner = $A AND hold_gen = 1` (fails because `hold_gen` is now `2`) | `0 rows updated` → `INSERT INTO outbox_refunds (payment_intent_id)` | Prevents double-booking User B's chair; triggers automatic compensating Stripe refund to User A |
| **5. Explicit User Cancel** | `status = 'HELD' AND owner = $A AND hold_gen = 1` | `status='AVAILABLE'`, `owner=NULL`, `hold_gen = hold_gen + 1` | Releases chair immediately to crowd and invalidates any in-flight payment token for `gen = 1` |

## Technology Choices & Critical Parameters

| Layer | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Edge Admission Gate** | Cloudflare Waiting Room / Envoy | Admission rate `2,500 users/s`, active checkout cap `25,000`, HMAC token TTL `10m`, per-IP/device rate limit `5 hold attempts/min` | Allowing all 200,000 users + bots directly to `/api/holds` creates 99% failed lock contention and starves buyers already midway through payment. |
| **Connection Multiplexer** | PgBouncer (Transaction Mode) | `pool_mode=transaction`, `default_pool_size=120`, `max_client_conn=10000`, `reserve_pool_size=20`, `query_wait_timeout=3s` | Connecting 80 Booking pods × 30 connections (`2,400` conns) directly to Postgres `max_connections=300` causes instant connection rejections and kernel context-switch collapse. |
| **Authoritative Store** | PostgreSQL 16 (NVMe Primary + Sync Standby) | `synchronous_commit=on` (to local AZ standby), `lock_timeout=500ms`, `statement_timeout=2000ms`, `fillfactor=70` on `event_seats` for HOT updates | Leaving `fillfactor=100` on heavily updated `event_seats` rows disables Heap-Only Tuple (HOT) updates, causing massive index bloat and IOPS degradation mid-sale. |
| **Seat Map Read Cache** | Redis Cluster 7 + CDN | Compact 2-bit/seat bitmap or flat byte array (`30,000 seats = 30 KB`), `s-maxage=1s`, pub/sub invalidation via Postgres outbox tailer (<150 ms lag) | Querying `SELECT seat_id, status FROM event_seats` in Postgres for every fan refreshing the stadium map generates 15 billion row reads/minute and melts CPU. |
| **Payment Orchestration** | Stripe API + Transactional Outbox | PaymentIntent expiry / cancel job at `450s`, webhook signature verification, idempotency key `event:seats:hold_gen`, never call inside `BEGIN...COMMIT` | Calling Stripe HTTP (`300ms–4000ms` latency) inside an open Postgres `SELECT FOR UPDATE` transaction holds 120 PgBouncer slots idle and caps total throughput at ~60 RPS! |

## Capacity & Sizing Math

Let us verify the exact physics of a **30,000-seat stadium drop** hit by **200,000 concurrent buyers**:

| Dimension | Formula / Workload Math | Calculated Requirement | Production Sizing & Safety Margin |
| :--- | :--- | :--- | :--- |
| **Waiting Room Drain** | `200,000 buyers / 2,500 admissions/s` | `80 seconds` to admit full initial queue | Cap active room concurrency at `25,000` shoppers via Cloudflare Durable Object |
| **Seat Map Read Shield** | `500,000 map views/s` × `8 KB` gzipped bitmap (`s-maxage=1s`) | `4 GB/s` CDN edge egress; **`1 read/s/event`** at Redis | **2 × 4 GB Redis nodes** (`2,000 concurrent events × 30 KB ≈ 60 MB` RAM!) |
| **Hot Table RAM Pinning** | `30,000 rows × 180 B` × `1.43` (`fillfactor=70`) + B-Tree index | **`~11.5 MB` total** for entire stadium event | Fits 100% inside Postgres `shared_buffers` (`16 GB`) with **zero disk read IOPS** |
| **Active DB Concurrency** | `4,000 hold tx/s × 0.0015 s` (`1.5 ms` sync WAL commit) | **`6.0` active connections** (Little's Law) | **PgBouncer `default_pool_size = 80`** on `16-vCPU` Primary Postgres (`>10×` headroom) |
| **Bad Design Contrast** | `4,000 tx/s × 1.5 s` (if Stripe called *inside* DB lock!) | **`6,000` blocked DB connections** | Instant collapse — proving why payment HTTP calls must stay outside DB transactions |

### Step-by-Step Sizing Walkthrough

- **Edge Queue & Sellout Timeline**:
  - 200,000 waiting fans admitted at **2,500 fans/s** drains the initial opening rush into the room over **80 seconds**.
  - Average group buys 2.4 seats → 30,000 seats require **12,500 successful checkouts**. With a 35% hold abandonment/payment-decline rate, roughly **19,250 seat-hold transactions** succeed before full sellout (plus ~60,000 contended retries where two admitted users click the same front-row seat).
- **PostgreSQL Transaction & PgBouncer Math**:
  - Peak hold write rate inside the gated room: ~**4,000 hold/confirm transactions/s**.
  - Each sorted conditional `UPDATE event_seats ... WHERE seat_id = ANY($sorted_ids)` touches 1–4 indexed in-memory rows (`30,000 rows × 180 bytes = 5.4 MB` — the **entire `event_seats` table and its B-Tree index (~9 MB total) sit 100% pinned in Postgres RAM `shared_buffers`** with zero disk reads!).
  - Execution time per hold transaction (including synchronous WAL flush across AZ fiber `<0.8 ms`): **~1.5 ms**.
  - By Little's Law (`Concurrency = Throughput × Latency`): `4,000 tx/s × 0.0015 s = 6 concurrent active database transactions`!
  - Provisioning a **16-vCPU, 64 GB RAM Primary PostgreSQL** node with **PgBouncer `default_pool_size=80`** gives **>10× capacity headroom** (capable of >40,000 short transactions/s), whereas calling a 1.5-second Stripe API *inside* the transaction would have required `4,000 × 1.5 = 6,000` locked connections and crashed instantly.
- **Seat Map Bandwidth & Redis RAM**:
  - Representing 30,000 seats as 1 byte per seat (`status` + `price_tier` packed byte) = **30 KB** per event (`~8 KB` gzipped).
  - Even if your platform runs **2,000 concurrent stadium events simultaneously**, Redis seat-map state is `2,000 × (30 KB + 100 B overhead) ≈ 60 MB` — fitting effortlessly on a pair of **4 GB Redis nodes** while CDN 1-second micro-caching absorbs 500,000 map requests/s (~4 GB/s edge egress) with only **2,000 Redis reads/s** at origin.

## Failure Modes: What Happens When You Skip This

1. **The ABA Expired-Hold Double-Ticket Race (Missing Fencing Token)**:
   - *Trigger*: User A holds Seat 14 until `10:07:00` (without a `hold_generation` counter). User A submits payment at `10:06:57`; Stripe charges the card, but a brief webhook network blip delays delivery until `10:07:04`. Meanwhile, at `10:07:02`, User B claims the expired Seat 14 (`status = 'HELD'`).
   - *Exact Cascade*: At `10:07:04`, User A's webhook arrives and executes `UPDATE event_seats SET status='SOLD', owner='UserA' WHERE seat_id='14' AND status='HELD'` — unknowingly clobbering **User B's active hold**! Moments later, if User B's confirmation didn't re-verify ownership or unique constraints, both receive confirmation emails.
   - *Architectural Fix*: Increment `hold_generation` on every hold acquisition (`gen=1` for User A, `gen=2` for User B), embed `hold_generation=1` in User A's payment metadata, require `WHERE seat_id='14' AND hold_owner_id='UserA' AND hold_generation=1` on confirmation, and enforce a final database `UNIQUE (event_id, seat_id)` constraint on `issued_tickets`.
2. **Multi-Seat Adjacent Selection Deadlock**:
   - *Trigger*: Buyer 1 requests `[Seat A-10, Seat A-11]` while Buyer 2 concurrently requests `[Seat A-11, Seat A-10]` (picked right-to-left on the UI map), and the app loops row-by-row locking seats in UI click order.
   - *Exact Cascade*: Transaction 1 locks `A-10` and waits on `A-11`; Transaction 2 locks `A-11` and waits on `A-10`. Postgres's `deadlock_timeout` (`1s` default) stalls bothPgBouncer threads for a full second before aborting one; across thousands of overlapping adjacent clicks, all 80 PgBouncer connections stall in circular lock waits.
   - *Architectural Fix*: Canonicalize and **sort all `seat_id` arrays lexicographically** before executing a single set-based `SELECT ... FROM event_seats WHERE event_id = $1 AND seat_id = ANY($2) ORDER BY seat_id FOR UPDATE NOWAIT` (or `lock_timeout = 100ms` fast-fail).
3. **Cron-Based Expiry Lag & Ghost Sellouts**:
   - *Trigger*: Seat availability only flips back from `HELD` to `AVAILABLE` when a background Python worker runs `UPDATE event_seats SET status='AVAILABLE' WHERE hold_expires_at < NOW()` every 60 seconds.
   - *Exact Cascade*: During peak load, the cleanup worker crashes or lags by 4 minutes. Even though 8,000 holds expired at `10:07:00`, every new buyer at `10:07:05` sees `0 seats available — SOLD OUT`, fans abandon the site in anger, and 8,000 seats go unsold when the worker finally recovers.
   - *Architectural Fix*: Treat expiry as a **pure function of current server time inside the claim query itself** (`WHERE status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at <= NOW())`). Background workers exist solely to refresh the advisory Redis seat-map bitmap and cancel abandoned Stripe PaymentIntents, never for reservation correctness.
4. **Redis-Primary Split-Brain Over-Allocation**:
   - *Trigger*: Engineers use asynchronous Redis primary-replica replication (`SET NX EX 420`) as the sole lock authority for seat holds instead of PostgreSQL.
   - *Exact Cascade*: User A holds Seat 14 on the Redis Primary and starts paying. Fifty milliseconds later — before the async replication stream reaches the Redis Replica — the Redis Primary suffers a network partition and Redis Sentinel promotes the Replica. Seat 14 is empty on the new Primary; User B also holds and buys Seat 14.
   - *Architectural Fix*: Keep **one strongly consistent relational/consensus authority** (PostgreSQL with synchronous standby `synchronous_commit = on`, or CockroachDB/Spanner) as the owner of seat reservation state; use Redis strictly for high-RPS read caching and rate limiting.

## 💡 Tips & Tricks

- **Performance**: Set `fillfactor = 70` on the `event_seats` table in PostgreSQL! Because all 30,000 seat rows are pre-inserted before the sale and only `UPDATE`d 3–5 times during the drop, leaving 30% free space on each 8 KB heap page lets Postgres perform **HOT (Heap-Only Tuple) updates** on the same page without modifying B-Tree indexes on every hold change.
- **Latency**: Use `FOR UPDATE SKIP LOCKED` when fulfilling **"Best Available / Any 2 Adjacent Seats in Section B"** requests (as opposed to exact user-picked chairs); instead of 500 buyers colliding on the exact same top row and retrying, 500 concurrent queries instantly grab 500 distinct non-overlapping pairs in `< 2 ms` on the first pass!
- **Operations**: Pre-populate every `(event_id, seat_id)` row in `event_seats` hours before tickets go on sale and run `VACUUM ANALYZE` + buffer pre-warming (`pg_prewarm`) 10 minutes before 10:00 AM so zero page allocations or cold disk reads happen at opening bell.
- **UX & Fairness**: Add a **30-second payment-in-flight grace extension** when the user clicks "Submit Payment" (`UPDATE event_seats SET hold_expires_at = GREATEST(hold_expires_at, NOW() + INTERVAL '30 seconds') WHERE hold_owner_id = $1 AND hold_generation = $2 AND hold_expires_at > NOW()`), drastically cutting late-3DS-authentication race refunds.
- **Deadlock Prevention**: Enforce canonical ascending `seat_id` sort order in a single shared repository function and set `lock_timeout = '100ms'` so no ad-hoc endpoint can ever acquire multi-seat locks in arbitrary UI click order or stall PgBouncer workers.
- **Cost**: Serve the waiting room countdown page and static venue map assets entirely from CDN object storage + edge workers so 90% of peak crowd traffic costs pennies in edge bandwidth rather than autoscaling hundreds of application servers.

### Naive Reservation vs Principal Fenced-Hold Architecture Comparison

| Architectural Dimension | Naive Redis TTL or Long DB Transaction | Principal Waiting Room + Fenced Postgres Hold |
| :--- | :--- | :--- |
| **Opening Spike Protection** | All 200k requests hit API + DB connection pool directly | Cloudflare Durable Object admits `2,500/s`; CDN `1s` micro-caches map |
| **Expiry Mechanism** | Background 60s cron worker (lags under load → ghost sellouts) | Inline `hold_expires_at <= NOW()` predicate evaluated atomically on claim |
| **Late Payment Webhook** | ABA race overwrites new buyer's seat → **2 fans, 1 chair** | `hold_generation` fencing token + `UNIQUE(event_id, seat_id)` + auto-refund |
| **Stripe Call Placement** | Inside `BEGIN...COMMIT` (`470 RPS` cap, orphaned charges) | Strictly outside DB locks (`1.5 ms` DB tx → `>40,000 TPS` headroom) |
| **Multi-Seat Selection** | Row-by-row loop in click order (AB/BA deadlocks) | Lexicographically sorted `ANY($sorted_seats)` single-statement lock |

## ⚠️ Edge Cases & Gotchas

- **Client Clock Skew vs Countdown Timer**: Never let the browser send `expires_at` or rely on local JavaScript `Date.now()` to judge whether a hold is still valid; a user whose laptop clock is 4 minutes slow will think they still have 4 minutes left after the server expired their hold. Return `remaining_ttl_seconds` relative to response receipt (or sync server offset via response `Date` header).
- **Double-Click Duplicate PaymentIntents**: If a nervous buyer clicks "Pay $250" three times during network lag without a deterministic `Idempotency-Key` tied to `(event_id, hold_generation)`, you can create three separate Stripe charges for one hold. Derive the Stripe idempotency key deterministically on the server from `sha256(event_id + sorted_seat_ids + hold_generation)`.
- **Partial Cart Expiry on Multi-Stage Selection**: If a fan adds Seat A-1 at `10:00:10` and Seat A-2 at `10:01:40`, giving them two different expiry timestamps causes half their party's seats to vanish mid-checkout. Bind all seats in a checkout session to a single unified `checkout_hold_id` expiry deadline.
- **3-D Secure Redirect Ghost Timeout**: European/Indian bank 3DS challenges (`SCA`) often take 45–90 seconds while the user waits for an SMS OTP. If your PaymentIntent remains open in Stripe *after* your 420-second seat hold expires, the user can enter the OTP at second 480 and still get charged! Actively call Stripe `paymentIntents.cancel()` via a scheduled outbox job ~15 seconds after `hold_expires_at` if no charge is currently capturing.
- **Scalper Bot Inventory Denial-of-Service (Hold Hoarding)**: Even without paying, a botnet acquiring 25,000 admitted sessions can place 7-minute unpaid holds on all 30,000 seats repeatedly in waves so real humans see "0 Available" for hours without a single ticket selling! Require authenticated accounts with verified phone/passkey reputation + max `1 active hold per user/payment-instrument per event` enforced via a partial unique index `CREATE UNIQUE INDEX ON active_checkout_holds (event_id, buyer_id) WHERE status = 'ACTIVE'`.
- **Webhook Delivery Outage (Missing Reconciliation Poller)**: If Stripe's outbound webhook infrastructure lags by 8 minutes during a global flash sale, relying *exclusively* on push webhooks leaves paid seats expiring! Run a lightweight active poller that queries `Stripe.PaymentIntents.Retrieve` at `T = hold_expires_at - 15s` for any hold still in `PAYMENT_SUBMITTED` state before allowing the seat to expire.

### Operational Runbook: Live Drop Protection & Reconciliation

1. **Detecting Contention or Payment Brownout**: Track *Hold Transaction Latency (`p99 < 10 ms`)*, *PgBouncer `cl_waiting` Queue Depth*, and *Webhook-to-Hold-Expiry Margin*. If Stripe latency spikes above `5 seconds`, dynamically dial the Edge Waiting Room admission rate down from `2,500/s` to `800/s` and extend in-flight payment grace windows from `30s` to `90s`.
2. **Containing Blast Radius**: Because stadium map reads hit CDN + Redis and admission happens at Cloudflare Workers, even a 10× unexpected traffic surge (`2,000,000 fans`) never adds a single extra connection or query to Primary PostgreSQL.
3. **Verifying End-of-Sale Integrity**: Reconcile three invariants continuously: (a) `COUNT(issued_tickets) == COUNT(event_seats WHERE status = 'SOLD') <= 30,000`, (b) zero duplicate `(event_id, seat_id)` rows (enforced by DB constraint), and (c) `captured_stripe_payments - issued_tickets == completed_or_queued_compensating_refunds`.

## 🧠 Spot the Architecture Flaw

A ticketing startup prepares for a **50,000-seat championship match** expecting **300,000 concurrent fans**. Their architecture puts 60 Go API pods directly in front of Primary PostgreSQL (`max_connections = 400`; each Go pod uses `sql.DB.SetMaxOpenConns(20)`). When a user clicks "Checkout & Pay" on selected seats, the Go handler runs:
1. `BEGIN`
2. `SELECT status FROM seats WHERE event_id = $1 AND seat_id IN (...) FOR UPDATE`
3. Verify `status == 'AVAILABLE'`
4. Call `stripe.Charges.Create(...)` synchronously over HTTPS (average latency `850 ms`, p99 `3,200 ms`)
5. `UPDATE seats SET status = 'SOLD', user_id = $2 WHERE ...`
6. `COMMIT`

At `10:00:00 AM`, tickets go live. Within **1.4 seconds**, checkout fails for 99.8% of fans, CPU on Postgres isn't even above 12%, yet some users have their credit cards charged **$400 with zero ticket recorded in the database**. **Show the exact numbers behind why this exploded and why customers got charged for nothing.**

<details>
<summary>Check your reasoning</summary>

1. **Connection Pool Multiplication Overflow**: Sixty Go pods × 20 max connections = **1,200 attempted Postgres connections** against `max_connections = 400`. The first 400 connections succeed; the remaining **800 connections fail immediately** with `FATAL: sorry, too many clients already`.
2. **External Network Call Inside DB Transaction Starvation**: Holding an open Postgres transaction across an `850 ms` synchronous Stripe HTTPS call means each of the 400 Postgres connections can complete at most `1 / 0.85 ≈ 1.17 checkouts/second`. Total cluster checkout throughput collapses to **`400 × 1.17 = 470 requests/s`** (and under `125 req/s` when Stripe p99 hits `3.2s`!) while Postgres CPU sits idle at 12% waiting on Stripe sockets! Worse, row locks (`FOR UPDATE`) block anyone else touching overlapping rows for full seconds.
3. **Orphaned Charge Without Ticket (Dual-Write Crash)**: When Stripe succeeds at step 4 (`850 ms` mark) and charges the customer's card `$400`, if the Go pod's 1-second HTTP context deadline expires, the pod OOMs, or step 6 `COMMIT` fails due to network drop at millisecond 900, Postgres **rolls back the transaction** — leaving `seats.status = 'AVAILABLE'` while Stripe already captured `$400` with no local record!
4. **The Fix**: Add an **Edge Virtual Waiting Room**, place **PgBouncer (`pool_mode=transaction`, pool size `80`)** in front of Postgres, split booking into **two separate 1.5-ms transactions** (Tx 1: atomic conditional `HELD` claim with `hold_generation` + `hold_expires_at = NOW() + 420s`; External step: Stripe PaymentIntent outside any DB lock with deterministic idempotency key; Tx 2: webhook/callback confirmation matching `hold_generation` + `UNIQUE (event_id, seat_id)` ticket insert, or automatic compensating refund on mismatch).

</details>

**Related lesson** · [Distributed transactions and sagas](/architecture/38-distributed-transactions-and-sagas)
