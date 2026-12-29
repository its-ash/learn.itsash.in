---
title: "Shopify and flash sales"
description: "Control admission before scarce checkout resources saturate."
section: "Case studies"
tags: ["case studies", "storefront", "admission queue", "checkout", "inventory"]
---

# Shopify and flash sales

At `09:59:58 AM`, a celebrity sneaker merchant hosted on a multi-tenant commerce platform is quietly serving `40 requests/second`. At `10:00:00.050 AM`, a push notification drops to 12 million followers announcing **3,000 pairs** of limited-edition shoes—and within 250 milliseconds, **250,000 human shoppers and 1.2 million automated scalper bots** hammer the `"Checkout"` endpoint simultaneously.

Unlike gradual Black Friday shopping ramps where Kubernetes Horizontal Pod Autoscalers have 12 minutes to boot fresh VMs and warm runtime caches, a flash sale is a **vertical step-function cliff**: arrival load jumps `30,000×` inside a quarter-second—orders of magnitude faster than any cloud compute node, container image pull, or database replica can spin up.

If all 1.45 million requests pour unobstructed through your load balancer into the application fleet:
- Every web worker opens a database transaction fighting over one hot SQL row (`UPDATE inventory SET qty = qty - 1 WHERE sku_id = 77 AND qty > 0`), locking InnoDB or PostgreSQL row mutexes into multi-second wait convoys.
- Application thread pools and PgBouncer/ProxySQL connection pools hit 100% exhaustion in under 400 milliseconds.
- Frustrated shoppers mash browser refresh (`F5`) while mobile clients auto-retry timed-out POSTs, multiplying traffic 4× in a self-inflicted retry storm.
- Worst of all, **5,000 completely unrelated merchants sharing that multi-tenant database pod** (a neighborhood florist, a bookstore, a medical supplier) suffer a total checkout blackout because one sneaker drop consumed every shared socket and CPU thread.

A Principal Architect survives flash sales by **pushing admission control out of the application tier into scriptable Layer-7 edge proxies**, separating CDN-cached storefront browsing from stateful checkout mutations, metering buyers through a **cryptographically signed virtual waiting room** paced strictly to downstream database write throughput, isolating tenants inside cell-based pods with per-shop fairness caps, and short-circuiting hopeless queues at the edge the millisecond stock runs dry.

[Read the published Shopify engineering account](https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-ii)

### Quick Thought Experiment

Suppose your programmable OpenResty edge proxy places 80,000 buyers into an ordered virtual waiting room and releases exactly 1,000 buyers/second into checkout. Does receiving Waiting Room Ticket `#1,400` for a 3,000-unit sneaker drop guarantee that Buyer `#1,400` will successfully purchase a shoe?

<details>
<summary>Check your reasoning</summary>

**No.** An admission queue controls **server request concurrency**, not **inventory ownership**. Buyers `#1` through `#1,399` ahead in line might purchase 2 or 3 pairs per order (exhausting all 3,000 pairs around Buyer `#1,150`), or popular variants (`US Size 10`) may already be 100% sold out while `Size 6` remains. Inventory is promised **only** when an admitted checkout request atomically acquires a time-bounded **stock reservation (`stock_hold`)** for that exact SKU variant.

</details>

::request-flow{notes="Serve browsing traffic separately during the sale.|Admit buyers at the sustainable checkout rate.|Reject duplicate attempts under the same intent.|Reserve stock atomically before promising a sale." actions="Queue,Admit,Reserve,Wait" fork="2" branch="Waiting buyers" reason="Throttle admission" steps="Storefront/Admission queue/Checkout/Inventory"}
::

