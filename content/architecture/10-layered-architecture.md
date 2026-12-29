---
title: "Layered architecture"
description: "Separate transport rules from business rules."
section: "Architecture patterns"
tags: ["architecture patterns", "controller", "use case", "domain", "repository"]
---

# Layered architecture

Consider an apparel retailer with a strict return policy: items tagged *Final Sale* are never refundable, holiday electronics must be returned within 14 calendar days of carrier delivery, and no order line item can ever be refunded above its original net paid cents. On the public website, everything works reliably because a founding engineer coded those three `if` statements directly inside the REST HTTP controller (`POST /api/v1/returns`).

Six months later, B2B wholesale partners get an SFTP/S3 CSV nightly batch return importer, and customer support gets an internal GraphQL admin console. Because the business policy was trapped inside an HTTP controller function tied to `HttpServletRequest` / `express.Request`, two other developers copy-paste the SQL `INSERT INTO refunds` logic into the CSV cron runner and the GraphQL resolver—forgetting the *Final Sale* check in the CSV importer and omitting row-version concurrency checks in the admin console. Within one quarter, `$180,000` leaks out through prohibited bulk partner returns and double-clicked support refunds. **Layered architecture** eliminates policy drift by separating **how bytes arrive** from **what business rules allow** and **how state persists under concurrency**.

::request-flow{notes="Parse the HTTP input into a transport-independent command.|Coordinate the return request across storage and policy.|Check whether this purchase is eligible for a return.|Persist the decision and enforce uniqueness under concurrency." actions="Parse,Apply,Save,Reject" fork="2" branch="Validation error" reason="Reject before persistence" steps="Controller/Use case/Domain/Repository"}
::

::mask-matrix{title="What each layer may touch" columns="Raw SQL, HTTP types, Domain policy, Time source" rows="Transport,bad;zero SQL at the edge,good;protocol parsing home,bad;business rules banned,idle|Use case,bad;flows through Repository only,bad;no net-http or servlet types,good;orchestrates Domain policy,good;passes explicit now|Domain,bad;zero drivers or SQL,bad;zero HTTP frameworks,good;owns business invariants,bad;zero time.Now calls|Repository,good;prepared statements home,bad;no status codes here,good;imports Domain aggregates,idle"}
::

<details>
<summary>Check your reasoning: If the Domain layer already verifies that `lineItem.isReturned == false`, should the Repository's database table still enforce a `UNIQUE` constraint?</summary>

**Yes—every single time.** Application memory inside one pod cannot see concurrent uncommitted memory inside nineteen sibling pods! Under PostgreSQL's default `READ COMMITTED` isolation, two simultaneous requests arriving `1 ms` apart *both* hydrate `isReturned == false` from the database, *both* pass the Domain layer's pure invariant check, and *both* call `Repository.Save()`. Only a hard database constraint (`UNIQUE (order_line_id)` on `returns` or an optimistic `WHERE version = $expected_version` update) stops the Time-of-Check to Time-of-Use (TOCTOU) race atomically at commit time.

</details>

## Production Topology & Component Wiring

Layered architecture defines a **strictly downward, acyclic dependency flow** (`Transport → Use Case → Domain ← Repository Interface`, implemented by `SQL Repository` at the infrastructure layer) shared identically across every entry point in production:

1. **Layer 1: Transport / Edge Layer (REST Controller, GraphQL Resolver, CSV Batch Worker)**
   - **Wiring**: Cloudflare → Envoy Proxy → HTTP Controller (`api-pods`) *or* S3 → SQS → Batch Consumer (`worker-pods`).
   - **Exact Job**: Authenticate caller identity (JWT / mTLS / IAM), enforce wire-level syntax and bounds (`Content-Length <= 64 KB`, valid UUID syntax, integer `qty > 0`, integer minor currency units), and translate protocol payloads into a plain, transport-agnostic `RequestReturnCommand`.
   - **Hard Rule**: Zero SQL queries, zero PgBouncer connections checked out, and zero business eligibility rules (`14-day window` does *not* live here!). Invalid JSON fails in `0.15 ms` pure CPU at the edge.
