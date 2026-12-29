---
title: "Modular monolith vs distributed monolith"
description: "Keep ownership clear without forced network calls."
section: "Architecture patterns"
tags: ["architecture patterns", "checkout", "inventory interface", "inventory module", "stock table"]
---

# Modular monolith vs distributed monolith

💡 **In plain English**: A distributed monolith has microservice-looking deployments but microsecond-scale synchronous RPC chains — so you pay the network tax for zero decoupling. A modular monolith keeps tight in-process calls but enforces hard module boundaries through build rules and DB permissions — extracting a service later is a config flip instead of a rewrite.

Picture an analytics engineer who needs real-time stock numbers for an executive report—and takes a shortcut by writing SQL inside Reporting that joins `inventory.stock_items` directly with `checkout.orders`, plus an internal admin button that mutates `stock_items.available_qty` directly. Six months later, the Inventory team splits stock by warehouse zone and renames `available_qty`. Checkout crashes in production, executive revenue dashboards double-count every multi-warehouse SKU, and three teams spend 48 hours rolling back deployments together.

### The mental model: boundaries before network

Burned by shared-table chaos, leadership mandates splitting every team into its own microservice. Six months after *that*, a single customer checkout fires a synchronous chain of seven HTTP/gRPC calls across `Cart`, `Pricing`, `Promotions`, `Inventory`, `Tax`, `Loyalty`, and `Orders`—and changing a discount field still forces four teams to coordinate a Tuesday midnight lockstep release.

They escaped a messy monolith only to build something far worse: a **distributed monolith**—all the logical coupling of one tangled codebase multiplied by serialization CPU tax, tail-latency amplification, and partial network outages.

A **modular monolith** fixes boundaries first: strict domain encapsulation, isolated database schemas per module, and zero-network in-process contracts inside one fast deployable binary.

::request-flow{notes="Ask for a reservation using a product ID and quantity.|Expose a business operation instead of raw table access.|Enforce stock rules inside the owning module.|Restrict writes so other modules cannot bypass the rule." actions="Reserve,Call,Update,Read" fork="1" branch="Report view" reason="Use a separate read model" steps="Checkout/Inventory interface/Inventory module/Stock table"}
::

::mask-matrix{title="Diagnostic signals: modular monolith vs distributed monolith" columns="Modular monolith, Distributed monolith" rows="Add an inventory field, good;compiled in 1 atomic PR, bad;3 coordinated PRs + deploy ordering|Single request call graph, good;1 ingress + in-memory calls, bad;5-12 serial RPC hops|Database table access, good;exclusive schema + role per module, bad;secret shared tables|Slow reporting load, good;PgBouncer bulkheads isolate it, bad;threads pinned across 5 services"}
::

<details>
<summary>Check your reasoning: Did moving every database table into its own separate network service eliminate coupling?</summary>

No. Putting an HTTP or gRPC socket between two coupled components does not create independence. If `CheckoutService` still blocks synchronously on `InventoryService`, `PricingService`, and `TaxService` to answer one request, and a schema or contract tweak requires coordinated deployments across repositories, coupling remains identical while availability drops and p99 latency multiplies `10–40×`.

</details>

## Production Topology & Component Wiring

To see why a modular monolith outperforms a premature microservice split, trace how code boundaries, database permissions, and reporting read paths are wired in production:

1. **Ingress & Single Binary Fleet (Modular Monolith)**
   - **Client → Cloudflare → Envoy L7 Proxy → Stateless App Fleet (10–24 Pods across 3 AZs)**.
   - Every pod runs a single compiled binary organized into strict top-level domain modules: `checkout`, `inventory`, `pricing`, `billing`, and `reporting`.
   - **Compile-Time Architecture Firewall**: Linter and build rules (Go `internal/` packages, Rust workspace crate visibility, Java ArchUnit, or Bazel `visibility`) physically block `checkout` from importing `inventory/internal/*` or `inventory/repository/*`. Callers may *only* invoke `inventory/api.InventoryPort` passing immutable DTO value records.
