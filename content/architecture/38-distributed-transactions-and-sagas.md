---
title: "Distributed transactions and sagas"
description: "Repair partial completion across services."
section: "Distributed systems"
tags: ["distributed systems", "order", "reserve stock", "authorize payment", "confirm"]
---

# Distributed transactions and sagas

In a single monolithic database, placing an order is an effortless four-line ACID transaction: `BEGIN`, decrement inventory, record payment ledger entry, mark order confirmed, `COMMIT`. If line three fails, PostgreSQL rolls back line two cleanly as if it never happened, and no other transaction ever sees the half-finished cart.

### No rollback across service boundaries

Then your engineering org grows to 400 developers and splits **Orders**, **Warehouse Inventory**, **Payments (Stripe / Adyen)**, and **Carrier Shipping** into separate services backed by independent databases and external HTTP APIs.

At 11:02 AM on Black Friday, Order #88412 reserves the last PlayStation in Warehouse DB, captures `$499` on the buyer's Visa via Stripe, and calls Shipping Service—which crashes with `503 Carrier Unavailable`! You cannot execute SQL `ROLLBACK` across Stripe's external REST API and two independent PostgreSQL clusters.

Without an explicit cross-service recovery architecture, your customer is charged `$499`, the PlayStation sits permanently frozen in limbo stock, and no shipment is ever dispatched.

A Principal Architect understands why blocking **Two-Phase Commit (2PC / XA)** across microservices and third-party APIs destroys availability, and replaces distributed locks with a durable **Orchestrated Saga**: a sequence of short local ACID transactions structured around **Compensatable Steps → a Pivot Step → Forward-Retryable Steps**, backed by **idempotent semantic compensations** and a continuous **reconciliation sweeper**.

::request-flow{notes="Create a durable pending order.|Hold stock with an expiry and operation ID.|Record the payment outcome before continuing.|Finalize only when every required step has succeeded." actions="Hold,Approve,Confirm,Release" fork="3" branch="Release hold" reason="Authorization fails" steps="Order/Reserve stock/Authorize payment/Confirm"}
::

::mask-matrix{title="2PC vs orchestrated saga under failure" columns="Two-phase commit. Orchestrated saga" rows="PSP or carrier throws 503. bad;in-doubt locks freeze the row indefinitely. good;release the hold then void the auth|Coordinator pod dies for 3 min. bad;450 threads pile onto the hot SKU. good;saga state resumes the workflow|Hot SKU at 150 purchases-s. bad;every buyer blocks for the whole stall. good;4 ms hold then explicit domain state|Buyer charged but shipment failed. bad;$499 stranded with frozen stock. warn;reconciliation sweeper reruns or refunds"}
::

**Quick thought experiment** · Why not enable XA Two-Phase Commit (2PC) across Orders DB, Inventory DB, and Shipping DB so nobody ever sees an intermediate `"PENDING"` state? Suppose the 2PC Coordinator sends `PREPARE` to all three databases—Inventory DB acquires an exclusive row lock on a hot flash-sale SKU and replies `PREPARED`, Orders DB replies `PREPARED`—and milliseconds before sending `COMMIT`, the Coordinator pod crashes and takes 3 minutes to recover its disk volume. What happens to every other buyer trying to purchase that hot SKU during those 3 minutes?

<details>
<summary>Check your reasoning</summary>

**Every other buyer blocks and times out in a cascading pileup!** Once Inventory DB replies `PREPARED` in Phase 1, it enters an **in-doubt state**: it is contractually forbidden from releasing its exclusive row lock or unilaterally aborting/committing until the Coordinator recovers and announces the Phase 2 decision!

At 150 purchases/second for that flash-sale SKU, 450 database threads block on that single row lock within 3 seconds—exhausting Inventory DB's connection pool (`max_connections = 200`), taking down checkouts across the *entire catalog*, and still failing to cover external HTTP APIs like Stripe or FedEx that never speak XA 2PC!

</details>

## Production Topology & Component Wiring

To coordinate multi-service workflows without holding cross-network database locks or losing partial progress, wire an **Orchestrated Saga** around explicit reservation states and the **Compensatable → Pivot → Retryable** taxonomy:

1. **Client → Checkout API → Order & Saga State Store (PostgreSQL / Temporal)**:
   - Checkout API validates the request and commits an `orders` row (`status = PENDING_CHECKOUT`) alongside a durable `saga_executions` state record (`step = CREATED`, `saga_id = sg_01J9Z...`) in one local ACID transaction.
   - Choose **Orchestration** (a dedicated Saga State Machine worker or **Temporal / AWS Step Functions** workflow engine issuing explicit commands) over **Choreography** (services listening to each other's domain events ad hoc) whenever a flow spans $\ge 3$ services or requires reverse compensations. Choreography across 5 microservices rapidly mutates into cyclic event spaghetti where no single team owns timeout recovery.
2. **Step 1 — Compensatable Holds (`Reserve Stock` in Inventory Service)**:
   - Saga Orchestrator invokes `ReserveStock(order_id = ord_88, sku = ps5, qty = 1, hold_ttl = 900s, idempotency_key = "sg_01J9Z:reserve")`.
   - Inventory DB executes a fast **4-millisecond local transaction**: decrements `available_qty`, increments `reserved_qty`, and inserts a `stock_reservations` row (`status = HELD`, `expires_at = now() + 15m`).
   - Crucially, **zero database locks remain open** after those 4 milliseconds—the temporary hold is modeled explicitly as domain state so other buyers checking remaining stock never block!
3. **Step 2 — Pre-Pivot Payment Hold (`Authorize Card` via Payment Service + PSP)**:
   - Orchestrator persists `step = STOCK_RESERVED` and invokes `AuthorizePayment(order_id = ord_88, amount_cents = 49900, capture = false, idempotency_key = "sg_01J9Z:auth")`.
   - Placing a **Card Authorization Hold** (`capture = false`) instead of an immediate `Capture` verifies funds without moving money yet—so if a subsequent pre-pivot check (like fraud screening or carrier address validation) rejects the order, compensating with `VoidAuthorization` costs **zero PSP refund fees** and leaves no `$499` charge + refund clutter on the buyer's card statement!
   - **If Card Declines**: Orchestrator transitions saga state to `COMPENSATING` and calls `ReleaseStock(idempotency_key = "sg_01J9Z:release")` in reverse order, restoring `available_qty` immediately (`< 300 ms`) and marking the order `PAYMENT_DECLINED`.
4. **Step 3 — The Pivot Transaction (`Capture Payment & Commit Order`)**:
   - The **Pivot Step** is the point of no return: if the Pivot fails, the Saga rolls *backward* via compensations; once the Pivot succeeds, the Saga commits to driving *forward* to completion!
   - Payment Service captures the authorized `$499` (`Idempotency-Key: sg_01J9Z:capture`), and Orchestrator transitions `orders.status = CONFIRMED`.
5. **Step 4 — Post-Pivot Retryable & Irreversible Steps (`Convert Stock Hold → Allocation`, `Dispatch WMS Label`, `Send Confirmation Email`)**:
   - Post-pivot steps are designed to be **idempotently forward-retryable** until they succeed (for example, converting the already-held stock reservation into a warehouse pick ticket and sending the receipt email).
   - **Irreversible real-world side effects** (sending `"Your order is confirmed!"` emails, printing physical carrier labels, firing outbound webhooks) execute **strictly after** crossing the Pivot step!

### Guarding Against Lost ACID Isolation Between Saga Steps

Because local transactions commit immediately at Step 1 and Step 2, **other concurrent requests can observe intermediate Saga states** (there is no global ACID `I` isolation across steps!). Guard against all three classic Saga isolation anomalies:

| Anomaly | Concrete Production Bug | Countermeasure Pattern |
|---|---|---|
| **Dirty Read** | Promo Saga credits `$25` to `wallet.balance` in Step 1, user spends `$25` on another tab, then Step 2 fails and compensates `-$25`—driving wallet balance negative! | **Pending / Available Split (Semantic Lock)**: Credit `pending_balance` during compensatable steps; move to spendable `available_balance` only at final Saga confirmation. |
| **Lost Update** | Buyer calls `UpdateShippingAddress` while `CancelOrderSaga` runs concurrently; address update overwrites `status = CANCELLED` back to `ACTIVE`! | **Entity State Lock**: Set `order.active_saga_id = sg_01J9Z` (`status = UPDATING`); reject or queue competing mutations until `active_saga_id` clears! |
| **Commutative Out-of-Order Race** | Orchestrator times out waiting 4s on `ReserveStock`, fires `ReleaseStock` compensation—and due to network jitter, `ReleaseStock` hits Inventory DB **50ms before** the delayed `ReserveStock` packet! | **Cancellation Tombstone**: When `ReleaseStock` arrives for an unseen ID, insert `(reservation_id, status = 'CANCELLED')` so the late `ReserveStock` hits the conflict, sees `CANCELLED`, and aborts cleanly! |

## Technology Choices & Critical Parameters

Selecting the right Saga execution engine—and bounding timeouts and retries—determines whether stuck workflows heal automatically or require 3 AM manual SQL surgery:

| Coordination Approach & Tool | Best Operational Fit | Critical Operational Parameters | Scaling & Failure Trade-offs |
|---|---|---|---|
| **Durable Workflow Engine (Temporal / Cadence / AWS Step Functions)** | Complex multi-service sagas (checkout, travel booking, KYC onboarding, loan origination) | Activity `StartToCloseTimeout = 8s`, Retry `InitialInterval = 1s`, `BackoffCoefficient = 2.0`, `MaximumInterval = 60s`; workflow history `< 10,000 events` (use `ContinueAsNew` for long loops) | Gives instant UI visibility into every stuck saga, replayable code-as-workflows, and durable timers; requires operating/buying Temporal + Cassandra/PostgreSQL persistence. |
| **Custom PostgreSQL Saga State Machine** | High-throughput core flows wanting minimal external infra | `saga_executions` table polled via `WHERE status IN ('RUNNING','COMPENSATING') AND next_step_at <= now() FOR UPDATE SKIP LOCKED`; partial index on `next_step_at`; `max_comp_retries = 20` → P1 Ops Queue | Zero extra cluster dependencies and 2,500+ sagas/s on one NVMe Postgres Primary; engineers must hand-maintain state transitions and dashboards. |
| **Event Choreography (Kafka + [Outbox](/architecture/40-outbox-and-consumer-inbox))** | Simple 2-step decoupled notifications (`UserRegistered` → `Analytics` + `CRM`) | Consumer `enable.auto.commit = false`, DLQ after `5` retries | Zero central orchestrator; becomes unmaintainable and prone to infinite compensation loops once $\ge 4$ services must roll back together. |
| **Distributed SQL 2PC Inside One Service (CockroachDB / Spanner)** | Multi-shard double-entry accounting ledger owned by *one single service* | Transaction timeout `< 500ms`, `SERIALIZABLE` isolation, deterministic lock ordering (`ORDER BY account_id ASC`) | Preserves full ACID isolation across shards without writing compensations; **never** stretch across separate team microservices or third-party HTTP APIs! |

## Capacity & Sizing Math

Let us size an Orchestrated Checkout Saga during a holiday peak processing **500 checkouts/second** (**1.8 million orders/hour**), where **4.0%** of card authorizations decline and **0.5%** experience ambiguous network timeouts at the Payment Service Provider (PSP):

| Saga Capacity Metric | Calculation (`500` Checkouts/s Peak) | Provisioned Budget & Impact |
|---|---|---|
| **Orchestrator State Transitions** | $(477.5\text{ ok/s} \times 4) + (22.5\text{ fail/s} \times 5)$ | **`2,023` state writes/second** |
| **Saga Persistence WAL & IOPS** | `2,023 writes/s × 1.2 KB` (`~2` index writes/step) | **`2.43 MB/s` WAL**, **`~4,100` write IOPS** (1× 16-vCPU NVMe Postgres Primary) |
| **Phantom-Locked Stock (Passive `30m` TTL)** | `20 declines/s × 1,800 s` (without active release!) | **`36,000` units frozen!** (sells out a 25k drop with 0 real sales!) |
| **Active-Compensation Locked Stock** | `20 declines/s × 0.35 s` (`ReleaseStock` RPC) | **`7` units in flight!** (`5,140×` reduction in phantom-locked stock) |
| **Ambiguous PSP Timeout Pool (`0.5%`)** | `2.5 timeouts/s × 120 s` max poll verification window | **`300` concurrent parked sagas** (`< 1 MB` RAM/DB footprint) |
| **24-Hour Saga Audit Retention** | `43.2M daily checkouts × 4.05 steps × 1.2 KB` ( peak-scaled: `~18 GB/day` avg) | Partition `saga_history` daily; archive to S3/Iceberg after `14 days` |

1. **Saga State Machine Write Throughput & Storage**:
   - Happy-path sagas ($95.5\% = 477.5\text{ orders/s}$) persist **4 state transitions** (`CREATED` → `STOCK_HELD` → `AUTH_APPROVED` → `CAPTURED_CONFIRMED`).
   - Declined/compensated sagas ($4.5\% = 22.5\text{ orders/s}$) persist **5 transitions** (`CREATED` → `STOCK_HELD` → `AUTH_FAILED` → `STOCK_RELEASED` → `ABORTED`).
   - Total Orchestrator DB writes: $(477.5 \times 4) + (22.5 \times 5) = 1,910 + 112.5 \approx \mathbf{2,023\text{ state writes/second}}$.
   - At ~1.2 KB per transition log + state update: $2,023 \times 1.2\text{ KB} \approx \mathbf{2.43\text{ MB/s}}$ WAL rate (~4,100 write IOPS with indexes)—under 25% utilization of a single 16-vCPU NVMe PostgreSQL Primary (or 3-node Temporal cluster).
2. **Phantom-Locked Inventory Math (Active Compensation vs Passive TTL Expiry)**:
   - Suppose a team gets lazy and says: *"Why code a `ReleaseStock` compensation RPC? Let's just let the 30-minute `stock_hold_ttl` expire naturally when cards decline!"*
   - At $20\text{ declined cards/second}$ ($4\%$ of 500/s) × $1,800\text{ seconds}$ (30 minutes):
     $$\text{Phantom-Locked Units} = 20\text{ declines/s} \times 1,800\text{ s} = \mathbf{36,000\text{ units frozen in dead carts!}}$$
   - On a limited sneaker drop of 25,000 pairs, **your storefront displays `"SOLD OUT"` in 21 minutes while 100% of those 25,000 units belong to declined cards!**
   - With active `ReleaseStock` compensation firing **350 ms** after a card decline:
     $$\text{Active Decline Hold Footprint} = 20\text{ declines/s} \times 0.35\text{ s} = \mathbf{7\text{ units!}}$$
   - Keep the `15-minute stock_hold_ttl` sweeper strictly as a **crash/abandonment backstop** (for example, users closing their browser mid-3DSecure bank challenge), never as your primary rollback path!
3. **Ambiguous PSP Timeout Holding Pool**:
   - The $0.5\%$ ambiguous PSP timeouts ($2.5\text{ orders/s}$) must enter `PAYMENT_VERIFICATION_PENDING` and query/retry the PSP with exponential backoff (`5s → 15s → 45s → 120s`) before deciding whether to advance forward or compensate stock!
   - Maximum concurrent parked workflows waiting up to 120 seconds: $2.5\text{ orders/s} \times 120\text{ s} = \mathbf{300\text{ rows}}$ in PostgreSQL—zero measurable memory pressure while saving `9,000 orders/hour` from double-charges or unshipped paid carts!

## Failure Modes: What Happens When You Skip This

### Distributed Workflow Failure Matrix

| Failure Mode | Broken Invariant | Business Impact | Architectural Fix |
|---|---|---|---|
| **Rollback on Ambiguous Timeout** | `Timeout != Failure` | Customer charged `$499` for a `CANCELLED` order | Query/replay idempotency key before releasing upstream holds |
| **Best-Effort Single Compensation** | Durable Undo Guarantee | Stock permanently leaked in `HELD` state on pod restart | Retry compensations indefinitely with backoff + Ops DLQ |
| **Pre-Pivot Email / Label Print** | Irreversible Step Ordering | Physical boxes shipped & `"Confirmed"` emails sent on fraud | Strict `Compensatable → Pivot → Irreversible` sequencing |
| **Expired Auth Hold Mid-Saga** | External Lease Tracking | `Capture` fails on Day 9 after backordered sofa ships | Durable Saga timer re-authorizing before `7-day` card expiry |

### Detailed Cascade Walkthroughs

- **Compensating Immediately on Ambiguous Timeout ("Charged $499 for a Cancelled Order")**:
  - *Trigger*: Orchestrator calls `PaymentService.Capture($499)` with a 3-second HTTP client timeout. At `3.001s`, the socket times out; the Orchestrator immediately treats the exception as a definite failure, calls `ReleaseStock` (selling the last item to Buyer B!), and marks Buyer A's order `CANCELLED`. Meanwhile, Stripe actually finished capturing `$499` at `2.960s`!
  - *Exact Cascade*: Buyer A sees `$499` charged on their Visa statement for a `CANCELLED` order whose stock is gone!
  - *Architectural Fix*: **Timeout $\neq$ Failure!** Whenever a mutating step times out or returns `502/503/504`, the Orchestrator must hold reservations open and resolve the ambiguous state—either re-calling with the exact same `Idempotency-Key` to fetch the true outcome or issuing an explicit idempotent `Void / Refund` keyed against that attempt *before* releasing upstream inventory!
- **Fire-and-Forget Compensation That Gives Up on First Error**:
  - *Trigger*: Card declines; Orchestrator calls `InventoryService.ReleaseStock()` once inside a `catch` block; `InventoryService` returns `503` during a rolling pod restart; Orchestrator logs `"warn: release failed"` and marks the saga finished.
  - *Exact Cascade*: Hundreds of inventory units leak into permanent `HELD` limbo every deploy until manual SQL intervention.
  - *Architectural Fix*: **Compensations are first-class durable steps!** Retry failed compensations with capped exponential backoff until acknowledged, and route any compensation still failing after 15 minutes into an automated **Ops Reconciliation Queue** with paging alerts.
- **Premature Irreversible Side Effect Before Pivot**:
  - *Trigger*: Event-choreographed `OrderCreated` immediately triggers `NotificationService` (`"Order Confirmed!"` email) and `ERPConnector` (transmitting physical pick instruction to third-party 3PL warehouse) *before* fraud scoring and payment authorization complete.
  - *Exact Cascade*: Fraud engine blocks 3% of orders 2 seconds later, but 3PL conveyor belts have already inducted physical parcels that cannot be recalled electronically.
  - *Architectural Fix*: Never publish public domain completion events (`OrderConfirmed`) during pre-pivot steps; emit internal command/saga transitions only, deferring all irreversible external notifications until after the Pivot commits.
- **External Hold Expiry Mid-Saga (7-Day Auth Hold Lapsing Before Backorder Capture)**:
  - *Trigger*: Saga places a card Authorization Hold on Day 0, waits for backordered warehouse replenishment on Day 9, and calls `CapturePayment`—which fails with `authorization_expired` because Visa/Mastercard retail auth holds expire after 7 days!
  - *Exact Cascade*: Warehouse already shipped the `$1,400` sofa before calling `Capture`, and re-charging a fresh transaction declines for insufficient funds.
  - *Architectural Fix*: Model external lease deadlines (`auth_expires_at = +6d`) as durable timers inside your Saga so the Orchestrator re-authorizes *before* handing physical pick slips to the warehouse!

## 💡 Tips & Tricks

- **Cost & UX**: Always favor **Hold/Authorize + Void** over **Debit/Capture + Refund** for pre-pivot steps! Credit card processors keep the `~2.9% + $0.30` processing fee on captured-then-refunded transactions in most merchant agreements—meaning capturing money *before* checking inventory or fraud burns `$14.80` in unrecoverable fees on every `$500` failed order!
- **Operations**: Run an independent **Continuous Reconciliation Sweeper** every 10–15 minutes comparing cross-system invariants (e.g., *every captured PSP charge older than 10 minutes MUST join to a `CONFIRMED` order or a `REFUNDED` ledger entry; every `HELD` stock reservation past `expires_at + 5m` MUST join to an active `PAYMENT_UNKNOWN` saga*). Sagas prevent 99.99% of drift; reconciliation catches the remaining 0.01% caused by code bugs.
- **Idiom**: Order your compensatable pre-pivot steps **from cheapest/most-likely-to-fail to most-expensive/external**! Run fast local inventory availability and internal velocity/fraud checks *before* paying external PSP API latency and fraud-scoring vendor fees.
- **Safety**: Route user-initiated `"Cancel Order"` button clicks **through the Saga Orchestrator** (as an atomic cancellation signal serialized against the Saga state row), never as a direct side-door `UPDATE orders SET status = 'CANCELLED'` that races against an in-flight `CapturePayment` RPC!
- **Observability**: Propagate one W3C `traceparent` + `saga_id` across every forward command *and* compensating command, and alert whenever `sagas_in_state{state="COMPENSATING", age_minutes=">5"}` exceeds `0`—catching partner API schema changes that break rollback handlers before uncompensated holds pile up.

## ⚠️ Edge Cases & Gotchas

- **Foreign Exchange & Partial Fee Loss on Compensating Refunds**: Even when a post-pivot outage forces a full `$500 USD` refund to an international buyer paying with a `EUR` card, FX buy/sell spread between capture and refund often credits the buyer `€4.10` less than their bank originally debited—triggering angry chargebacks! Keep post-pivot failures near zero by reserving every scarce physical dependency *before* capturing funds.
- **Partial Batch Compensation Trap**: Buyer orders 3 items; Items 1 and 2 reserve in Warehouse East, Item 3 fails (`OutOfStock`) in Warehouse West, and a buggy Saga compensates by releasing *only* Item 1 while forgetting Item 2! Persist an explicit `completed_compensatable_steps[]` stack inside the Saga record and pop/compensate every entry LIFO (`Last-In, First-Out`) until the stack is empty.
- **Choreography Infinite Ping-Pong Loops**: In event-choreographed systems without central saga tracking, `InventoryFailed` triggers `OrderCancelled`, which triggers `RefundIssued`, and a poorly scoped listener on `RefundIssued` emits `OrderCancelled` a second time! Always stamp events with `(saga_id, step_name, causation_id)` and deduplicate via a [Consumer Inbox](/architecture/40-outbox-and-consumer-inbox).
- **Workflow Engine Replay Non-Determinism on Live Deploys**: In deterministic replay orchestrators like Temporal/Cadence, changing step order directly inside an unversioned workflow function causes in-flight sagas waking from timers to crash with `NonDeterministicWorkflowError`. Always guard workflow structure changes behind explicit `Workflow.getVersion()` / task-queue versioning!
- **Deadlock Between Local Row Locks and Synchronous Outbound RPCs**: Never hold an open PostgreSQL transaction (`BEGIN ... SELECT FOR UPDATE`) *while making an external HTTP/gRPC call* to another service inside a Saga step! A 3-second PSP slowdown holds 1,500 open DB connections (`500 RPS × 3s`), instantly starving PgBouncer and deadlocking local queries. Always commit the local `PENDING/HELD` row first (`< 5 ms`), close the DB transaction, make the external RPC, and open a second short DB transaction to record the result!

### Production Saga Pre-Launch Checklist

- **Step Taxonomy Audit**: Verify every step is explicitly labeled **Compensatable** (with a tested LIFO compensation RPC), **Pivot** (at most one point-of-no-return transition), or **Post-Pivot Retryable** (with zero irreversible emails/labels placed before the Pivot).
- **Commutative Tombstone Test**: Inject a 5-second delay on `ReserveStock` so `ReleaseStock` arrives *first*, and verify a tombstone prevents the delayed `ReserveStock` from leaking inventory permanently.
- **Ambiguous Timeout Path**: Simulate a socket hang *after* the PSP charges a test card and verify the Saga queries/replays the deterministic `Idempotency-Key` rather than rolling back inventory on a live charge.
- **Independent Reconciliation Job**: Deploy an out-of-band 15-minute SQL/warehouse reconciliation query verifying captured charges, confirmed orders, and held inventory sums balance to zero drift.

## 🧠 Spot the Architecture Flaw

A travel platform builds a **Flight + Hotel + Rental Car** bundle checkout (`avg $2,200`) using event choreography over Kafka at **100 bundle attempts/second**:
1. `BookingAPI` creates `booking_99 (PENDING)` and emits `BookingInitiated`.
2. Listening to `BookingInitiated`, `PaymentService` immediately **captures** `$2,200` on the traveler's credit card (`CapturePayment`) *"to guarantee serious buyers first,"* then emits `PaymentCaptured`.
3. Two consumers trigger in parallel off `PaymentCaptured`:
   - `EmailService` immediately emails a PDF `"Confirmed Non-Refundable Itinerary #99"` to the customer.
   - `AirlineAdapter`, `HotelAdapter`, and `CarAdapter` call external GDS partner APIs concurrently.
4. During summer peak, `HotelAdapter` fails **6% of the time** (`RoomSoldOut`), and `AirlineAdapter` hits a **5-second HTTP timeout 1% of the time**. When `HotelAdapter` gets `RoomSoldOut`, it makes a single synchronous `POST http://payment-service/refund` call inside its `catch` block and commits its Kafka offset.

Trace **four major financial and operational failures** happening in production right now—including the exact dollar fee burn per hour—and design the clean Saga step sequence.

<details>
<summary>Check your reasoning</summary>

1. **`$13,800+/hour` Unrecoverable PSP Fee Burn (Capturing Money Before High-Failure Inventory Holds!)**:
   - At 100 attempts/s (`360,000/hour` peak or even at `3,600/hour` sustained), capturing `$2,200` *before* checking hotel inventory that fails **6% of the time** forces a `$2,200` refund on 6% of all checkouts!
   - At ~2.9% unreturned PSP processing fees (`~$63.80` lost per failed `$2,200` capture-and-refund), 6 failures/second burns **$382.80 every single second (`$1.37M/hour` at 100 RPS, or `$13,780/hour` even at 1 RPS)** in pure fee leakage while locking travelers' credit limits for 5–7 business days!
2. **Premature Irreversible Side Effect (`EmailService`)**:
   - Triggering `"Confirmed Itinerary"` emails off `PaymentCaptured`—*before* Flight, Hotel, or Car APIs even run—sends confirmed trip PDFs to 7%+ of customers whose hotel or flight failed!
3. **Orphaned Airline & Car Bookings + Single-Attempt Refund Drop**:
   - Because `Airline`, `Hotel`, and `Car` run in parallel without an orchestrator, when `Hotel` fails (`RoomSoldOut`), **nothing cancels the `Airline` PNR and `Car` reservation that succeeded in parallel** (leaving the company liable to the airline for unflown seats)! Worse, if `POST /payment-service/refund` fails once during a pod deploy, `HotelAdapter` commits its Kafka offset anyway—leaving the customer charged `$2,200` with no hotel!
4. **Unhandled 1% Ambiguous Airline Timeout**:
   - A 5-second timeout on `AirlineAdapter` leaves an unknown PNR potentially ticketed at the GDS without reconciliation.
5. **The Fix (Orchestrated Saga)**:
   - **Pre-Pivot Compensatable Holds**: (1) Place temporary partner holds on Hotel room, Airline PNR, and Car (`10m TTL`), (2) Place `$2,200` Card **Authorization Hold** (`capture = false`). If any hold fails, LIFO-compensate with durable retried `VoidAuth` + `ReleaseHold` (zero PSP refund fees!).
   - **Pivot Step**: Confirm/Ticket partner holds (resolving any 5s timeout via partner idempotency lookup before aborting) and **Capture** the `$2,200` card authorization.
   - **Post-Pivot Irreversible**: Only *after* Pivot completion, emit `BookingConfirmed` to send the PDF itinerary email!

</details>