2. **Layer 2: Application / Use-Case Layer (`RequestReturnUseCase`)**
   - **Wiring**: The **single mandatory funnel** invoked by Web REST, Mobile BFF, Admin GraphQL, and Nightly CSV Batch alike.
   - **Exact Job**: Orchestrates the unit of work—attaches a bounded context deadline (`2,500 ms`), checks out a transaction handle via **PgBouncer (`transaction` mode)**, asks the Repository to hydrate the `Order` domain aggregate, passes explicit inputs (including current UTC timestamp `now`) into Domain methods, writes state + outbox events back through the Repository, and commits or rolls back cleanly.
3. **Layer 3: Domain Layer (`Order`, `OrderLine`, `ReturnPolicy` — Pure In-Memory Core)**
   - **Wiring**: Pure CPU + RAM inside the application process; imports **zero** HTTP frameworks, **zero** SQL/ORM drivers, **zero** Redis/Kafka SDKs, and **zero** system clocks.
   - **Exact Job**: Protects business invariants (`ErrFinalSaleItem`, `ErrReturnWindowExpired`, `ErrRefundExceedsPaidAmount`). State fields on `Order` are private; callers cannot call `order.status = "RETURNED"`—they can only invoke `order.ApproveReturn(lineID, qty, evaluatedAtUTC, policy)` which either returns a valid `ReturnApproved` domain transition or a typed domain rejection before touching write locks.
4. **Layer 4: Persistence / Repository Layer (`PostgresOrderRepository` → PgBouncer → Primary PostgreSQL)**
   - **Wiring**: Maps pure Domain aggregates to parameterized SQL (`$1, $2` prepared statements over PgBouncer to Primary PostgreSQL + Sync Standby).
   - **Exact Job**: Hydrates aggregates eagerly in bounded queries (zero lazy-loading!) and enforces physical multi-node concurrency truth via `UNIQUE (order_line_id)`, `CHECK (refund_cents >= 0)`, and optimistic version increments (`UPDATE orders SET version = version + 1 WHERE id = $1 AND version = $2`), translating Postgres SQLSTATE `23505` (`unique_violation`) into `domain.ErrAlreadyReturned`.

### Dependency Direction Matrix

| Caller Layer | May Import / Call | Strictly Forbidden From Importing |
|---|---|---|
| **Transport (HTTP / CLI / Batch)** | Use Case input DTOs & interfaces | `Repository` implementations, SQL drivers, raw mutable Domain fields |
| **Use Case (Application)** | `Domain` aggregates/policies + `Repository` interfaces | `net/http`, Express/Spring Servlet types, GraphQL ASTs, raw SQL strings |
| **Domain (Business Core)** | Standard library value types (`int64`, `UUID`, `time.Time` values) | **Everything external**: ORMs, SQL, HTTP, Redis, Kafka, `os.Getenv`, `time.Now()` |
| **Repository (Persistence)** | `Domain` entities (to hydrate/persist) + SQL driver (`pgx` / JDBC) | HTTP status codes (`409`, `500`), JSON view formatting, business policy branches |

### End-to-End Request Trace Across All Four Entry Points

Notice how four radically different wire protocols converge onto the **exact same Use Case and Domain policy** without duplicating a single business rule:

