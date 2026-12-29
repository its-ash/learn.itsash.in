---
title: "E-commerce checkout"
description: "Prevent overselling during a product launch."
section: "Design challenges"
tags: ["design challenges", "basket", "stock hold", "payment authorization", "order"]
---

# E-commerce checkout

It is launch minute for a flagship graphics card: **500 physical units remain in warehouse inventory, and 8,000 simultaneous buyers** already have the card sitting in their shopping basket and click **"Pay $999"** inside the same two-second window. To make the challenge realistic, your external Payment Service Provider (PSP) occasionally stalls for 12 seconds under global load and drops the TCP socket (`504 Gateway Timeout`) *even though the issuing bank actually approved and locked $999 on the buyer's credit card*.

Here is why naive checkout pipelines disintegrate under this exact workload:
- If you check `if (stock > 0)` in application memory, call the PSP to charge $999, and decrement `stock = stock - 1` afterward, **4,000+ buyers pass the initial read check and get charged $999 for 500 physical boxes**—triggering $3.5 million in emergency refunds, non-refundable processing fees, chargebacks, and furious customers.
- Conversely, if you permanently decrement `stock` before calling the PSP without a time-bounded lease and automated expiry sweeper, crashed mobile apps, declined cards, and abandoned 3-D Secure OTP screens permanently strand 320 of your 500 GPUs as `"Sold Out"` while only 180 orders actually succeeded.
- And if an impatient buyer or misconfigured reverse proxy retries a timed-out `POST /checkout` using a freshly generated request ID, you double-charge their card **$1,998** or expire their stock hold ten milliseconds before the PSP's delayed success webhook arrives.

### Your Design Challenge

Before opening the reference architecture below, work out your own production design on paper:
1. **Inventory Promise Boundary**: At what exact step do you guarantee a physical unit to a buyer—adding to basket, opening the checkout form, or submitting payment?
2. **Write Ownership & Peak Math**: Sketch the end-to-end request path, name the single authoritative datastore for each state mutation, and calculate connection-pool concurrency and drain speed for **8,000 buyers competing over 500 items**.
3. **Dependency Removal**: Identify at least **one synchronous service dependency you will strip out** of the critical checkout lock path.
4. **Ambiguous Timeout Healing**: Trace how your system detects an ambiguous payment timeout, prevents double-selling that unit while the outcome is unknown, verifies recovery with the PSP, and handles an authorization approval that arrives *after* the hold expired.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Treat the basket as a request rather than a guarantee.|Create a time-limited reservation only for available stock.|Record ambiguous payment outcomes for reconciliation.|Confirm against the same unexpired hold." actions="Reserve,Approve,Confirm,Expire" fork="2" branch="Expired hold" reason="Return inventory" steps="Basket/Stock hold/Payment authorization/Order"}
::