2. **Physical Database Isolation Inside One Cluster**
   - **App Fleet → Module-Scoped PgBouncer Pools → Primary PostgreSQL Cluster (Isolated Schemas + Roles)**:
   - Instead of dumping 140 tables into `public.*`, PostgreSQL partitions ownership into dedicated schemas: `checkout_schema`, `inventory_schema`, `pricing_schema`, `billing_schema`.
   - **Database-Enforced Encapsulation**: Even inside the same OS process, `checkout` instantiates its repository using PgBouncer pool `pool_checkout` authenticated as Postgres role `role_checkout`—which has **zero SQL privileges** on `inventory_schema.*`! Any developer attempting a cross-module SQL `JOIN` fails immediately in local dev and CI with `ERROR: permission denied for schema inventory_schema`.
3. **In-Process Domain Coordination**
   - Synchronous domain collaboration (`Checkout` asking `Inventory` to reserve `[SKU-101: 2]`) happens via an in-memory interface call (`~50 nanoseconds`, zero JSON/Protobuf marshaling, zero Envoy sidecar traversal).
   - Asynchronous decoupling inside the monolith uses each module's own transactional outbox (`inventory_schema.outbox`) relayed to **Redis Streams / Kafka** or internal background workers so modules never hold cross-schema distributed locks.
4. **Read-Model Fork for Reporting & Analytics**
   - `Reporting` never touches `inventory_schema.stock_items` on the Primary DB. Instead, **Async Read Replicas** (or logical CDC projections into a `reporting_schema` read view / ClickHouse) expose versioned, read-only reporting views (`inventory_stock_v1_view`) with `statement_timeout = 15s` and isolated IOPS.

### Diagnostic Checklist: Modular Monolith vs Distributed Monolith

| Architectural Signal | Healthy Modular Monolith | Pathological Distributed Monolith |
|---|---|---|
| **Adding an internal field to Inventory** | Compiled & verified in 1 atomic PR; private to `inventory_schema` | Requires 3 coordinated PRs and strict deploy ordering across 3 repos |
| **Single user request call graph** | `1` network ingress + in-memory calls + `2–3` local PgBouncer queries | `5–12` serial cross-pod RPC hops through Envoy sidecars |
| **Database table access** | Exclusive schema + DB role per module; zero cross-schema `JOIN`s | Multiple microservices secretly reading/mutating the same RDS tables |
| **Partial service degradation** | PgBouncer pool bulkheads isolate slow reporting from checkout | 1 slow downstream pod pins worker threads across 5 upstream services |

### Module Contract & Schema Ownership Blueprint

To keep a single codebase modular as engineering headcount grows from 6 to 60 engineers, every domain module enforces a strict 4-part boundary contract:

1. **Public Port Interface (`inventory/api`)**: Exposes coarse-grained business operations (`ReserveItems`, `ConfirmAllocation`, `ReleaseHold`) accepting plain value structs with primitive scalars (`string`, `int64`, `UUID`). Zero internal structs, zero ORM tags, and zero SQL transaction pointers cross this wall.
2. **Private Domain & Persistence (`inventory/internal`)**: Compiler-enforced private visibility. Houses domain entities, state machines, and `PostgresInventoryRepository` bound exclusively to PgBouncer `pool_inventory` (`role_inventory`).
3. **Published Domain Events (`inventory/events`)**: Versioned, immutable fact structs (`StockDepleted.v1`, `ReplenishmentReceived.v1`) persisted to `inventory_schema.outbox` so sibling modules (`catalog`, `notifications`, `purchasing`) react asynchronously without `inventory` even importing their names!
4. **Dedicated Read Views (`inventory_schema.public_views`)**: If `reporting` needs bulk analytical visibility, `inventory` exposes a stable, read-only database view (replicated to the Reporting Read Replica) whose column contract is tested in CI—decoupling internal table refactorings from BI queries.

### When to Stay Modular Monolith vs When to Actually Split

| Operational Dimension | Stay in Modular Monolith | Extract to Separate Service |
|---|---|---|
| **Call Frequency & Coupling** | Chatty (`> 2` calls per request) or shared synchronous user flow | Coarse-grained async batch/stream or rare boundary crossing |
| **Hardware Profile** | Uniform stateless CPU/RAM web & SQL I/O workload | Asymmetric GPU inference, C++ media transcoding, or massive RAM graph |
| **Compliance / Blast Radius** | Standard application tenant data | Untrusted user code execution, third-party binary parsing, or PCI card vault |
| **Team Topology** | `1–8` squads committing to shared trunk with `< 8 min` CI builds | `10+` squads with genuinely independent domain lifecycles and zero shared releases |