1. **Customer Web Browser (`POST /api/v1/returns`)**: Envoy validates TLS → REST Controller verifies user session cookie, checks `order.buyer_id == session.user_id` ownership authorization, parses JSON `"refund_mode": "ORIGINAL_CARD"` into enum, and calls `RequestReturnUseCase.Execute(cmd)`.
2. **Mobile App BFF (`gRPC ReturnService/CreateReturn`)**: gRPC Handler unmarshals Protobuf binary frame, extracts mobile OAuth2 bearer subject, maps Protobuf fields into the identical `RequestReturnCommand`, and calls `RequestReturnUseCase.Execute(cmd)`.
3. **Customer Support Console (`GraphQL mutation issueReturn`)**: GraphQL Resolver verifies staff RBAC role (`support:returns:approve`), attaches `actor_staff_id` audit metadata to `RequestReturnCommand`, and calls `RequestReturnUseCase.Execute(cmd)`.
4. **Wholesale Partner Batch (`s3://partner-drops/returns_20261227.csv`)**: Batch Worker streams CSV line-by-line in constant `32 MB` memory, parses each row into `RequestReturnCommand`, and invokes `RequestReturnUseCase.Execute(cmd)` inside bounded per-row transactions (`10 ms` each), writing row-level outcomes (`APPROVED` or `ErrFinalSaleItem`) to a partner reconciliation report!

### Testing Pyramid by Layer (Speed vs Fidelity)

| Layer Under Test | Test Harness & Dependencies | Execution Speed | Exact Bugs Caught |
|---|---|---|---|
| **Layer 3: Domain Core** | Pure in-memory unit tests (`0` mocks, `0` I/O) | **`10,000` tests in `180 ms`** | Leap-year 14-day window boundaries, partial bundle discount proration, penny rounding, final-sale edge cases. |
| **Layer 2: Use Case** | Fake in-memory Repository + deterministic fake clock | **`1,000` tests in `90 ms`** | Transaction rollback on error, outbox event emission pairing, idempotency replay short-circuiting. |
| **Layer 4: Repository** | Real PostgreSQL 17 via Testcontainers (`20` parallel goroutines) | **`150` tests in `2.5 s`** | Actual SQL syntax, `UNIQUE` constraint race handling (`23505`), optimistic version conflict detection, index `EXPLAIN` plans. |
| **Layer 1: Transport** | HTTP / gRPC wire tests against fake Use Case | **`200` tests in `300 ms`** | HTTP `400`/`401`/`409`/`422` status mapping, max payload size rejection, malformed JSON error envelopes. |

## Technology Choices & Critical Parameters

Clean code layers collapse in production when ORM session scopes, batch transaction sizes, or timeout budgets leak across boundaries:

| Layer & Technology | Critical Parameter | Production Setting | What Happens at the Limit / Why It Matters |
|---|---|---|---|
| **1. Transport (Envoy / Router)** | `max_request_bytes` & JSON depth | `64 KB` max body, JSON depth `<= 16` | Drops abusive payloads before Use Case memory allocation or DB pool checkout (`0 DB IOPS`). |
| **1. Transport (Spring / ORM)** | `spring.jpa.open-in-view` (OSIV) | **`false`** (Note: Spring defaults to `true`!) | Default `true` holds the JDBC/PgBouncer connection open while streaming JSON over slow mobile cellular sockets (`250+ ms`), starving the entire DB pool! |
| **2. Use Case (Unit of Work)** | Context Deadline & Batch Chunking | `2500ms` per HTTP tx; `100` items/tx in batch CLI | Prevents a 50,000-row CSV job from opening one 3-minute Postgres transaction that blocks MVCC autovacuum and exhausts lock tables. |
| **3. Domain Layer (CI Linter)** | Import Firewall (`ArchUnit` / `depguard`) | `0` I/O or framework imports allowed in `domain/` | Keeps 15,000+ complex business-rule unit tests running in `< 250 ms` total with zero flaky mocks or Docker containers. |
| **4. Repository (PgBouncer)** | `pool_mode` + `max_prepared_statements` | `transaction` mode, `max_prepared_statements = 200` | Reuses parsed PostgreSQL execution plans across pooled connections safely, cutting Primary DB CPU by `25–35%` on high-QPS lookups. |
| **4. Repository (PostgreSQL)** | Concurrency Guard + Constraints | `UNIQUE`, `CHECK`, + `WHERE version = $expected` | Stops multi-pod TOCTOU double-refund attacks deterministically at the storage engine without serializing unrelated orders. |

