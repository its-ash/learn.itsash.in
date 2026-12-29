---
title: "From users to requests"
description: "Estimate peak demand before picking infrastructure."
section: "Foundations"
tags: ["foundations", "visitor", "browser", "api", "database"]
---

# From users to requests

Every week, a team proudly announces that their application serves "100,000 registered users" and either wildly over-provisions a 20-node Kubernetes cluster for traffic that could run comfortably on two virtual machines, or gets crushed in ninety seconds during a promotional email blast.

💡 **In plain English**: "Users" is a vanity number. What actually kills your servers is *simultaneous* users, *multiplied by how many API calls each one fires*, *multiplied by how many database queries each API call makes*. This chapter teaches you to trace that multiplication funnel from a click on the storefront all the way down to a specific Postgres row.

Registered accounts sit inert in a database table; they do not consume CPU cycles, file descriptors, or row locks. **Concurrent active humans inside your sharpest time window** generate requests—and a single browser navigation fans out into dozens of CDN asset fetches, API calls, cache lookups, and SQL queries.

A Principal Architect never sizes hardware from total sign-ups or monthly averages. Instead, you build a **demand conversion funnel**:
- Isolate the active cohort during the busiest window.
- Separate edge-cacheable static assets from dynamic origin calls.
- Split cheap read endpoints from lock-heavy write transactions.
- Multiply each tier by its internal query fan-out and retry budget.

### Quick Prediction: The Scheduled Drop Trap

Before looking at the topology, test your intuition: **If an online store doubles its registered accounts from 100,000 to 200,000, does peak server load automatically double—and can peak load jump 10× without adding a single new user?**

<details>
<summary>Check your reasoning</summary>

Registered accounts only double peak load if the **active fraction** and **arrival window duration** stay identical. Conversely, sending a synchronized push notification ("Flash sale starts at 12:00 PM!") to your *existing* 100,000 users compresses traffic that normally spreads across 4 hours into **90 seconds**—multiplying peak RPS by **10× to 50×** with zero new sign-ups!

</details>

::request-flow{notes="Count people active during the busiest window.|Multiply visits by pages and calls per page.|Separate cheap reads from expensive checkout requests.|Count actual queries per call before sizing the database." actions="Open,Request,Query,Hit" fork="2" branch="CDN" reason="Cached assets skip the API" steps="Visitor/Browser/API/Database"}
::

::mask-matrix{title="Per-action load across tiers" columns="Homepage, Product page, Cart add, Checkout" rows="CDN asset absorption,good;22 assets,good;14 assets,idle;0 assets,idle;0 assets|NGINX API calls,good;2 calls,good;3 calls,good;1 POST,good;1 POST|Redis commands,good;4 MGET,good;5 GET,good;2 writes,good;3 checks|Primary DB writes,idle;0 writes,idle;0 writes,good;1 upsert,good;5 commits"}

## Production Topology & Component Wiring

To turn human clicks into predictable server load, production traffic flows through five filtering and multiplexing layers so the database only sees work it uniquely must perform:

1. **Client Browser / Mobile App → DNS & Edge CDN (Cloudflare / AWS CloudFront)**
   When a buyer opens a product page, the browser fetches HTML, JavaScript bundles, CSS, and 15 product images. The CDN absorbs 90–98% of static asset requests at regional Points of Presence (PoPs) using immutable `Cache-Control` headers, preventing millions of static bytes from ever touching your API fleet.
2. **CDN / Direct Client → L7 Reverse Proxy (NGINX / Envoy / AWS ALB)**
   Dynamic `/api/*` requests terminate TLS 1.3 at the reverse proxy. NGINX holds tens of thousands of slow cellular client connections open over HTTP/2 or HTTP/3 while multiplexing backend requests across a small pool of warm, persistent HTTP/1.1 or gRPC keepalive sockets to the application tier.
3. **Reverse Proxy → Stateless Application Pool (Go / Node.js / JVM Pods)**
   Each page view typically fires 3–6 parallel XHR/fetch calls (session check, product details, inventory badge, recommendations, cart count). Stateless API workers validate JWT tokens in memory, orchestrate business rules, and hold zero local session state on disk so any pod can replace any other pod instantly.
4. **Stateless App Pool → Cache & Connection Multiplexer (Redis + PgBouncer)**
   Before touching relational disk, the API checks **Redis** for hot catalog payloads and session metadata. Cache misses and transactional writes pass through **PgBouncer** (running in `transaction` pooling mode), which maps hundreds of application worker sockets onto a tightly bounded pool of physical **PostgreSQL** server processes.