## Technology Choices & Critical Parameters

Enforcing modularity without paying the distributed-systems tax relies on concrete build, pooler, and database parameters:

| Layer & Mechanism | Parameter / Configuration | Production Target | What Breaks at the Limit / Why It Matters |
|---|---|---|---|
| **CI Boundary Enforcement** | ArchUnit / `depguard` / Bazel visibility | Acyclic module DAG (`0` cross-internal imports) | Without automated CI failure, deadline pressure erodes module boundaries into direct repository imports within 3 months. |
| **PostgreSQL Roles** | Per-schema `REVOKE ALL` + `GRANT USAGE` | `1` Postgres role per domain module (`role_inventory`) | Makes hidden cross-module SQL joins technically impossible even if someone uses raw SQL strings. |
| **PgBouncer Bulkheads** | Per-module database pools | `pool_checkout = 35`, `pool_inventory = 35`, `pool_reporting = 10` | Caps `reporting` at 10 Postgres backends so an expensive dashboard query can never starve `checkout` or `inventory` writes. |
| **Distributed RPC Comparison** | Composite Serial Availability | `0.9995^1 = 99.95%` (Monolith) vs `0.9995^6 = 99.70%` (6 Sync Services) | 6 synchronous network dependencies burn **6× more downtime budget** (`129.6 min/mo` vs `21.6 min/mo`). |
| **RPC Retry Policy (If Split)** | Per-hop `max_retries` | `0` retries on internal tiers (`retries` at edge/idempotent leaf only) | `3` retries across `4` nested RPC layers creates `4^4 = 256×` retry amplification during a 1-second database hiccup. |
| **PostgreSQL Read Replica** | `max_standby_streaming_delay` | `30s` on Reporting Replica (`3s` on Customer Read Replica) | Lets analytical report queries finish on a dedicated reporting replica without delaying WAL replay on customer-facing replicas. |

## Capacity & Sizing Math

Let us quantify the latency, CPU, thread-memory, and cloud cost difference for a **500 peak RPS** checkout & cart-pricing workload spanning **5 domain modules** (`Auth`, `Cart`, `Pricing`, `Promotions`, `Inventory`):

### 1. Tail Latency & Serialization CPU Tax
- **Modular Monolith**:
  - `5` in-process module interface calls (`5 × 50 ns = 0.00025 ms`) + `3` intra-AZ PgBouncer SQL statements (`3 × 1.2 ms = 3.6 ms`) = **`3.6 ms` p50 / `11 ms` p99** total infrastructure time.
  - JSON serialized **once** at the external HTTP boundary (`4 KB` request / `6 KB` response).
- **6-Service Distributed Monolith (5 Serial Internal gRPC/HTTP Hops with mTLS Service Mesh)**:
  - Each internal hop pays: payload marshal → kernel socket → local Envoy proxy → cross-AZ wire (`0.8 ms`) → remote Envoy proxy → TLS decrypt → payload unmarshal → thread scheduler wakeup = **`3.5 ms` p50 / `15 ms` p99 per hop**.
  - `5 serial hops × 3.5 ms =` **`17.5 ms` pure network floor at p50**, and **`75+ ms` pure proxy/network overhead at p99** before running any SQL!
  - CPU wasted purely marshaling internal bytes + Envoy sidecar proxies: `~0.9 vCPU-ms` per hop × `5 hops × 500 RPS =` **`2.25` full vCPUs** burned 24/7 moving memory from one pod to another!

### 2. Thread & Memory Amplification Under Downstream Slowdown
- Suppose `Inventory` database queries slow from `1.2 ms` to **`400 ms`** during a heavy stock reconciliation batch.
- **In the Distributed Monolith**:
  - At `500 RPS × 0.400 s`, `200` concurrent user requests are in flight.
  - Because `Gateway` blocks waiting on `Cart`, which blocks waiting on `Pricing` → `Promotions` → `Inventory`, **`200 × 5 = 1,000` worker threads / HTTP2 streams + `1,000` Envoy proxy buffers** sit pinned simultaneously across 5 separate Kubernetes deployments!