## Capacity & Sizing Math

Separating early validation and pure domain rejection *above* database write transactions dramatically changes Primary database sizing. Model a post-holiday return spike combined with abusive bot retry traffic hitting **`2,500` incoming `POST /returns` RPS**:

### 1. Progressive Funnel Filtering Across Layers
- **Edge / Transport Layer (`2,500 RPS` enters)**:
  - `40%` (`1,000 RPS`) fail JWT auth, rate-limit tokens, or schema bounds (`qty: -5`, malformed UUID).
  - Rejected in **`0.15 ms` pure CPU** (`1,000 × 0.00015 s = 0.15` app vCPUs across the fleet; **`0` database queries**).
- **Use Case Hydrate + Domain Eligibility Layer (`1,500 RPS` enters)**:
  - Hydrates `Order` + `OrderLines` via single indexed PK query (`0.8 ms` read).
  - `875 RPS` (`35%` of total) are rejected in **`0.002 ms`** by pure Domain policy (*Final Sale* or `> 14 days` past delivery). Because rejection happens in memory *before* issuing any `INSERT`/`UPDATE`, **zero write WAL is generated, zero transaction IDs (XIDs) are burned, and zero row locks are acquired**!
- **Repository Commit Layer (`625 RPS` valid returns proceed)**:
  - Executes atomic `INSERT INTO returns` + `UPDATE order_lines` + `INSERT INTO outbox` + sync WAL commit in **`2.5 ms`**.

### 2. Primary PostgreSQL Backend Load Comparison
- **Naive Single-Layer "Push Everything into Fat Write SQL / Stored Trigger"**:
  - All `2,500 RPS` open write transactions (`4.5 ms` avg hold time including aborted trigger rollbacks that still allocate XIDs and dirty heap pages):
  - `2,500 RPS × 0.0045 s =` **`11.25` continuously saturated Postgres cores** + `2,500 XIDs/second` wraparound burn!
- **Clean 4-Layer Filtering**:
  - `(875 fast PK reads × 0.0008 s) + (625 valid commits × 0.0025 s) = 0.70 + 1.56 =` **`2.26` active Postgres backends** (`80%` lower Primary DB load, running effortlessly at `< 28%` CPU on a single `8-vCPU` `db.r7g.2xlarge`)!

### 3. Policy Drift Reduction Math
- With `E = 4` entry points (Web REST, iOS/Android BFF, Support GraphQL, Wholesale CSV Importer) and `R = 6` return invariants (window, final-sale, partial promo proration, bundle split, tax jurisdiction rounding, max restocking fee):
- *Logic in Transport Handlers*: `4 × 6 = 24` duplicated rule blocks (`6` separate edits across `4` code paths for every policy change).
- *Layered Architecture*: `4` thin protocol adapters → `1` Use Case → `6` centralized Domain rules (**`75%` reduction in critical policy surface area**).

### Layer-by-Layer Latency & Resource Cost Profile (`POST /returns`)

| Execution Stage | Time Spent | Memory Allocated | DB Connections Held | Outcome on Rejection |
|---|---|---|---|---|
| **1. Envoy + Transport Parse** | `0.15 ms` | `4 KB` request struct | `0` | Instant HTTP `400` / `401` / `429` |
| **2. Use Case Aggregate Hydrate** | `0.80 ms` | `12 KB` Domain aggregate | `1` (read pool / brief tx) | HTTP `404` if order missing |
| **3. Pure Domain Policy Check** | `0.002 ms` | `512 B` value result | `0` write locks | Clean HTTP `422` (`0` WAL written!) |
| **4. Repository Commit + Sync WAL** | `2.50 ms` | `2 KB` SQL bind params | `1` (`2.5 ms` on Primary) | Durable HTTP `201` + Outbox row |

## Failure Modes: What Happens When You Skip This