5. **Primary PostgreSQL + Asynchronous Streaming Read Replicas**
   Read-only catalog cache misses route to read replicas (`replica-1`, `replica-2`), while cart mutations, inventory holds, and checkout commits execute exclusively on the primary node to preserve ACID invariants.

### How One User Click Multiplies Across Tiers

Notice how differently each user action taxes downstream components in a real e-commerce topology:

| User Action | Edge CDN Hits | NGINX API Calls | Redis Commands | Read Replica SQL | Primary DB Writes | Relative Infra Cost |
|---|---|---|---|---|---|---|
| **Browse Homepage** | 22 static assets | 2 (`GET /feed`, `/nav`) | 4 `GET` / `MGET` (95% hit) | 0.1 queries (on miss) | 0 | **1× (Baseline)** |
| **Open Product Page** | 14 product images | 3 (`/item`, `/stock`, `/recs`) | 5 `GET` (85% hit) | 0.45 queries | 0 | **2×** |
| **Add Item to Cart** | 0 | 1 (`POST /cart/items`) | 2 (`HSET` cart + `GET` SKU) | 0 | 1 (`INSERT/UPSERT`) | **12×** |
| **Submit Checkout** | 0 | 1 (`POST /checkout`) | 3 (idempotency + stock + session) | 0 | 5 (`BEGIN`..lock..`COMMIT`) | **65×** |

## Technology Choices & Critical Parameters

Sizing requests accurately requires tuning the exact gates where traffic enters, buffers, and fans out across your stack:

| Layer & Technology | Role in Request Funnel | Critical Operational Parameters | What Happens at the Limit |
|---|---|---|---|
| **Cloudflare / CloudFront CDN** | Absorbs static assets & public catalog JSON before origin | `Cache-Control: public, s-maxage=300, stale-while-revalidate=60`; Origin Shield enabled | Missing `s-maxage` or varying on `Cookie` forwards 100% of asset hits to NGINX, multiplying origin RPS by 10–30×. |
| **NGINX / Envoy L7 Proxy** | TLS termination, connection buffering, rate limiting | `worker_connections 16384`; upstream `keepalive 128`; `proxy_read_timeout 3s`; `limit_req_zone` | Omitting upstream `keepalive` opens a fresh TCP socket per call, exhausting ephemeral ports (`TIME_WAIT` starvation) around ~28,000 sockets. |
| **Stateless API Tier** | Executes business logic and fans out downstream calls | Worker concurrency limit; HTTP client `maxSockets`; downstream RPC timeout (`1200ms`) | Unbounded downstream fan-out causes thread-pool exhaustion when one slow microservice holds every worker slot open. |
| **Redis 7 Cluster** | Offloads 80–95% of repetitive catalog & session reads | `maxmemory-policy allkeys-lru` (cache) vs `noeviction` (sessions); TTL jitter (`300s ± 45s`) | Synchronized TTL expiration dumps 100% of suppressed read RPS onto PostgreSQL in the same second (cache stampede). |
| **PgBouncer + PostgreSQL 17** | Multiplexes app requests onto scarce DB backend processes | PgBouncer `pool_mode = transaction`, `default_pool_size = 50`; Postgres `max_connections = 200` | Connecting 40 app pods × 25 ORM connections directly to Postgres (`1,000 > 200`) triggers `FATAL: sorry, too many clients already`. |

### Parameter Deep Dive: Why Connection Multiplexing Changes Fleet Math

Every native PostgreSQL backend connection is a separate OS process consuming roughly **5–10 MB of RSS memory** plus shared-memory lock-table slots. When 50 Kubernetes pods each allocate a 20-connection HikariCP or Prisma pool (`1,000 idle-most-of-the-time sockets`), PostgreSQL burns gigabytes of RAM and spends more CPU context-switching across run queues than executing SQL.

Placing **PgBouncer in `transaction` mode** means an application pod holds a physical Postgres backend **only for the 4 milliseconds between `BEGIN` and `COMMIT`**. During the 35 milliseconds the pod spends parsing JSON, verifying JWT signatures, or rendering responses, PgBouncer lends that exact same Postgres connection to eight other pods!

### Synchronous vs Asynchronous Request Offloading

💡 **In plain English**: Every downstream call a handler makes while holding a lock (or before the user gets a response) adds to end-to-end latency. Some work must happen synchronously because the user's answer depends on it. Some is purely "do this later" and deserves to be queued. Getting this split right cuts your p99 latency by 60–75% for free.