- **In the Modular Monolith**:
  - Only **`200` single-process goroutines/threads** exist (`200 × 16 KB = 3.2 MB` stack RAM), and `pool_inventory`'s `35`-connection PgBouncer bulkhead isolates the slowdown completely while `Auth`, `Catalog`, and `Billing` pools keep responding in `2 ms`.

### 3. Monthly Cloud Footprint & Cross-AZ Bandwidth Cost
- **Internal Cross-AZ Data Transfer (Distributed Monolith)**:
  - `500 avg RPS × 5 hops × 8 KB round-trip payload × 66% cross-AZ probability × 2,592,000 s/month =` **`34.2 TB/month`** of East-West traffic. At AWS `$0.02/GB` bidirectional cross-AZ transfer, internal microservice chatter alone costs **`$684/month`**!
  - Total infra (6 × 3-pod HA fleets + 18 Envoy sidecars + 6 Multi-AZ RDS instances): **`~$7,600/month`**.
- **Modular Monolith Infra**:
  - `10` stateless `4-vCPU` app pods + `0` East-West RPC transfer + `1` larger Multi-AZ RDS cluster (`db.r7g.2xlarge` Primary + 2 Replicas) = **`~$2,050/month`** (**73% cheaper**, faster, and easier to debug).

### Quantitative Architecture Comparison (`500 Peak RPS`)

| Metric | Modular Monolith (`1` Binary, `5` Modules) | Distributed Monolith (`6` Sync Microservices) | Delta |
|---|---|---|---|
| **Median / p99 Infra Latency** | `3.6 ms` p50 / `11 ms` p99 | `17.5 ms` p50 / `85+ ms` p99 | **`7.7×` worse p99** |
| **Internal Network Calls** | `0` internal RPCs/s (`5` in-RAM calls) | `2,500` internal Envoy RPCs/s | **`+2.25 vCPUs` serialization tax** |
| **Pinned Threads During `400 ms` DB Lag** | `200` threads (`3.2 MB` stack) | `1,000` threads + `1,000` proxy streams | **`5×` thread exhaustion amplification** |
| **Composite SLA (`99.95%` per unit)** | `99.95%` (`21.6 min/mo` budget) | `99.70%` (`129.6 min/mo` budget) | **`6×` higher outage risk** |
| **Monthly Cloud Spend** | `~$2,050 / mo` | `~$7,600 / mo` (`$684` pure cross-AZ packets) | **`3.7×` higher infrastructure bill** |

## Failure Modes: What Happens When You Skip This

### 1. Direct Cross-Module Table Mutation ("Big Ball of Mud" Monolith)
- **Trigger**: An engineer in the Customer Support module bypasses `InventoryModule.ReleaseStock()` and executes a raw `UPDATE inventory.stock_items SET available = available + 1` when cancelling an order, unaware that `InventoryModule` maintains a `reserved_allocations` ledger and replenishment watermark triggers.
- **Exact Cascade**: `available` count drifts higher than physical warehouse shelf count (`phantom stock`). Over two months, 1,400 buyers purchase items that do not exist in the warehouse, forcing emergency order cancellations and SLA penalties.
- **Architectural Fix**: Isolate `inventory_schema` under `role_inventory` so Support's DB connection cannot execute `UPDATE` or `SELECT` on `inventory_schema.*`; force all mutations through `InventoryPort.ReleaseReservation(orderID)`.

### 2. Circular Synchronous RPC Deadlock (Distributed Monolith Freeze)
- **Trigger**: `OrderService` (configured with `max_workers = 64`) calls `PricingService` synchronously during checkout. A developer adds a VIP loyalty tier rule in `PricingService` that calls back into `OrderService` (`GET /orders/spend-total?buyer_id=X`) synchronously.
- **Exact Cascade**: A marketing push sends `70` concurrent checkouts in the same `50 ms` window. All `64` worker threads in `OrderService` block waiting on `PricingService`. `PricingService` fires `64` HTTP callbacks to `OrderService`, which wait in `OrderService`'s TCP accept queue forever because all `64` `OrderService` threads are blocked waiting for `PricingService`! **100% total cluster deadlock at 0% CPU** until timeouts drop every single checkout.
- **Architectural Fix**: Enforce an **acyclic module dependency graph (DAG)** (`checkout → pricing`, never `pricing → checkout`). Pass required buyer context (`lifetimeSpendCents` or `vipTier`) explicitly in the command DTO, or maintain a local event-projected read cache inside `pricing`.