### 1. TOCTOU Double-Refund Exploit (Missing Repository Constraint)
- **Trigger**: An attacker uses a script to fire `20` multiplexed HTTP/2 `POST /api/returns` requests in the exact same sub-millisecond packet burst for a `$1,200` camera lens. The team put `if line.IsReturned() { return ErrDuplicate }` in the Domain layer, but omitted `UNIQUE (order_line_id)` in PostgreSQL assuming "the Domain layer already validates uniqueness."
- **Exact Cascade**: All `20` pods read the pre-commit MVCC snapshot where `returns` has `0` rows for that `order_line_id`. All `20` pass the Domain check simultaneously in memory, all `20` execute `INSERT INTO returns`, and all `20` commit cleanly—triggering `$24,000` (`20 × $1,200`) in automated card refunds on a single `$1,200` purchase!
- **Architectural Fix**: Pair every cross-request Domain invariant with an atomic Repository physical guard: `UNIQUE (order_line_id)` on `returns` plus `UPDATE orders SET version = version + 1 WHERE id = $1 AND version = $2` (optimistic locking), translating unique/version conflicts cleanly into `ErrAlreadyReturned`.

### 2. ORM Lazy-Loading Leakage into the Controller (`N+1` Connection Collapse)
- **Trigger**: `PostgresOrderRepository` returns a live ORM entity with lazy-loaded `.Lines` and `.Line.ReturnStatus` proxies all the way up to `OrderHttpController`'s JSON serializer (`open-in-view = true`).
- **Exact Cascade**: Fetching a merchant's 50-order list page (`6` lines per order) silently executes `1` order query + `50` line-item queries + `300` return-status queries = **`351` sequential SQL round-trips per single HTTP `GET`** *inside the Controller's JSON encoder*! At `0.8 ms` per query, p50 latency hits **`281 ms`**, and just `150` concurrent page loads generate **`52,650 QPS`**, saturating PgBouncer and crashing checkout.
- **Architectural Fix**: Disable ORM lazy loading globally. Inside `Repository`, fetch required relations explicitly in `1` or `2` batched `WHERE order_id = ANY($1)` queries, construct pure detached Domain objects, and return a flat, immutable Response DTO from the Use Case to the Controller.

### 3. Anemic Domain Model Bypassed by a New CLI / Batch Entry Point
- **Trigger**: Domain classes are written as passive structs with public mutable fields (`order.Status = "REFUNDED"`), while business rules sit scattered across `ReturnValidationHelper` called by the REST Controller. Six months later, an engineer writes a CLI tool for bulk warehouse returns that calls `OrderRepository.Save(order)` directly.
- **Exact Cascade**: A warehouse scan batch containing `8,500` non-refundable clearance items mutates `Status = "REFUNDED"` directly and saves to PostgreSQL—bypassing every business check with zero compiler warnings and zero database errors.
- **Architectural Fix**: Encapsulate state transitions inside rich Domain methods (unexported/private fields on `Order`, mutated exclusively through `order.RequestReturn(...)`), and enforce lint rules forbidding `cmd/` or `transport/` packages from importing `repository/` concrete types directly.

### 4. Wrapping 50,000 Use-Case Calls in One Giant Batch Transaction
- **Trigger**: The wholesale CSV importer invokes `RequestReturnUseCase`, but a well-meaning developer opens an outer `BEGIN` transaction across the entire 50,000-row CSV file (`110 seconds` runtime) so "the whole CSV succeeds or rolls back together."
- **Exact Cascade**: That single 110-second open transaction pins PostgreSQL's global `xmin` snapshot horizon (halting dead-tuple cleanup on hot `orders` indexes), accumulates `150,000+` row locks in shared memory (exhausting `max_locks_per_transaction`), and blocks live web shoppers attempting to modify any overlapping order or customer summary row.
- **Architectural Fix**: Scope database transactions strictly inside **each single aggregate Use Case execution** (`< 10 ms` per order) or bounded micro-chunks of `50` independent items, tracking per-row CSV processing status (`SUCCEEDED` / `REJECTED_FINAL_SALE`) in a `batch_import_rows` table so partial business rejections are reported cleanly without long-lived database locks.