Not every side effect belongs inside the buyer's synchronous HTTP wait time. A Principal Architect audits every endpoint and moves non-blocking work off the request thread:
- **Must stay synchronous**: Verifying authentication, reserving inventory or payment authorization, and returning the canonical order ID.
- **Must move asynchronous (via Transactional Outbox / Kafka / SQS)**: Sending order confirmation emails, firing analytics pixels, updating loyalty leaderboards, notifying warehouse packing queues, and refreshing search-index popularity counters.
- **Why this matters for request sizing**: Offloading 3 downstream side-effect RPCs into a single asynchronous event cuts per-request handler duration by 60–75% and prevents downstream vendor hiccups from multiplying retry load on your primary API tier.

## Capacity & Sizing Math

Let us walk through a complete production sizing worksheet for our e-commerce store with **100,000 registered buyers** preparing for a flash promotion.

### Step 1: Request & Query Funnel Calculation

- **Active Window Cohort**: 5% of registered buyers (`100,000 × 0.05 = 5,000 buyers`) arrive inside the busiest **10-minute (`600 s`)** window.
- **Baseline Dynamic API Rate**: Each buyer loads **6 pages**, and each page triggers **4 dynamic API calls**:
  `(5,000 buyers × 6 pages × 4 API calls) ÷ 600 seconds = 200 baseline API RPS`.
- **Minute-One Flash Burst & Retry Budget**: Push notifications concentrate demand 5× in the opening minute (`200 × 5 = 1,000 RPS`), plus we budget **10% overhead** for mobile network retries (`1,000 × 1.10 = 1,100 peak offered API RPS`).

| Sizing Metric | Formula / Multiplier | Worked Calculation | Provisioned Target |
|---|---|---|---|
| **1. Edge Static Asset RPS** | `5,000 visits × 6 pages × 18 assets ÷ 600 s × 5× burst` | `4,500 edge RPS` at 96% CDN hit ratio | **4,320 CDN RPS**, **180 static origin RPS** |
| **2. Peak Dynamic API RPS** | `baseline_200_RPS × 5_burst × 1.10_retries` | `200 × 5 × 1.10` | **1,100 peak API RPS** |
| **3. Read / Write Split (90 / 10)** | 90% catalog/cart reads, 10% cart/checkout writes | `990 read RPS` / `110 write RPS` | **990 Read RPS**, **110 Write RPS** |
| **4. Redis Cache Tier Load** | 1 session check/req + 85% hit rate on 2 catalog lookups/read | `1,100 + (990 × 2) = 3,080 ops/s` (`148` read misses/s) | **~3,100 Redis ops/s** (trivial for 1 shard: `100k+ ops/s`) |
| **5. Database SQL QPS** | Read miss = `2 SQL`; Write call = `5 SQL` statements | Replicas: `148 × 2 = 296 QPS`; Primary: `110 × 5 = 550 QPS` | **300 Replica QPS**, **550 Primary QPS** |
| **6. Active DB Connections Needed** | Little's Law: `QPS × mean_SQL_time` (`4 ms` read, `12 ms` write TX) | Replicas: `300 × 0.004 = 1.2`; Primary: `550 × 0.012 = 6.6` | PgBouncer **`pool_size = 30`** primary (`4.5×` headroom) |
| **7. Redis Memory Footprint** | `50k` sessions × (`300 B` JSON + `80 B` key/jemalloc) + `100k` SKUs × `2 KB` | `19 MB + 208 MB = 227 MB` raw × `1.5` frag/BGSAVE fork | **2 × 2 GB Redis nodes** (Primary + Replica across AZs) |
| **8. Stateless API Fleet (N+1)** | Each 2-vCPU pod sustains `250 RPS` at `< 65%` CPU | `ceil(1,100 ÷ 250) = 5` active pods + `1` AZ failover spare | **6 API pods minimum** (`8 pods` for N+2 zone loss) |

### Step 2: Interactive Fleet Sizing Lab

Test what happens to your backlog when a host fails mid-peak! Set the peak arrival rate and sustainable per-host rate below, then watch how many thousands of unprocessed requests accumulate per minute when `remaining_hosts × rate` falls below peak demand. Notice that at exact equality (`deficit = 0`), there is **zero spare throughput** to drain any queue built up while health checks were detecting the dead node.

::capacity-lab
::

## Failure Modes: What Happens When You Skip This

1. **Sizing from Daily Averages (The 24-Hour Division Fallacy)**
   - **Trigger**: Engineers divide `864,000` daily API requests by `86,400` seconds, conclude load is *"only 10 RPS,"* and deploy one small 2-vCPU VM with a 15-connection database pool.
   - **Exact Cascade**: At 12:00 PM, an email campaign drives 40% of daily traffic inside 8 minutes (`345,600 ÷ 480 s = 720 RPS`—a **72× spike over the daily mean**). Socket accept queues overflow, latency shoots past 15 seconds, and load-balancer health checks kill the lone VM, causing a 100% site outage during the highest-revenue hour of the week.
   - **Architectural Fix**: Always size compute, pools, and rate limits from the **busiest 1-to-10 minute window** multiplied by an explicit marketing/event burst factor (`3×`–`10×`), never from 24-hour averages.