::mask-matrix{title="Checkout failure modes: naive vs hold-first" columns="Naive charge-first, Hold-first reference" rows="Oversell on launch minute,bad;4000+ buyers charged for 500 units,good;5-minute hold committed in < 4 ms|Stock stranded by crashes,bad;320 of 500 units locked as Sold Out,good;expiry sweeper recycles the hold|Duplicated payment retries,bad;$1998 double charge on one card,good;idempotency key returns cached receipt|Ambiguous PSP timeout,bad;12-second stall while bank approved,good;45-second lease then PSP lookup}"
::

### Reference Architecture Decision

- **Never reserve inventory on "Add to Basket"**: Shoppers and bots abandon 75%+ of baskets; locking inventory in baskets allows bots to hoard 100% of launch stock for free. Treat the basket strictly as an unreserved wish list.
- **Keep `available_qty` and expiring `stock_holds` inside one single ACID transactional boundary**: Atomically decrement `available_qty` and insert a 5-minute `stock_hold` + durable `payment_intent` record (carrying a deterministic `idempotency_key`) in `< 4 ms` **before** contacting the payment gateway, then immediately `COMMIT` and release the database connection!
- **Authorize first, confirm against the active hold, then capture**: Call the PSP using `capture_method = manual` (card authorization hold, not immediate settlement). Only if the local `stock_hold` is still `ACTIVE` in Transaction 2 do you transition the hold to `CONVERTED`, create the `order`, and emit a transactional outbox command to capture funds.
- **Reconcile ambiguous timeouts before recycling stock**: Mark timed-out PSP calls as `UNKNOWN_RECONCILING`, hold a brief 45-second reconciliation grace lease while a background worker queries the PSP by `idempotency_key`, and automatically `VOID` any late PSP authorization whose underlying `stock_hold` already transitioned to `EXPIRED`.

**Worked Baseline Estimate** · Even on a single conservatively tuned database row executing 200 serialized reservation decisions/s, evaluating 8,000 attempts finishes inside 40 seconds—and on NVMe PostgreSQL paired with a 250 ms Redis fast-exhausted read shield, the first 500 holds commit in `< 1 second` while the remaining 7,500 buyers fail fast inside 2 seconds with **zero** wasted PSP calls!

</details>

## Production Topology & Component Wiring

### 1. Client Checkout Intent & Edge Proxy
**Path**: Browser / Mobile App → Envoy L7 Reverse Proxy → Stateless Checkout API Pods.

- Entering the checkout review page mints a server-generated `checkout_attempt_id` (UUIDv7) deterministically bound to `(user_id, basket_version_hash)`.
- Clicking **"Pay $999"** sends `POST /v1/checkouts/{attempt_id}/submit` carrying `Idempotency-Key: {attempt_id}`.
- Envoy terminates TLS, enforces per-account velocity limits, and **disables automatic proxy-level POST retries** on upstream timeouts so network stalls never multiply write attempts behind the client's back.

### 2. Idempotency Deduplication & Fast Sold-Out Shield
**Path**: Checkout API Pod → Dedicated `noeviction` Redis Cluster.

- Before touching PostgreSQL, the Checkout worker performs two sub-millisecond Redis checks:
  - Atomic `SET idemp:{attempt_id} IN_PROGRESS NX EX 90` blocks double-clicks or mobile cell-to-Wi-Fi retry switches from spawning duplicate payment threads. Replays of an already-finalized `attempt_id` return the cached JSON receipt immediately.
  - If `sku_exhausted_shield:{sku_id}` is active (cached for **250 ms** whenever PostgreSQL reports `available_qty == 0` and deleted immediately whenever a hold releases), excess callers fail fast in `< 0.5 ms` without touching PgBouncer—while **PostgreSQL remains 100% authoritative** for every single unit allocated.

### 3. Transaction 1 — Atomic Stock Hold & Payment Intent Journal
**Path**: Checkout API Pod → PgBouncer (`pool_mode = transaction`) → PostgreSQL Primary (`READ COMMITTED`).

- Inside a `< 4 ms` database transaction containing **zero external network calls**:
  1. Execute an atomic conditional update on `inventory_skus`: decrement `available_qty = available_qty - 1` and increment `held_qty = held_qty + 1` **strictly `WHERE sku_id = $1 AND available_qty >= 1`** (sorting `sku_id` ascending for multi-item baskets to prevent deadlocks).
  2. If `0 rows` are updated, set the 250 ms Redis exhaustion shield, `ROLLBACK`, and return `HTTP 409 Conflict ("All units currently reserved in checkout — stay on page for released holds")`. Buyers `#501` through `#8,000` stop right here!
  3. For the **500 winning buyers**, insert `stock_holds(hold_id, attempt_id, sku_id, status='ACTIVE', expires_at = NOW() + INTERVAL '5 minutes')` and `payment_intents(attempt_id, hold_id, status='PENDING_PSP', psp_idempotency_key=attempt_id)`, then **`COMMIT` immediately**, returning the backend socket to PgBouncer.

### 4. External Payment Authorization (Outside Database Locks!)
**Path**: Checkout API Pod → External PSP (`Stripe` / `Adyen`) `Authorize` Endpoint (`capture = manual`).

- Holding **zero** database connections, the 500 hold-owners call the PSP passing `Idempotency-Key: {attempt_id}` with a strict `6,000 ms` HTTP timeout:
  - **Clean Approval (`AUTHORIZED`)**: Advance directly to Transaction 2.
  - **Explicit Card Decline (`INSUFFICIENT_FUNDS` / `CARD_DECLINED`)**: Run a `3 ms` compensation transaction setting `stock_holds.status = 'RELEASED'`, moving `1` unit from `held_qty` back to `available_qty`, and clearing the Redis exhaustion shield—immediately recycling that GPU for waitlisted buyer `#501`!
  - **Socket Timeout / Connection Reset / HTTP 502–504 (`AMBIGUOUS`)**: Update `payment_intents.status = 'UNKNOWN_RECONCILING'`, enqueue a high-priority check on the Reconciliation Worker, and return `HTTP 202 Accepted ("Verifying payment with your bank...")` so the client polls status cleanly instead of creating a duplicate attempt.

### 5. Transaction 2 — Fenced Order Confirmation, Outbox Capture & Reconciliation Sweeper
**Path**: PostgreSQL Primary (`FOR UPDATE` State Lock + Outbox) → Kafka / Temporal Async Workers.

- **Order Confirmation (`Transaction 2`, `< 4 ms`)**: Locks the hold row via `SELECT status FROM stock_holds WHERE hold_id = $1 FOR UPDATE`. **Only if `status == 'ACTIVE'`** does it flip `stock_holds.status = 'CONVERTED'`, update `held_qty = held_qty - 1, sold_qty = sold_qty + 1`, insert the `orders` record, and insert a **Transactional Outbox** command instructing async workers to **Capture** the PSP authorization and trigger warehouse WMS fulfillment, tax PDF invoicing, and confirmation emails (the **synchronous dependencies removed** from the critical path!).
- **Expiry & Ambiguous Reconciliation Sweeper (`FOR UPDATE SKIP LOCKED`)**: Polls expired `ACTIVE` holds every second in batches of 100. If an expired hold's `payment_intent` sits in `UNKNOWN_RECONCILING`, the worker grants up to a **45-second reconciliation grace window** while actively querying `GET /psp/payment_intents?idempotency_key={attempt_id}`:
  - If the PSP confirms `AUTHORIZED` while the hold remains locked `ACTIVE`, the worker **completes Transaction 2** seamlessly so the customer gets their GPU!
  - If the PSP reports `NOT_FOUND`/`FAILED` (or the grace deadline expires), the worker locks the hold `FOR UPDATE`, transitions `ACTIVE → EXPIRED`, and recycles `held_qty → available_qty`. Any super-late PSP webhook arriving 10 minutes later against an `EXPIRED` hold sees `status == 'EXPIRED'` and automatically emits an idempotent **PSP Authorization Void** (`$0` reversal fee).

## Technology Choices & Critical Parameters

| Subsystem / Role | Production Technology | Alternatives Considered | Critical Operational Parameters & Limits |
| :--- | :--- | :--- | :--- |
| **Inventory & Hold Ledger** | **PostgreSQL 17 Primary (`READ COMMITTED` + Local-AZ Sync Standby)** | Async-replicated Redis counters, eventual-consistent NoSQL | SQL constraint `CHECK (available_qty >= 0 AND held_qty >= 0 AND available_qty + held_qty + sold_qty = initial_qty)` blocks negative-stock overselling inside the storage kernel; `synchronous_commit = on` to 1 local-AZ standby guarantees `RPO = 0` on primary failover. |
| **Connection Multiplexer** | **PgBouncer (`pool_mode = transaction`)** | Direct app-to-PostgreSQL connection pools | `default_pool_size = 60`, `max_client_conn = 4000`; PostgreSQL `lock_timeout = '1500ms'` and `statement_timeout = '3000ms'` prevent hung sessions from wedging the primary. |
| **PSP Settlement Strategy** | **Two-Step `Authorize` (`capture=manual`) → Order Commit → Outbox `Capture`** | Single-step immediate `Charge/Sale` before DB order commit | Voiding an uncaptured card authorization on hold expiry costs `$0` in interchange/PSP fees and vanishes fast from bank apps, whereas refunding a captured charge forfeits `~2.9%` fees! |
| **Sweeper & Outbox Workers** | **PostgreSQL `FOR UPDATE SKIP LOCKED` + Temporal / Kafka Workers** | Uncoordinated cron `SELECT`, distributed 2PC XA transactions | `BATCH_SIZE = 100` every `1,000 ms` across 4 workers drains expired holds and outbox captures with zero lock contention between worker threads. |
| **Removed Critical Dependencies** | **Warehouse WMS Allocation, Tax Invoice PDF, Post-Auth Fraud Audit & Email** | Synchronous RPCs to ERP, Avalara, and SendGrid inside `/submit` | Removing 4 external microservices from `/submit` lifts composite checkout availability from `0.995^6 = 97.0%` to **`99.9%+`** and keeps DB lock hold time `< 4 ms`. |

## Capacity & Sizing Math

Let's prove every capacity number for **8,000 simultaneous buyers** arriving inside a **2-second launch spike (`4,000 RPS`)** competing for **500 GPUs**:

| Resource / Bottleneck | Worked Math (`λ = 4,000 RPS` peak) | Measured Concurrency / Volume | Provisioned Target & Safety Margin |
| :--- | :--- | :--- | :--- |
| **Hot-Row Hold Allocation** | `500 holds / 900 NVMe updates/s` (`200/s` floor) | `0.56 s` (`2.5 s` conservative floor) | All `8,000` buyers resolved in **`< 2.5 s`** (`7,500` fast-rejected at `0` PSP calls) |
| **PostgreSQL Connections** | `L = 4,000 TPS × 0.003 s` (Tx 1) + `250 TPS × 0.004 s` (Tx 2) | **`13` active backend sockets** (`0` held during PSP!) | **PgBouncer `default_pool_size = 60`** against Postgres `max_connections = 200` |
| **Checkout Pod Workers** | `3,750/s × 0.015 s` rejects + `500` concurrent `6 s` PSP waits | `557` in-flight coroutines (`~36 MB` RAM) | **8 Checkout Pods (`4 vCPU, 4 GB RAM`)** (`< 15%` CPU load) |
| **Redis Idempotency RAM** | `8,000 keys × (140 B payload + 80 B Redis metadata)` | **`1.76 MB`** (`176 MB` for `800k` daily attempts) | **2 Redis Nodes (`4 GB RAM`, `noeviction`, 24h TTL)** |

1. **Hot-Row Hold Allocation & Fast-Fail Rejection Speed**
   - On NVMe-backed PostgreSQL with WAL group commit (`~1.1 ms` sync standby flush), 1 hot SKU row executes `~900` serialized winning `UPDATE`s/s—meaning all **500 winning holds commit in `~0.56 seconds`**!
   - Even on conservative cloud block storage (`200` serialized winning updates/s), all 500 holds commit in **`2.5 seconds`**.
   - Once `available_qty` hits `0`, the remaining `7,500` buyers hit either the `250 ms` Redis exhaustion shield (`< 0.5 ms`) or zero-WAL failing `WHERE available_qty >= 1` predicates (`10,000+ QPS`)—resolving 100% of the 8,000-buyer burst inside **2.5 seconds** with zero oversells.

2. **Database Backend Connection Pool Sizing (Little's Law)**
   - Even if all `4,000 RPS` bypassed Redis and hit PgBouncer simultaneously, Transaction 1 holds a PostgreSQL backend socket for `W = 0.003 s` → `L = 4,000 × 0.003 = 12` concurrent connections!
   - Only the `500` winning buyers execute Transaction 2 (`250 TPS × 0.004 s = 1` concurrent connection!), and **zero** DB connections are held during the `600–6,000 ms` external PSP wait.
   - Configuring PgBouncer `default_pool_size = 60` against PostgreSQL `max_connections = 200` runs at `< 25%` peak pool capacity.

3. **Checkout Application Pod Concurrency & RAM**
   - The `7,500` rejected requests complete in `15 ms` (`3,750 RPS × 0.015 s = 57` concurrent requests).
   - All `500` winning hold-owners wait concurrently on external PSP sockets for up to `6.0 seconds` (`500` suspended async coroutines consuming `~64 KB` each = **`32 MB` aggregate RAM**!).
   - Deploying **8 stateless Checkout Pods** (`4 vCPU, 4 GB RAM` each) absorbs all `557` in-flight requests at `< 15%` CPU utilization.

4. **Redis Idempotency & Shield Memory (Including Metadata Overhead)**
   - `8,000` checkout idempotency keys × (`140 B` status/receipt payload + **`80 B` Redis `dictEntry`, SDS key, and jemalloc overhead** = `220 B/key`) = **`1.76 MB` RAM** (`176 MB` even across `800,000` daily attempts!).
   - Two `4 GB` Redis nodes (Primary + AZ Replica, `maxmemory-policy = noeviction` with explicit 24-hour key TTLs) guarantee active idempotency keys are never evicted mid-sale.

## Failure Modes: What Happens When You Skip This

### 1. Delayed PSP Success Webhook Arriving After Hold Expiry ("The 501st GPU Oversell")
- **Trigger**: Buyer A's bank takes 6 minutes and 30 seconds to complete a 3-D Secure OTP challenge. At minute 5:45, the sweeper expires Buyer A's hold, returns the 500th GPU to `available_qty = 1`, and Buyer B reserves and buys it. At minute 6:30, the PSP delivers `webhook: payment_intent.authorized` for Buyer A!
- **Exact Cascade**: A naive webhook handler sees `payment_intent.authorized` and blindly inserts an `orders` row and decrements stock—either driving `available_qty` to `-1` (overselling a non-existent 501st GPU!) or crashing on the SQL `CHECK (available_qty >= 0)` constraint and dropping the webhook while Buyer A's $999 card authorization stays locked without an order!
- **Architectural Fix**: Both `ConfirmOrder` and `ExpireHold` serialize strictly through `SELECT status FROM stock_holds WHERE hold_id = $1 FOR UPDATE`. Seeing `status == 'EXPIRED'` and `available_qty == 0`, the webhook handler marks `payment_intents.status = 'VOID_QUEUED'`, fires an idempotent PSP `void/cancel` via the outbox, and notifies Buyer A that their bank responded after hold expiry and their authorization was immediately voided.

### 2. Client or Proxy Retry Generating Fresh Idempotency Keys ("The $1,998 Double Charge")
- **Trigger**: A mobile engineer generates a random `Idempotency-Key: uuid.v4()` inside the HTTP retry interceptor on *every retry* rather than binding the key to the checkout attempt, and PSP latency spikes past the client's 5-second timeout.
- **Exact Cascade**: At `t = 5.0 s`, the mobile app retries `POST /submit` with a **brand-new UUID**. Both Request #1 and Request #2 reserve separate GPUs (`2` holds for 1 buyer!) and both authorize on Stripe—charging the customer **$1,998** across two duplicate orders.
- **Architectural Fix**: Mint `checkout_attempt_id` **server-side** from `(user_id, basket_version)` (enforcing `UNIQUE (user_id, basket_version)` on active attempts, plus `UNIQUE (user_id, launch_sku_id)` on 1-per-customer drops) so retries literally cannot invent a second payment key.

### 3. Post-Checkout Redirect Hitting a Lagging Read Replica ("404 Ghost Order Panic")
- **Trigger**: Transaction 2 commits `order_id = 99401` on the PostgreSQL primary in `3 ms` and redirects the browser to `GET /orders/99401`, which a read/write splitter routes to an async PostgreSQL read replica currently lagging by `350 ms`.
- **Exact Cascade**: The replica returns `404 Order Not Found`! Assuming their purchase failed, the panicked customer hits Back and clicks Pay again or files a dispute.
- **Architectural Fix**: Pin post-checkout confirmation reads (`GET /orders/{id}`) to the **PostgreSQL primary** (or read from a write-through Redis receipt cache populated on commit) whenever the session carries a `recent_commit_lsn` newer than the replica's replay LSN.

### 4. Multi-SKU Bundle Deadlock Convoy
- **Trigger**: Buyers check out bundles in differing basket orders (`[GPU, PowerSupply]` vs. `[PowerSupply, GPU]`), and Transaction 1 updates `inventory_skus` rows in basket-array order.
- **Exact Cascade**: Transaction A locks `GPU` waiting for `PowerSupply` while Transaction B locks `PowerSupply` waiting for `GPU`. Under 4,000 RPS, hundreds of connections pile up behind those two rows until PostgreSQL's `deadlock_timeout` (`1,000 ms`) aborts cycles—slashing reservation throughput by `20×`.
- **Architectural Fix**: Sort every basket's `sku_id` list deterministically (`ORDER BY sku_id ASC`) before executing batch `UPDATE` / `SELECT ... FOR UPDATE` statements so circular lock waits are mathematically impossible.

## 💡 Tips & Tricks

- **Conservation Invariant Monitoring**: Run a 30-second Prometheus gauge asserting `available_qty + held_qty + sold_qty == initial_qty` across active launch SKUs alongside the SQL `CHECK` constraint. Storage-enforced conservation laws catch subtle state-machine bugs on unit #1 in staging instead of unit #501 in production.
- **Manual Capture Pattern**: Always authorize cards with **`capture_method = manual`** during high-contention launches and execute `capture` asynchronously from your Transactional Outbox *only after* the `orders` row commits. Late-expiry race conditions become `$0` instant authorization voids rather than fee-burning refunds.
- **Recycled-Hold Waitlist UX**: Never display `"Permanently Sold Out"` while `sold_qty < 500` and `held_qty > 0`! During real launches, **8% to 15% of initial 500 holds release back to stock** within 3–5 minutes due to card declines and abandoned OTP prompts; an auto-polling waitlist banner converts every recycled GPU cleanly.
- **Reconciliation Alerting**: Page on **`payment_intents` remaining in `UNKNOWN_RECONCILING` > 30 seconds**. A rising curve proves your PSP is dropping responses and your background reconciliation loop is actively preventing phantom inventory leaks and orphaned charges.
- **Webhook Security & Ordering**: Verify PSP webhook HMAC signatures over the raw unparsed HTTP byte body using constant-time comparison, and treat webhooks strictly as **untrusted wake-up hints** or idempotent state transitions—never trusting webhook arrival order (`payment_intent.captured` frequently arrives 200 ms *before* `payment_intent.authorized`!).

### Stock Hold & Payment State-Machine Matrix

| `stock_holds.status` | PSP Authorization Outcome | Deterministic System Action | Conservation Invariant Effect (`avail + held + sold = 500`) |
| :--- | :--- | :--- | :--- |
| **`ACTIVE`** | `AUTHORIZED` (sync or webhook) | Lock hold `FOR UPDATE` → set `CONVERTED`, create `order`, enqueue Outbox `CAPTURE` | `held - 1`, `sold + 1` (Sum = `500`) |
| **`ACTIVE`** | `DECLINED` (hard card failure) | Lock hold `FOR UPDATE` → set `RELEASED`, clear Redis exhaustion shield | `held - 1`, `avail + 1` (Recycled in `< 5 ms`!) |
| **`ACTIVE` (past TTL)** | `UNKNOWN_RECONCILING` (PSP timeout) | Hold `45s` grace lease → query PSP by `idempotency_key` → convert if approved, else `EXPIRED` | Protected against premature double-allocation |
| **`EXPIRED`** | Late `AUTHORIZED` webhook arrives | Refuse order creation (if `avail == 0`) → enqueue Outbox PSP `VOID / CANCEL` (`$0` fee) | Unchanged (`sold = 500`, zero oversell, buyer card released) |

## ⚠️ Edge Cases & Gotchas

- **App-Pod vs. PostgreSQL Clock Skew on `expires_at`**: Computing `expires_at = Date.now() + 300_000` in Node/Go pod memory while the sweeper checks `WHERE expires_at < NOW()` using PostgreSQL's clock prematurely expires holds whenever a pod's NTP clock drifts! Compute **both** hold creation (`NOW() + INTERVAL '5 minutes'`) and expiry evaluation exclusively inside PostgreSQL's monotonic transaction clock.
- **3-D Secure / Bank SMS OTP Outliving Aggressive 60s Holds**: Regulated card markets (EU PSD2 SCA, India RBI OTP) redirect buyers to bank SMS challenges that routinely take 90–150 seconds when telecom gateways lag during big drops. A 60-second hold expires 40% of legitimate 3DS buyers *while typing their bank code*! Start holds at `180 seconds` and extend once to `360 seconds` when the PSP transitions to `3DS_CHALLENGE_PENDING`.
- **Shared `allkeys-lru` Redis Evicting Active Idempotency Keys**: Placing checkout idempotency keys inside the same `allkeys-lru` Redis cluster as 50 GB of product-catalog HTML caches allows scraper traffic to **evict 8-second-old `idemp:{attempt_id}` keys** right before a mobile retry arrives! Isolate idempotency keys on a `noeviction` Redis cluster backed by PostgreSQL `UNIQUE (attempt_id)` on `payment_intents`.
- **Idempotency Payload-Swapping Exploit**: A caller acquires `Idempotency-Key: X` on `1 × $15 Mouse` (in stock), then replays `Idempotency-Key: X` with a mutated request body for `1 × $999 GPU`. Hash canonical request parameters (`SHA-256(sorted_skus, quantities, total_cents)`) alongside the idempotency record and reject mismatched replays with `HTTP 422 Unprocessable Entity`.
- **PostgreSQL MVCC Dead-Tuple Bloat on Ultra-Hot Single Rows**: Executing thousands of rapid `UPDATE`s on a single `inventory_skus` row creates chained MVCC dead tuples inside that 8 KB heap page if long-running analytics queries hold old `xmin` snapshots open on the primary! Offload all long-running reporting queries to read replicas (`hot_standby_feedback = off`), set table `fillfactor = 70` on `inventory_skus` to enable fast **HOT (Heap-Only Tuple)** in-page updates, and keep primary transactions strictly under 50 milliseconds.

## 🧠 Spot the Architecture Flaw

To squeeze maximum speed out of the 500-GPU / 8,000-buyer launch, an engineer moves authoritative inventory decrementing into a Primary-Replica **Redis** pair (`sku:gpu:avail = 500`) and writes orders to PostgreSQL afterward:
1. Decrement Redis counter: `rem = await redis.decr('sku:gpu:avail')`.
2. If `rem < 0`, compensate with `await redis.incr('sku:gpu:avail')` and return `409 Sold Out`.
3. Charge card on Stripe: `psp = await stripe.paymentIntents.create({ amount: 99900, confirm: true })`.
4. Persist order in PostgreSQL: `INSERT INTO orders (user_id, psp_id) VALUES (...)`.

At `t = 0.4 seconds` into the `4,000 RPS` launch burst, two events strike within 100 milliseconds of each other: **(A)** Kubernetes OOM-kills 1 of the 10 Checkout pods while 22 requests inside that pod sit between Step 1 and Step 3, and **(B)** the Redis Primary VM suffers a NIC reset, causing Redis Sentinel to promote the Redis Replica (which was `12 milliseconds` behind async replication). Trace the **two opposite inventory corruptions** that just wrecked the launch.

<details>
<summary>Check your reasoning</summary>

**The Pipeline Simultaneously Leaks Phantom Stock AND Oversells Physical Boxes!**
1. **Permanent Phantom Stock Leak (`22 Unsold GPUs Stranded Forever`)**: Step 1 (`redis.decr`) mutated a raw integer in RAM with **no durable time-bounded `stock_hold` lease record**. When the Checkout pod OOM-crashed between Step 1 and Step 3, those 22 decrements vanished with the pod's memory—permanently stranding 22 GPUs (`$21,978` of launch revenue) as `"Sold Out"` with zero way for any sweeper to tell them apart from completed sales!
2. **Async Redis Failover Split-Brain Oversell (`~48 Extra GPUs Oversold`)**: Redis replication is **asynchronous**. At `4,000 RPS`, `12 milliseconds` of replication lag contains up to `4,000 × 0.012 = 48` `DECR` commands that the old Redis Primary already acknowledged to winning pods (who are now in Step 3 charging cards on Stripe!) *before* those 48 decrements streamed to the Redis Replica. When Sentinel promotes the lagging replica, its counter sits `48` units higher than reality—handing out **48 duplicate GPU reservations** and charging 48 extra credit cards for physical boxes already sold!

**The Principal Fix**: Keep authoritative stock quantities and durable expiring `stock_holds` rows inside **one ACID PostgreSQL primary** configured with `synchronous_commit = on` to a local-AZ standby (`RPO = 0` on failover) and a SQL `CHECK (available_qty >= 0)` constraint. Use Redis solely for idempotency fast-paths and disposable 250 ms sold-out read shielding—never as an unleased, async-replicated source of truth for scarce inventory.

</details>

**Related lesson** · [Optimistic vs pessimistic locking](/architecture/25-optimistic-vs-pessimistic-locking)