## 💡 Tips & Tricks

- **Keep It to 4 Layers**: Resist "Enterprise Lasagna" (`Controller → Facade → Delegate → Manager → Service → DAO → ORM`). Four crisp boundaries—**Transport, Use Case, Domain, Repository**—deliver complete testability and transport independence without pointless field-copying boilerplate.
- **Functional Core, Imperative Shell**: Structure every Use Case in three distinct beats: **(1) Imperative Read** (Repository fetches current aggregate state in one round-trip), **(2) Functional Core** (pure deterministic Domain method computes new state + domain events with zero I/O), **(3) Imperative Write** (Repository saves state + outbox atomically in one commit).
- **Integer Money at the Edge**: Convert decimal currency strings (`"49.95"`) into **`int64` minor units (`4995` cents) + currency enum (`USD`)** immediately inside Layer 1 (Transport) before constructing the Command. Never let `float64` enter the Domain layer where `0.1 + 0.2 != 0.3` causes penny-drift audit failures.
- **Error Translation Hygiene**: Map low-level storage errors (`sql.ErrNoRows`, SQLSTATE `23505` unique violation, SQLSTATE `40001` serialization failure) inside the **Repository** into domain-level outcomes (`ErrOrderNotFound`, `ErrDuplicateReturn`, `ErrConcurrentModification`), and map domain errors into HTTP status codes (`404`, `409`, `422`) exclusively in the **Transport Controller**.
- **Read Bypass (Pragmatic CQRS)**: Do *not* force read-only paginated list screens (`GET /returns?status=PENDING&limit=50`) to hydrate 50 heavy Domain aggregates when zero business rules are being mutated! Let pure read queries execute a lightweight read-projection query interface directly ([CQRS and read models](/architecture/13-cqrs-and-read-models)).
- **Operations**: Emit structured metrics tagged by **domain rejection reason** (`return_decisions_total{outcome="rejected",reason="window_expired"}`) inside the Use Case layer—so a sudden jump from `5%` rejections to `90%` rejections after a carrier webhook change pages product/ops immediately, even though every HTTP status code is a "healthy" `422`!

## ⚠️ Edge Cases & Gotchas

- **Spring `open-in-view` Default Trap**: Spring Boot logs a quiet startup warning (`spring.jpa.open-in-view is enabled by default`) that 90% of teams ignore until peak mobile traffic pins all HikariCP connections during slow JSON socket writes. Explicitly set `spring.jpa.open-in-view: false` in every production service!
- **Hidden System Clock Nondeterminism**: Calling `DateTime.UtcNow` / `time.Now()` inside `Domain` methods makes midnight boundary tests (`13 days, 23 hours, 59 minutes, 59.999 seconds`) randomly fail in CI and makes historical event replay impossible. Inject `now time.Time` as an explicit parameter on Use Case / Domain calls.
- **Leaking HTTP Context Cancellation Mid-Commit**: If an impatient mobile user closes their browser tab `1 ms` *after* your Use Case issues `COMMIT`, Go/Node context cancellation tied directly to the HTTP socket can abort post-commit audit logging or return a misleading client error while the refund actually committed. Use idempotency keys on every mutation so retries see the committed outcome cleanly.
- **Cross-Aggregate Mega-Transactions**: Mutating `Order`, `CustomerLoyaltyTier`, and `WarehouseRestockBin` aggregates inside one giant Use Case transaction creates hot lock coupling across unrelated tables. Mutate **one authoritative aggregate (`Order`) + one outbox row** per Use Case transaction, and update secondary aggregates asynchronously ([Event-driven architecture](/architecture/12-event-driven-architecture)).
- **Validation Duplication Confusion**: Teams often ask *"Where does validation go?"* Split it cleanly into two distinct categories: **Syntactic/Structural Validation** (`email` format, `qty > 0`, max string length `255`) belongs at **Layer 1 (Transport)**; **Contextual Business Invariants** (`qty <= purchased_qty - already_returned_qty`, `item.category != FINAL_SALE`) belong strictly in **Layer 3 (Domain)**.
- **Authorization Blind Spots Across Transports**: Checking `order.BuyerID == caller.UserID` only inside the Web REST Controller leaves the GraphQL or gRPC adapter wide open to Insecure Direct Object Reference (IDOR) attacks if a new transport adapter forgets that check! Pass `ActorPrincipal` (user ID + roles) into the **Use Case** so authorization policy executes consistently across every transport.
- **Database Trigger Split-Brain**: Burying half of your return fee math inside PostgreSQL `BEFORE INSERT` PL/pgSQL triggers and the other half inside Domain classes makes pure Domain unit tests lie and breaks application-level audit events. Keep business policy 100% in the Domain layer and use database features strictly for structural integrity (`UNIQUE`, `FOREIGN KEY`, `CHECK`).