2. **Hidden ORM Query Fan-Out (The N+1 Multiplier)**
   - **Trigger**: NGINX access logs show `300 HTTP RPS` on `GET /orders`, so the team assumes PostgreSQL runs `300 SQL QPS`. Inside the handler, an ORM fetches a user's 20 recent orders (`1 query`) and lazily fetches line items inside a `for` loop (`20 queries` = **21 SQL round-trips per HTTP call**).
   - **Exact Cascade**: `300 HTTP RPS` silently hammers PostgreSQL with **6,300 SQL QPS**. PgBouncer wait queues climb above 2 seconds, starving checkout writes even though ingress HTTP traffic looks completely ordinary.
   - **Architectural Fix**: Instrument **SQL query count per HTTP route** in OpenTelemetry spans, fail CI tests whenever an endpoint exceeds its query budget, and batch relational lookups with `WHERE order_id = ANY($1)`.

3. **Unthrottled Client Retry Storms**
   - **Trigger**: Mobile clients and API gateways are configured to retry up to 3 times immediately (`0 ms` delay) whenever a request takes longer than `2,000 ms`.
   - **Exact Cascade**: A brief `1,100 RPS` spike pushes latency on a `1,000 RPS` fleet to `2.1 seconds`. Clients time out and immediately fire 3 retries—injecting **2,000+ duplicate RPS** on top of live traffic while the server is *still executing the abandoned first attempts*! Useful throughput ("goodput") drops near zero while servers burn 100% CPU on timed-out ghosts.
   - **Architectural Fix**: Require **exponential backoff with full random jitter**, enforce a hard **10% fleet-wide retry budget** in Envoy/gRPC clients, propagate request cancellation (`context.Canceled`), and shed excess arrivals fast at NGINX (`HTTP 429` / `503` with `Retry-After`).

4. **Direct App-to-Database Connection Exhaustion on Autoscale**
   - **Trigger**: Kubernetes Horizontal Pod Autoscaler scales the API from 6 pods to 25 pods during peak load. Each pod opens a default 20-connection ORM pool (`25 × 20 = 500 connections`) directly against PostgreSQL (`max_connections = 200`).
   - **Exact Cascade**: Pods 11 through 25 crash-loop on startup with `FATAL: sorry, too many clients already`, while the first 10 pods hoard all 200 slots and starve background migration, cron, and admin monitoring connections.
   - **Architectural Fix**: Route all application SQL traffic through **PgBouncer (`pool_mode = transaction`)**, capping physical Postgres connections at `40–60` while allowing `1,000+` lightweight client sockets upstream.

## 💡 Tips & Tricks

- **Sizing**: Weight endpoints by **database lock and CPU cost**, not raw HTTP count—one `POST /checkout` running 5 transactional writes and a payment hold costs more primary DB capacity than 80 cached `GET /catalog` calls.
- **Operations**: Provision **N+1 or N+2 failover headroom across Availability Zones**; if 3 AZs run at 75% capacity (`25% × 3`? No—if 3 zones each run at 75% of *their own* hosts and 1 entire zone goes dark, the surviving 2 zones suddenly receive `75% × 1.5 = 112.5%` load and collapse! Keep multi-AZ peak utilization `≤ 60%` for 3-AZ survive-one-zone HA).
- **Latency**: Add `stale-while-revalidate` and **random TTL jitter (`±15%`)** to Redis and CDN keys so hot catalog items refresh asynchronously in the background instead of expiring simultaneously on the minute mark.
- **Cost**: Strip `Set-Cookie` and ignore tracking query parameters (`utm_source`, `fbclid`) at your CDN edge for public pages; leaving cookies or marketing query strings in the cache key fragments CDN hit rates from 96% down to 15% and inflates origin compute bills by 5×.
- **Observability**: Track **first-attempt RPS** separately from **retry RPS** via an `X-Attempt-Count` header—retry traffic crossing 5% of total ingress is your sharpest early-warning alarm of imminent saturation.

## ⚠️ Edge Cases & Gotchas