::mask-matrix{title="Flash-sale request routing by tier" columns="Edge tier (CDN + OpenResty), Origin checkout tier" rows="Storefront product pages,good;100% served from edge cache,good;~1 revalidation per second per colo|Normal merchants (99.98%),good;< 0.1 ms pass-through,idle|Sneaker-drop buyers (1.45M requests),warn;ticket cookie in < 0.4 ms + RAM waiting room,good;1000 admitted checkouts/s|Queue status polls,good;100k polls collapse to < 40 Redis GET-s,idle}"
::

## Production Topology & Component Wiring

### 1. Anycast CDN Storefront Shield & Bot Firewall
**Path**: Shopper Browser / Mobile App → Cloudflare Anycast Edge Cache + Bot Mitigation Layer.

- Product landing pages, hero images, variant pickers, and coarse `"In Stock / Sold Out"` JSON badges are served 100% from CDN edge memory (`Cache-Control: public, s-maxage=1, stale-while-revalidate=30`). Even if 2 million fans refresh the product page every second, origin application servers see ~1 background revalidation request per second per edge colocation.
- Headless scalper bots hammering `/cart/add` or `/checkout` hit TLS fingerprint (`JA4`) analysis, behavioral velocity caps, and cryptographic proof-of-work challenges at the CDN perimeter—shedding 90%+ of synthetic bot traffic before packets ever reach origin load balancers.

### 2. Scriptable Layer-7 Admission Proxy & Stateless Waiting Room
**Path**: CDN Edge → OpenResty (`NGINX + LuaJIT`) / Envoy Wasm Filter + Dedicated Queue Redis Cluster.

- Every `/checkout` request traverses the scriptable OpenResty L7 proxy tier **before** allocating an upstream Ruby, Go, or Node application worker.
- Each OpenResty worker reads an in-process shared-memory dictionary (`lua_shared_dict`, synced asynchronously every **250 ms** from Redis) tracking per-shop checkout arrival velocity and active admission watermarks:
  - Normal merchants (`99.98%` of stores) pass straight through with `< 0.1 ms` overhead.
  - The instant `shop_id = 8812` exceeds its sustainable checkout threshold (`> 400 checkouts/s`), LuaJIT switches `shop_id = 8812` into **Queued Admission Mode** right inside NGINX.
- Un-admitted buyers receive an **HMAC-SHA256 signed Queue Ticket Cookie** (`ticket_uuid`, `shop_id`, `enqueue_seq` assigned via pipelined Redis `INCR`, `checkout_intent_hash`) in `< 0.4 ms` and render a lightweight static HTML/JSON Waiting Room served directly from OpenResty RAM—consuming **zero** upstream app workers!

### 3. Adaptive AIMD Checkout Pacing Controller
**Path**: Pacing Telemetry Loop → Queue Redis Watermark → OpenResty Pass Upgrade.

- A closed-loop pacing controller inspects the target pod's downstream health every `500 ms` (MySQL commit latency, ProxySQL/PgBouncer queue depth, active checkout worker count, and payment gateway response times) using an **AIMD (Additive-Increase / Multiplicative-Decrease)** control algorithm.
- It advances `shop:8812:admitted_watermark_seq` in Redis at the exact sustainable completion rate (for example, `1,000 checkouts/s`).
- When a queued browser polls `/queue/status` (evaluated 100% inside OpenResty's local `lua_shared_dict` without hitting Redis!), once `ticket.enqueue_seq <= admitted_watermark_seq`, OpenResty mints a single-use, short-TTL (`120s`) **Checkout Admission Pass** bound to `checkout_intent_hash` and proxies the buyer upstream into the Checkout App Fleet.

### 4. Cell-Isolated Pod Compute & Hot-SKU Stock Reservation Gate
**Path**: Pod Checkout Workers → Redis Lua Stock-Hold Gate + ProxySQL → Sharded MySQL Primary.

- Merchants are partitioned across shared-nothing **Pods** (isolated cells of app servers + Redis + MySQL primary/replicas) enforcing a hard **per-shop worker concurrency ceiling** (e.g., no single shop may occupy more than `18%` of a pod's worker pool, guaranteeing zero noisy-neighbor starvation for co-tenant florists or bakeries).
- Inside checkout, slamming one MySQL row with 1,000 concurrent `SELECT ... FOR UPDATE` locks creates InnoDB mutex convoys. Instead, an atomic **Redis Lua stock-reservation gate** (or micro-batched SQL group-commit ledger) verifies `available_qty >= requested_qty`, decrements stock, and creates a 3-minute expiring `hold_id` keyed by `idempotency_key` in `< 0.2 ms`—committing order records via ProxySQL without ever holding database locks across external Stripe/Adyen HTTP calls.

### 5. Instant Edge Sold-Out Short-Circuit
**Path**: Inventory Service → Queue Redis `sold_out` Flag → OpenResty Edge Termination.

- The millisecond `available_qty == 0` and all active payment holds convert to `SOLD` (zero expiring holds left to recycle), the inventory service sets `shop:8812:sold_out = 1` in Redis.
- Within `250 ms`, every OpenResty proxy node terminates all 75,000 remaining waiting-room sessions right at Layer 7 with an authoritative `"Sold Out"` screen—draining **zero** wasted requests through checkout workers or MySQL.

## Technology Choices & Critical Parameters

| Subsystem / Role | Production Technology | Alternatives Considered | Critical Operational Parameters & Limits |
| :--- | :--- | :--- | :--- |
| **L7 Admission & Waiting Room** | **OpenResty (NGINX + LuaJIT `lua_shared_dict`) / Envoy Wasm** | App-framework middleware (`Rack::Attack`, Express limiters) | `worker_connections = 65536`; `lua_shared_dict` caches watermark integers locally for `250 ms` so `100,000` queue-poll RPS collapse into `< 40` Redis `GET`s/s across the entire proxy fleet! |
| **Ticket State & Pass Redemption** | **Stateless HMAC-Signed Client Cookies + Redis Cluster `SET NX EX`** | PostgreSQL `queue_entries` table, Kafka consumer queue | Encoding `enqueue_seq` inside the **HMAC-signed cookie** uses `0 bytes` of Redis RAM per waiting buyer; Redis stores only redeemed single-use pass nonces (`~170 B` incl. 80 B Redis key overhead, `EX 180`). |
| **Multi-Tenant Pod Isolation** | **Shared-Nothing Pod Cells + Per-Shop Fair Concurrency Caps** | Single monolithic global database & worker pool | Per-shop inflight cap (`max_shop_workers = 180` out of `1,000` pod workers) leaves 82% of pod compute and DB sockets uncontended for co-tenant stores during surprise influencer drops. |
| **Waiting Room Poll Pacing** | **Server-Dictated Dynamic `poll_after_ms` + Uniform `±25%` Jitter** | Fixed client `setInterval(1000)` polling | Edge calculates `(enqueue_seq - watermark) / admit_rate`, returning `15s ± 3.5s` when 60s back in line and tightening to `2s ± 0.5s` near the front—cutting edge poll traffic `8×`. |
| **Hot-SKU Inventory Mutation** | **Redis Atomic Lua Hold Gate + Short-Hold MySQL Ledger (`ProxySQL`)** | Holding SQL `SELECT ... FOR UPDATE` across external PSP calls | Keep MySQL transaction hold time `< 5 ms` (`ProxySQL` transaction pooling); external 1,500 ms card-network calls run strictly outside DB connections. |

## Capacity & Sizing Math

Let's walk through the exact math for a high-heat sneaker drop: **3,000 pairs of inventory**, a **20-second cliff burst of 5,000 legitimate human checkout attempts/s** (after Cloudflare blocks 150,000 bot RPS at the CDN edge), feeding a checkout pipeline sustainably rated at **1,000 completions/s**:

| Pipeline Stage | Sizing Formula | Unbounded / Raw Peak | Provisioned Production Target |
| :--- | :--- | :--- | :--- |
| **Waiting Room Backlog** | `20 s × (5,000 arrive - 1,000 admit)` | `80,000` waiting (`80 s` full drain) | **`max_queue_depth = 12,000`** (`4×` 3,000 stock); instant edge Sold-Out cut |
| **Edge Status Polling** | `80,000 tabs / 5 s` (`250 ms` `lua_shared_dict` TTL) | `16,000 poll RPS` at edge | **10 OpenResty VMs (`8 vCPU`)** → collapses to **`40 Redis GETs/s`** total! |
| **Redis Pass Redemption RAM** | `10M global passes × (90 B + 80 B Redis overhead) × 1.35` | `17 MB` single sale; `2.30 GB` for 100 mega-sales | **2 Redis Nodes (`8 GB RAM`, Primary + AZ Replica)** (> 70% CoW headroom) |
| **Pod Workers & SQL Pool** | `L = 1,000/s × 0.150 s` app; `1,000/s × 0.006 s` SQL | `150` app workers; `6` active SQL sockets | **180-worker per-shop cap** (of `1,000` pod) + **50 ProxySQL sockets** (of `400`) |

1. **Waiting-Room Accumulation, Drain Time & Queue Cap Math**
   - Over the 20-second burst, `20 s × 5,000 attempts/s = 100,000` buyers arrive while `20 s × 1,000/s = 20,000` are admitted into checkout.
   - At `t = 20 s`, **80,000 buyers** sit safely inside the OpenResty waiting room (`80,000 / 1,000/s = 80 seconds` full drain time if un-capped).
   - Now look at physical inventory: **only 3,000 pairs exist!** Even at a 60% payment conversion rate (accounting for card declines and abandoned tabs), all 3,000 pairs are locked into active holds by the first `5,000` admitted buyers within **`5 seconds`**!
   - Capping `max_queue_depth = inventory × 4 = 12,000` immediately informs buyers `#12,001..#100,000` within milliseconds that demand exceeds stock—saving 88,000 fans from an 80-second pointless wait and cutting waiting-room polling load by 88%.

2. **OpenResty Edge & Redis Polling Shield Sizing**
   - Even if all `80,000` waiting browsers polled status every `5 seconds` (`80,000 / 5 = 16,000 poll RPS`), `10` OpenResty L7 nodes serve the 200-byte JSON watermark check straight out of in-process `lua_shared_dict` RAM (`1,600 RPS/node`, `< 4%` of one NGINX CPU core!).
   - Because each OpenResty node refreshes shop watermarks from Redis asynchronously `4 times/s`, Redis sees **`10 nodes × 4 = 40 GETs/s`** instead of `16,000 GETs/s`!

3. **Redis Memory Footprint (With Per-Key Allocator Overhead)**
   - Redeemed admission passes and idempotency keys for `20,000` admitted buyers (`90 B` payload + **`80 B` Redis `dictEntry`, `robj`, SDS key, and jemalloc overhead** = `170 B/key`) consume just `20,000 × 170 B = 3.4 MB`!
   - Scaling to **10 million simultaneously active passes** across 100 concurrent global flash sales requires `10,000,000 × 170 B × 1.35 fragmentation = 2.30 GB`—fitting comfortably inside **two `8 GB` Redis nodes** (Primary + AZ Replica) with > 70% Copy-on-Write snapshot fork headroom.

4. **Checkout App Worker & Database Connection Budget (Little's Law)**
   - Admitting `λ = 1,000 checkouts/s` where active server CPU/IO hold time (excluding client typing and async webhook settlement) is `W = 150 ms` demands `L = 1,000 × 0.150 = 150` concurrent app workers (safely inside the shop's `180-worker` cap out of `1,000` pod workers).
   - Because MySQL transactions execute only during fast `6 ms` local ledger commits (`1,000 TPS × 0.006 s = 6` active SQL connections!), a `50-connection` ProxySQL pool against `max_connections = 400` leaves 87%+ of database sockets free for co-tenant stores.

## Failure Modes: What Happens When You Skip This

### 1. Enforcing Rate Limits Inside Application Middleware Instead of Layer 7
- **Trigger**: Engineers install a Ruby, Python, or Node rate-limiting middleware inside their monolithic web app to return `HTTP 429` during flash sales.
- **Exact Cascade**: At `100,000 RPS`, parsing HTTP headers, instantiating framework request objects, and waiting on Redis sockets inside heavyweight app workers burns 100% of app CPU and worker threads just to emit `429 Too Many Requests`! NGINX upstream queues overflow, returning `502/504 Gateway Timeout` to admitted sneaker buyers and crashing all 5,000 co-tenant merchants on that pod.
- **Architectural Fix**: Execute queue admission, HMAC ticket issuance, and waiting-room polling inside **C / LuaJIT / Rust at Layer 7 (`OpenResty` / `Envoy`) or Cloudflare Workers**, ensuring un-admitted traffic allocates **zero** upstream application sockets.

### 2. Wrapping External Payment Gateway Calls Inside a Database Transaction
- **Trigger**: Checkout runs `BEGIN`, locks the sneaker inventory row (`SELECT ... FOR UPDATE`), calls Stripe or Adyen (`p99 = 1,800 ms` during high-volume drops), and runs `COMMIT`.
- **Exact Cascade**: Locking 1 SKU row for `1.8 seconds` physically caps maximum sales throughput on that sneaker to **`1 / 1.8 = 0.55 pairs sold per second`**! Simultaneously, `1,000 admitted buyers/s × 1.8 s = 1,800` blocked database connections blow through MySQL `max_connections = 400` in `220 milliseconds`, taking down the entire database shard.
- **Architectural Fix**: Decouple **Stock Hold** (`< 3 ms` atomic reservation with 3-minute TTL + immediate commit) from **External Payment Authorization** (executed completely outside DB connections with an idempotency key), followed by a `< 4 ms` order-confirmation commit.

### 3. Synchronized JS Countdown Auto-Submit & Fixed-Interval Poll Heartbeats
- **Trigger**: Storefront JavaScript runs a countdown timer to `10:00:00.000` that automatically fires `POST /checkout` across 300,000 open browser tabs simultaneously, and the waiting room returns a static `Retry-After: 5` header to every client.
- **Exact Cascade**: At `10:00:00.000`, 300,000 synchronized TLS handshakes and POSTs slam the edge within a 40-millisecond spike (overflowing Linux kernel `somaxconn` SYN queues), followed every `5.000 seconds` (`10:00:05`, `10:00:10`) by a synchronized 300,000-RPS metronome DDoS wave!
- **Architectural Fix**: Keep client HTTP/2/3 TLS connections pre-warmed via static asset preconnects, require explicit human click interaction after launch open (never timer auto-POST), and inject server-computed uniform `±25%` random jitter into every `poll_after_ms` waiting-room response.

### 4. Scalper Hold-Hoarding ("Denial of Inventory")
- **Trigger**: A bot operator rotates residential proxies to claim 3,000 admission passes, locks all 3,000 pairs of sneakers into 10-minute unpaid checkout holds within 4 seconds, tests resale prices on secondary markets, and lets 2,800 unpaid holds expire 10 minutes later.
- **Exact Cascade**: Real human fans arriving at `10:00:10` see `"Out of Stock"` and abandon the site permanently; when the 2,800 unpaid bot holds expire at `10:10:10`, the crowd is gone and the launch fails.
- **Architectural Fix**: Deduplicate queue tickets and stock holds across authenticated buyer ID, normalized shipping-address hash, card fingerprint, and WebAuthn/Turnstile device attestation (`1 active hold per buyer per drop`), and tighten flash-sale payment hold TTLs to `120–180 seconds`.

## 💡 Tips & Tricks

- **Domain & Pool Separation**: Serve **Catalog Storefront Reads** (`brand.com`) and **Checkout Mutations** (`checkout.brand.com`) on separate Envoy/OpenResty route clusters and origin worker pools. Even when 200,000 buyers fill the sneaker waiting room, casual shoppers browsing t-shirts on the same storefront enjoy sub-40 ms page loads.
- **Closed-Loop AIMD Pacing**: Drive waiting-room admission rate dynamically from **downstream health telemetry** (checkout p95 latency, DB active thread count, PSP error rate) rather than a static `"1,000 RPS"` config knob. When a card processor degrades mid-sale, AIMD throttles admission down to `300/s` within 1 second instead of piling timeouts into app memory.
- **Stateless HMAC Queue Tickets**: Keep waiting buyers **zero-allocation in Redis** by storing `(ticket_uuid, shop_id, enqueue_seq, exp)` inside an HMAC-SHA256 cookie verified in microseconds by OpenResty LuaJIT. Redis only maintains three atomic counters per active flash sale plus short-lived single-use pass redemption keys.
- **Cliff Load Testing**: Rehearse flash sales using **instantaneous step-function traffic cliffs** (`50 RPS → 150,000 RPS` inside `500 ms`), never gentle 15-minute linear load ramps. Linear ramps hide kernel SYN drops, cold connection-pool stampedes, and auto-scaler lag that only strike on vertical launch cliffs.
- **Degradation Switches**: Build one-click (and auto-triggered) **non-essential feature circuit breakers** for active flash-sale shops—temporarily deferring loyalty-point recalculations, real-time "customers also bought" recommendations, and synchronous analytics pixel webhooks so 100% of pod database IOPS go toward reserving stock and capturing revenue.

### Flash-Sale Defense Layer Responsibilities

| Defense Ring | Component | Peak RPS Handled | Action on Excess / Malicious Traffic | Upstream Cost per Rejected Request |
| :--- | :--- | :--- | :--- | :--- |
| **Ring 1 — Perimeter** | Cloudflare Anycast CDN + Bot WAF | `1,500,000+ RPS` | Serve cached storefront HTML (`1s` TTL); drop `JA4` scalper bots | **`0` origin packets** |
| **Ring 2 — Admission** | OpenResty (`NGINX + LuaJIT`) | `250,000+ RPS` | Mint HMAC queue cookie; serve `lua_shared_dict` poll status; cut off when `queue > 12k` or `sold_out` | **`0` app threads, `0` DB queries** |
| **Ring 3 — Pod Bulkhead** | Per-Shop Fair Concurrency Cap | `1,000 RPS` admitted | Cap active shop workers at `≤ 18%` of pod capacity so 5,000 co-tenants stay at `p99 < 60ms` | Bounded to shop's isolated quota |
| **Ring 4 — Stock Gate** | Redis Lua Hold + MySQL Ledger | `1,000 TPS` | Atomic `< 0.2ms` stock reservation (`3m` TTL) outside PSP HTTP calls | `< 6` active ProxySQL backend sockets |

## ⚠️ Edge Cases & Gotchas

- **Abandoned Queue Slots Starving Checkout Throughput**: Typically `25–35%` of mobile users close Instagram while waiting in a 45-second queue. Advancing `admitted_watermark` strictly by fixed `1,000/s` time ticks under-utilizes checkout capacity by 30%, whereas waiting 2 minutes for each missing ticket stalls the line! Pace watermark advancement against **live upstream active checkout concurrency (`inflight_checkouts < target_slots`)**, expiring unclaimed passes after `30 seconds`.
- **Multi-SKU Cart Deadlocks**: Buyer A checks out `[FlashSneaker, CrewSocks]` while Buyer B checks out `[CrewSocks, FlashSneaker]`. Locking SKUs in unsorted cart-addition order triggers immediate circular deadlocks under peak contention. Sort `sku_id`s ascending (`ORDER BY sku_id ASC`) before executing multi-SKU Lua reservations or SQL `FOR UPDATE` statements.
- **CDN Caching `Set-Cookie` Queue Tickets**: If a storefront edge rule caches a response carrying `Set-Cookie: queue_ticket=...` under `Cache-Control: public, max-age=5`, Cloudflare/Fastly will hand **one single queue ticket to 50,000 different shoppers**—causing 49,999 of them to fail single-use pass redemption! Strip `Set-Cookie` on cacheable GETs and serve ticket minting strictly with `Cache-Control: private, no-store`.
- **Unannounced 2:00 AM Influencer Flash Drops**: Merchants rarely warn SREs before a celebrity tweets a link. Wire **autonomous sliding-window rate detectors** directly inside OpenResty/Envoy so any `shop_id` breaching its checkout velocity threshold trips into virtual waiting-room protection automatically within `500 ms` with zero human intervention.
- **Discount-Code & Gift-Card Shared Row Contention**: Even after optimizing SKU inventory updates, a merchant posting `"Use promo code DROP20 (limited to first 3,000 uses!)"` creates a **second single-row SQL contention hotspot** on `discount_codes.usage_count`! Mirror bounded-use promo counters into the same atomic Redis Lua reservation gate as SKU inventory so promo-code validation never re-introduces a 1-row database lock convoy.

## 🧠 Spot the Architecture Flaw

A concert merchandise platform prepares for a **4,000-hoodie flash drop** (`50,000 simultaneous buyers` at `12:00:00`). An engineer places a virtual waiting room in front of **20 Node.js checkout pods**. Each pod opens a direct PostgreSQL pool of `connection_limit = 25` (`20 × 25 = 500` total connections, no PgBouncer, PostgreSQL `max_connections = 500`), and the queue controller admits **800 buyers/second**.

Inside `/checkout/pay`, each admitted request executes one ORM interactive database transaction:
1. Decrement `available_qty` on the single `hoodie_sku` row in PostgreSQL.
2. Call external `stripe.paymentIntents.create({ confirm: true })` (normally `350 ms`, climbs to `1,400 ms` under launch burst).
3. Insert the `orders` row and `COMMIT`.

Prove with exact numbers why the database collapses in under 1 second—and calculate the true maximum hoodies/second this SQL row can sell before crashing.

<details>
<summary>Check your reasoning</summary>

**Two Simultaneous Mathematical Collapses**:
1. **100% Database Connection Exhaustion in `0.625 Seconds`**: Because the `1,400 ms` external Stripe HTTP call sits **inside** the open PostgreSQL transaction, every admitted checkout pins 1 dedicated PostgreSQL backend connection idle for `1.4+ seconds`. By Little's Law, admitting `λ = 800 buyers/s` requires `L = 800 × 1.4 s = 1,120` concurrent PostgreSQL connections—more than **2.2×** the entire fleet's `500`-connection ceiling! All 500 connections saturate in `500 / 800 = 0.625 seconds`, throwing pool-timeout errors across every pod.
2. **Single-Row Lock Serialization Caps Throughput at `0.71 Hoodies/Second`**: Step 1 (`UPDATE ... SET available_qty = available_qty - 1 WHERE sku_id = 'hoodie'`) acquires an exclusive row lock on that single PostgreSQL row and **holds that lock across the entire `1,400 ms` Stripe network call**! All 499 other database connections freeze behind that 1 row lock, crushing physical sales throughput to `1 / 1.4 s = 0.71 sales per second` (meaning 4,000 hoodies would take **93 minutes** to commit while timed-out DB transactions roll back already-charged Stripe payments!).

**The Principal Fix**: Never hold a database transaction or row lock across an external network call. Deploy PgBouncer in `transaction` pooling mode (`default_pool_size = 60`), split checkout into **(1)** a `3 ms` atomic stock-hold reservation transaction (or Redis Lua stock gate) + immediate `COMMIT`, **(2)** the `1,400 ms` Stripe authorization call outside any DB connection using a persisted idempotency key, and **(3)** a `4 ms` confirmation transaction converting the active hold into an order—paced dynamically by an AIMD admission feedback loop.

</details>

**Related lesson** · [Backpressure and admission control](/architecture/20-backpressure-and-admission-control)