### 3. Nested Retry Storm Turning a 1-Second Blip into a 3-Hour Outage
- **Trigger**: Four chained services (`API → Cart → Pricing → Inventory`) each use a standard corporate HTTP SDK wrapper defaulting to `timeout = 1500ms, max_retries = 3` (`4` total attempts per hop).
- **Exact Cascade**: Primary Postgres pauses `1.6 seconds` during an automated failover or I/O spike. `Pricing` times out and retries `Inventory` `4×`; `Cart` times out and retries `Pricing` `4×` (`16` calls); `API` times out and retries `Cart` `4×` (`64` calls); mobile client retries `API` `3×` (**`192` database hits per single buyer**!). At `200 user RPS`, `Inventory` gets slammed with **`38,400 RPS`**, preventing recovery even after the DB blip finishes.
- **Architectural Fix**: Keep synchronous domain composition in-process (zero network retries between internal functions). Whenever a real network call crosses service boundaries, **disable retries on all interior hops** and propagate a single shrinking deadline (`Grpc-Timeout` / context deadline) end to end.

### 4. Hidden Shared-Database Schema Break Across "Microservices"
- **Trigger**: `CheckoutService` and `ShippingService` live in separate Git repositories with separate CI pipelines, yet both connect to the exact same `orders` PostgreSQL database. `CheckoutService` deploys a migration splitting `shipping_address` JSONB into normalized `recipient_address_v2` columns and stops populating the old JSONB column for new orders.
- **Exact Cascade**: `ShippingService`'s code compiles cleanly and passes all its own mocked unit tests, but in production `shipping_address->>'postal_code'` evaluates to `NULL` for 100% of new orders, silently halting warehouse label printing for 9 hours.
- **Architectural Fix**: **One table, one owning deployable.** Never allow two independently deployed binaries to read or write the same physical tables. Share data across separate deployables strictly via versioned APIs or domain events (`OrderReadyToShip.v1`).

## 💡 Tips & Tricks

- **CI Governance**: Treat module dependency rules like syntax errors: configure ArchUnit (JVM), `depguard` / `internal` packages (Go), `tach` (Python), or `eslint-plugin-boundaries` (TS) on day one so architectural drift breaks PR checks automatically.
- **Extraction Readiness**: Design module public interfaces (`InventoryPort`) to accept and return **serializable value DTOs** (no pointers to mutable state, no database transaction objects passed across module interfaces, no closures). If you ever need to extract `Inventory` into a standalone microservice ([Microservices and extraction](/architecture/09-microservices-and-extraction)), you simply replace the in-memory `InventoryPort` implementation with a gRPC client adapter!
- **Observability**: Wrap module interface boundaries with lightweight in-memory Prometheus timers and counters (`module_calls_total{from="checkout",to="inventory"}`). Before anyone proposes extracting a microservice, inspect that metric: if `checkout` calls `inventory` `30 times` per single HTTP request, extracting it over the network will destroy your p99 latency unless you batch the interface first!
- **Bulkheading**: Even inside one PostgreSQL instance, separate PgBouncer pools per module (`pool_checkout`, `pool_reporting`) give you 90% of the fault isolation of separate RDS clusters at 20% of the cost.
- **Testing**: Test modules through their **public module interface** backed by real schema-scoped Testcontainers Postgres instances—giving you millisecond refactoring confidence while proving module boundaries actually hold everything callers need.
- **Latency**: Pass flat batch slices (`ReserveItems([]LineRequest)`) across module interfaces instead of calling single-item methods inside loops; even in-memory, batching lets the target module execute one `UNNEST` SQL statement instead of `N` round-trips to PgBouncer.

## ⚠️ Edge Cases & Gotchas