- **Scraper & Bot Traffic Skew**: Unauthenticated price scrapers, credential stuffers, and AI crawlers routinely generate **3–10× more RPS** than real shoppers while requesting cold long-tail SKUs that thrash your Redis `allkeys-lru` cache and evict hot human-shopped items.
- **Mobile Reconnect Thundering Herds**: Restarting NGINX or dropping a load-balancer target group disconnects 50,000 idle mobile WebSockets/keepalives at once; when all 50,000 devices reconnect within 2 seconds, **TLS handshake CPU + `/api/bootstrap` calls** can crush the fleet even if steady-state RPS is tiny.
- **CORS Preflight Doubling**: Serving your web app from `www.store.com` and calling `api.store.com` with `Authorization` headers forces browsers to fire an `OPTIONS` preflight request before mutations unless `Access-Control-Max-Age: 86400` is returned—silently doubling ingress request rates!
- **L4 Keepalive Imbalance After Scale-Out**: If an internal service uses long-lived HTTP/2 connections through a basic Kubernetes ClusterIP (L4 kube-proxy) without an L7 mesh or `keepalive_requests` rotation, newly autoscaled pods receive **zero requests** from existing connections while older pods stay pinned at 100% CPU.
- **Batch & GraphQL Envelope Illusion**: Counting `1 HTTP POST /graphql` as "1 request" hides the fact that a single nested query may execute 35 downstream resolver queries—always enforce query-cost limits and size backends by **resolver/query operations per second**, not HTTP envelopes.

## 🧠 Spot the Architecture Flaw

A concert ticketing platform has **200,000 fans** registered for a tour drop at 10:00 AM. Telemetry from past drops shows **30% of registered fans** open the app inside the **first 2 minutes (`120 seconds`)**. During those 2 minutes, each active fan refreshes the seat availability screen **4 times**, and each refresh fires **2 API requests**:
- `GET /venue-summary`: 90% Redis cache hit rate; misses execute **1 SQL query** on PostgreSQL.
- `GET /fan-eligibility`: uncached; executes **2 SQL queries** on PostgreSQL to check presale tier and purchase count.

The infrastructure team provisions:
- **8 stateless API servers**, each load-tested to sustain **600 API RPS** safely.
- Each API server uses a direct connection pool of **25 PostgreSQL connections** (no PgBouncer).
- **1 PostgreSQL Primary** (`max_connections = 150`, sustainable read ceiling **2,500 SQL QPS**).

Walk through the exact numbers at 10:00:05 AM. **Which two hard limits break immediately, and how would you re-architect this without buying a massive database?**

<details>
<summary>Check your reasoning</summary>

1. **Immediate Connection Exhaustion on Boot / Scale**:
   - `8 API servers × 25 connections = 200 PostgreSQL connections` demanded against `max_connections = 150`.
   - At least 2 API servers fail to populate their connection pools (`FATAL: sorry, too many clients already`), leaving the cluster degraded before user traffic even peaks!

2. **Peak API & PostgreSQL QPS Collapse**:
   - **Active fans in 120s**: `200,000 × 0.30 = 60,000 active fans`.
   - **Screen refreshes/s**: `(60,000 × 4 refreshes) ÷ 120 s = 2,000 refreshes/s`.
   - **Total API RPS**: `2,000 × 2 endpoints = 4,000 API RPS` (before any retry burst!). With 8 servers × 600 RPS = `4,800 RPS` max (and only `4,200 RPS` if 1 host fails, or `3,600 RPS` if 2 hosts failed pool init!), the API fleet has virtually zero burst or retry margin.
   - **PostgreSQL QPS**:
     - `/venue-summary` misses (10% of 2,000/s): `200 × 1 SQL = 200 SQL QPS`.
     - `/fan-eligibility` (100% uncached of 2,000/s): `2,000 × 2 SQL = 4,000 SQL QPS`.
     - **Total = `4,200 SQL QPS`**, smashing through the primary's **`2,500 SQL QPS`** ceiling by **68%**!

**The Principal Architect Fix**:
1. Insert **PgBouncer (`pool_mode = transaction`, `default_pool_size = 50`)** in front of PostgreSQL so 10–12 API servers share 50 physical DB connections cleanly.
2. Eliminate the `4,000 SQL QPS` eligibility bottleneck by **caching fan eligibility in Redis (`HGET` / `GET` with 5-minute TTL invalidated on ticket purchase)**—or issuing a **short-lived signed presale JWT** at login so stateless API servers verify eligibility in `0.05 ms` of local CPU with **zero database queries**! Postgres load drops from `4,200 QPS` down to **`200 QPS`** (a **95% reduction**).
3. Add **singleflight / request coalescing** on `/venue-summary` cache misses so 200 simultaneous misses for the same concert collapse into **1 SQL query per second**, and scale the stateless API tier to **10 hosts** (`6,000 RPS` capacity) for comfortable N+2 and retry headroom.

</details>