## 🧠 Spot the Architecture Flaw

A retail engineering team deploys a 4-layer Spring Boot application across **15 Kubernetes pods**, each configured with HikariCP `maximum-pool-size = 10` (`150` maximum database connections across the fleet) connected to PostgreSQL. Inside `GetOrderHistoryUseCase`, the Repository executes an indexed SQL query that completes in **`3.0 ms`**.

However, the team left Spring Boot's default `spring.jpa.open-in-view = true` enabled, and the REST Controller streams a `180 KB` JSON response directly to mobile app shoppers without an NGINX buffering reverse proxy in front. During evening commuter hours on congested cellular networks, flushing `180 KB` over mobile TCP connections takes **`250 ms`** on average.

At what exact mobile request rate (`RPS`) do all 15 pods hit 100% database connection pool exhaustion and start throwing HTTP 500 `Connection is not available, request timed out`, even though PostgreSQL spends only `3.0 ms` per query?

<details>
<summary>Check your reasoning</summary>

1. **The Leaked Connection Hold-Time Math**:
   - With `spring.jpa.open-in-view = true`, the database connection is **not** returned to HikariCP when `GetOrderHistoryUseCase` finishes its `3.0 ms` query! Instead, the session (and physical JDBC connection) stays checked out across the entire Controller JSON serialization and mobile TCP socket flush:
   - Actual connection hold time `W = 3.0 ms + 250.0 ms =` **`253.0 ms` (`0.253 seconds`)**—an **`84.3×` inflation** of database resource occupancy!
2. **Exact Collapse Threshold (Little's Law: `RPS_max = Connections / W`)**:
   - Fleet connection ceiling: `15 pods × 10 connections = 150 concurrent connections`.
   - `RPS_max = 150 / 0.253 s =` **`592.9 RPS`**!
   - Above `~593 RPS`, 100% of HikariCP slots sit blocked waiting on cellular radio ACKs, rejecting every new request with `SQLTransientConnectionException` after `connectionTimeout`, while PostgreSQL CPU sits nearly idle (`593 × 0.003 s = 1.78 active DB cores`)!
3. **The Two-Part Architectural Fix**:
   - Set **`spring.jpa.open-in-view = false`** so the Repository/Use Case releases the JDBC connection back to the pool at `3.0 ms`—instantly lifting the theoretical connection pool ceiling on the exact same 150 connections from `593 RPS` to **`150 / 0.003 s = 50,000 RPS` (`84×` improvement)**!
   - Place **NGINX / Envoy with response buffering enabled** (`proxy_buffering on`, `proxy_buffer_size` / `proxy_buffers` >= `256 KB`) in front of the app pods so pods flush `180 KB` into local proxy RAM over loopback/VPC in `< 0.4 ms` and free the app thread immediately while Envoy trickles bytes to slow 3G/4G clients.

</details>