- **Cross-Module ACID Transaction Coupling**: If `CheckoutModule` opens a `BEGIN` transaction and passes that `tx` handle into `InventoryModule` and `LoyaltyModule`, those three modules remain transactionally coupled and **cannot** be split across separate Postgres roles/pools or future services. Coordinate cross-module state changes via explicit reservation states + local module outboxes ([Event-driven architecture](/architecture/12-event-driven-architecture)) unless single-tx atomicity is an explicit, conscious design trade-off.
- **ORM Entity Leakage**: Returning a live Hibernate/Prisma/GORM model across a module boundary lets the caller traverse foreign-key relations back into private tables or mutate tracked dirty fields that flush unexpectedly on commit. Always map to detached, immutable boundary records.
- **Shared In-Memory Cache Mutation**: Returning a reference to a slice/map/object cached in an in-process LRU cache lets a caller module sort or mutate elements in place—corrupting cached reads for all subsequent callers! Return defensive copies or immutable structs.
- **Redis Keyspace Tangling**: Teams isolate SQL schemas meticulously and then let three modules overwrite `redis.Set("lock:" + id)` in one shared Redis DB. Enforce module-prefixed Redis ACL users (`ACL SETUSER checkout_app on ~checkout:* +@all`).
- **Global Environment Config Coupling**: One giant `AppConfig` struct imported by all 8 modules forces every module test to mock 90 unrelated env vars. Give each module its own self-contained `inventory.Config` injected at `main()` wiring time.
- **Thread-Pool Starvation Inside One Process**: Even without network hops, if `ReportingModule` spawns 200 CPU-heavy PDF export goroutines/threads inside the shared monolith process, OS scheduler latency degrades `CheckoutModule` p99 response times. Cap background module concurrency via bounded worker semaphores.

## 🧠 Spot the Architecture Flaw

An engineering VP splits a monolith into **5 synchronous microservices** (`Gateway → Cart → Pricing → Inventory → Tax`) so five 4-person squads can deploy independently. On every `POST /cart/quote` request (`400 RPS` at peak), `Cart` iterates over an **8-item shopping basket** sequentially, making `1` HTTP call per item to `Pricing` (`2.0 ms`), `1` to `Inventory` (`2.0 ms`), and `1` to `Tax` (`3.0 ms`). Every service maintains `99.95%` individual uptime and uses an HTTP client with `timeout = 2.0s` and `max_retries = 2`.

Calculate:
1. The minimum serial latency added per `POST /cart/quote` call and total internal cluster RPCs/second.
2. What happens to `Cart` worker threads when `Tax` experiences a brownout where `20%` of packets drop silently.

<details>
<summary>Check your reasoning</summary>

1. **Serial Fan-Out & Latency Tax**:
   - Calls per user request: `8 items × 3 synchronous calls = 24 serial internal HTTP hops` (`25` total hops including `Gateway → Cart`).
   - Minimum baseline latency (even with zero queuing at p50): `8 × (2.0 + 2.0 + 3.0) =` **`56.0 ms` minimum serial floor**—and because p99 of a 24-hop chain hits the tail of 24 draws, p99 latency easily exceeds **`300–450 ms`**!
   - Internal cluster RPC storm: `400 user RPS × 25 =` **`10,000 internal HTTP requests/second`** (`25×` packet and sidecar CPU amplification!).
2. **Brownout Collapse Math**:
   - `Tax` normally receives `400 × 8 = 3,200 RPS`. When `20%` of `Tax` packets drop (`640 item calls/s`), each dropped call blocks a `Cart` worker thread for `2.0s`, then fires `2` retries (`+1,280 extra RPS`, of which `20%` *also* block for `2.0s`!).
   - Just the initial stalled calls pin **`640 calls/s × 2.0s = 1,280 concurrent Cart worker threads`** (over `1,600+` threads including stalled retries), instantly exhausting thread pools across `Cart` and `Gateway` so **100% of shopping carts go down** even though `80%` of `Tax` pods were healthy!
3. **The Architectural Fix**:
   - Merge chatty, synchronous calculation rules (`Cart`, `Pricing`, `Tax`) back into a **Modular Monolith** where 24 item-rule evaluations execute in memory in `< 0.4 ms` with zero network amplification.
   - For any boundary that truly must stay remote, **batch the contract** (`QuoteTaxBatch(items[8])` — turning `24` serial calls into `3` parallel batch calls completing in `max(2, 2, 3) = 3.0 ms`), and disable mid-tier retries.

</details>
