---
title: "Cloud placement and edge compute"
description: "Move latency-sensitive work closer to users."
section: "Infrastructure"
tags: ["infrastructure", "browser", "edge function", "regional api", "home database"]
---

# Cloud placement and edge compute

An international retail platform hosts its entire stack in `us-east-1` (Northern Virginia). Customers in New York enjoy crisp 75 ms page loads, while shoppers in Singapore, Mumbai, and Sydney wait 1.8 seconds before seeing product pricing and stock availability. Eager to slash global latency, an engineering team rewrites their Node.js API handler into an "Edge Function" deployed across 300 global cities—only to watch in shock as Singapore response times **degrade from 1.8 seconds to 2.4 seconds**!

Why did moving code 15,000 kilometers closer to the user make the site *slower*? Because the newly relocated Singapore edge function still executed five sequential SQL queries (`user session` → `feature flags` → `product details` → `pricing tier` → `inventory count`) back to the single primary PostgreSQL database sitting in Northern Virginia—paying **five separate 220 ms trans-Pacific round trips (`1,100 ms` of pure ocean fiber flight!)** instead of running all five queries over a `0.4 ms` local datacenter LAN inside Virginia and sending one final response back to Singapore.

A Principal Architect designs global placement around **data gravity and the speed of light in glass**: light travels through optical fiber at ~200,000 km/s (`~1 ms` per 200 km one-way, or `~10–14 ms` per 1,000 km round-trip after undersea routing and switching hops). Moving compute closer to the browser speeds up a request **if and only if the state required to answer it also lives at the edge**—or when the edge collapses chatty client handshakes (TCP, TLS 1.3, HTTP/3, auth validation, and public cache hits) into a single persistent backbone RPC to the authoritative data region.

::request-flow{notes="Measure where the user starts the request.|Serve reusable content near the viewer.|Combine remote lookups into a single regional request.|Keep authoritative updates close to the data owner." actions="Request,Forward,Query,Hit" fork="2" branch="Local response" reason="Serve a cached object" steps="Browser/Edge function/Regional API/Home database"}
::

::scale-bars{title="Tokyo request budget vs a 480 ms cold direct dial" bars="Direct cold dial - TCP + TLS + HTTP,100,480 ms total|Tokyo PoP TCP + TLS terminate,3.3,2 x 8 ms|Backbone forward to Oregon,33.3,160 ms RTT|Total path via Tokyo PoP,36.7,176 ms total"}
::

> **Quick Prediction**: A browser in Tokyo (`160 ms` RTT to `us-west-2` Oregon) loads a cold HTTPS API response directly from an Oregon load balancer vs through a Tokyo Anycast Edge PoP (`8 ms` RTT from user) forwarding one uncached request to Oregon over a pre-warmed persistent connection. Even on a **100% cache miss**, how much handshake time does the Tokyo Edge PoP save?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **Roughly `290–305 ms` saved on a cold connection!** Connecting directly from Tokyo to Oregon requires 1 TCP handshake (`160 ms`) + 1 TLS 1.3 handshake (`160 ms`) = **`320 ms`** before sending byte #1 of the HTTP request (`480 ms` total with the HTTP RTT). Terminating TCP + TLS at the Tokyo Edge PoP costs only `2 × 8 ms = 16 ms`, and the Edge PoP forwards the request immediately over an **already-open, pre-warmed mTLS HTTP/2 backbone tunnel** to Oregon (`160 ms`), finishing in **`~176 ms`** instead of `480 ms`!
>
> </details>

## Production Topology & Component Wiring

A high-scale global architecture partitions responsibilities across four geographic rings so multi-step data access always runs within `<1 ms` of its storage engine:

1. **Ring 1 — Anycast Edge PoPs (`300+ Metro Locations`, `5–20 ms` from Browser: Cloudflare Workers / Fastly Compute / CloudFront)**:
   - Terminates Anycast BGP, TCP/QUIC (HTTP/3), and TLS 1.3 inside the user's city.
   - Executes sub-millisecond stateless logic in lightweight V8/Wasm isolates: WAF & DDoS scrubbing, token-bucket rate limiting, stateless JWT signature verification (against locally replicated JWKS public keys), A/B cohort assignment, and serving immutable static bundles + `stale-while-revalidate` public catalog responses straight from PoP NVMe RAM/SSD.
   - Malformed, bot, or unauthorized requests terminate here in `8 ms` without ever touching cloud origin capacity.

2. **Ring 2 — Regional Origin Shield / Tiered Cache (`8–12 Global Super-PoPs`)**:
   - When a local PoP in Osaka or Jakarta misses cache on a public product page, it never dials the home database region directly; it routes through a regional **Origin Shield** with **Collapsed Forwarding (Request Coalescing)** enabled.
   - If 12,000 viewers across 40 Asian PoPs request a newly launched product simultaneously during a cache miss, the Singapore Origin Shield collapses all 12,000 misses into **1 single upstream origin fetch** over a persistent multiplexed HTTP/2 pool.

3. **Ring 3 — Regional Application Clusters + Co-Located Read Replicas (`3–5 Core Cloud Regions`: `us-east-1`, `eu-central-1`, `ap-southeast-1`)**:
   - Personalized read-heavy endpoints (customer order history, localized search, workspace dashboards) run on stateless regional Kubernetes/container pools deployed in the **exact same region and Availability Zone** (`<0.5 ms` RTT) as **asynchronous database read replicas** (Aurora Global Database secondaries, Postgres streaming replicas, or DynamoDB Global Tables / CockroachDB follower reads) and regional Redis caches.
   - An API request needing 6 SQL/Redis lookups completes all 6 lookups in `~6 ms` locally inside Singapore (`ap-southeast-1`), never paying ocean latency per query!

4. **Ring 4 — Authoritative Home Region / Geo-Partitioned Primary Shards (`Home Database`)**:
   - Strongly consistent mutations requiring serializable/ACID serialization (flash-sale inventory decrement, ledger transfer) execute in the authoritative primary region (`1` coarse-grained RPC forwarded from the Edge/Regional tier).
   - For multi-tenant SaaS and user profiles, routing via **Cell / Geo-Home Sharding** (EU tenants homed on `eu-central-1` primary; APAC tenants homed on `ap-southeast-1` primary; US tenants homed on `us-east-1` primary) delivers `<30 ms` local reads **and** `<40 ms` local ACID writes worldwide while satisfying GDPR/data-residency laws natively.

## Technology Choices & Critical Parameters

Misconfiguring edge cache keys, isolate CPU budgets, or cross-region database consistency models rapidly turns global placement into a latency regression or an explosion in cloud egress bills.

| Geographic Tier / Tool | Production Role | Critical Parameter | Recommended Setting & Behavior at Limit |
|---|---|---|---|
| **Edge Isolate Runtime** (Cloudflare Workers, Fastly Compute) | Handshake termination, auth gate, routing, edge cache composition | Memory Limit (`128 MB`) & CPU Budget (`10–50 ms` CPU time) | V8 isolates cold-start in `<5 ms`, eliminating Lambda container cold starts, **but** hard-kill requests exceeding `128 MB` RAM or `50 ms` pure CPU compute. Never run heavy PDF rendering, ORM hydration, or bcrypt hashing inside edge isolates. |
| **Edge HTTP Cache & Shield** | Public catalog JSON, pricing, media, GraphQL persisted GETs | `Cache-Control` (`s-maxage`, `stale-while-revalidate`) & Normalized Cache Key | Set `public, s-maxage=30, stale-while-revalidate=300, stale-if-error=86400` + Origin Shield. **Explicitly allowlist cache-key query params**; leaving `utm_source`, `fbclid`, or session cookies in the cache key collapses hit rates from `96%` to `<5%`! |
| **Edge Replicated KV Store** (Cloudflare KV, Fastly ConfigStore) | Feature flags, tenant→home-region map, JWKS keys, IP blocklists | Global Propagation Lag (`5–60 seconds` eventual consistency) | Sub-2ms local PoP reads at `>500k RPS`, **unsuitable** for inventory counters, distributed locks, or immediate revocation without short JWT TTLs (`5–10m`). |
| **Global Read Replicas** (Aurora Global DB / Postgres Streaming / Read-Only Regions) | Co-located regional reads (`ap-southeast-1`, `eu-central-1`) | Replication Lag (`200–900 ms` physical storage/WAL replication) | Serves regional multi-query transactions in `<10 ms`; pair with **LSN / `last_write_ts` sticky primary routing** for `5 seconds` after a user mutates their own profile so they never see stale read-your-own-writes ghosts. |
| **Multi-Region Consensus DB** (Google Spanner / CockroachDB Global Tables) | Strongly consistent global writes across continents | Quorum Placement (`2 × inter-region RTT` commit floor) | Spanning voting Paxos/Raft replicas across US + EU + APAC forces **every write commit** to wait `130–240 ms` for speed-of-light quorum; keep voting quorums within 1 continent (`3 regions, ~15–25 ms` commit) + non-voting global read replicas elsewhere! |

## Capacity & Sizing Math

Let us verify the physics and financial math for a global catalog + checkout platform serving **`25,000 RPS`** (`24 KB` average JSON response; `85%` cacheable catalog reads, `13%` personalized profile/cart reads requiring **4 sequential DB queries**, and `2%` authoritative writes) for a user in **Singapore (`220 ms` fiber RTT to `us-east-1` Virginia)**:

| Architecture Option | Cold Catalog Read (`85%` traffic) | Personalized 4-Query Read (`13%` traffic) | Authoritative Write (`2%` traffic) | Monthly Origin AWS Egress (`25k RPS × 24 KB = 1,555 TB/mo`) |
|---|---|---|---|---|
| **1. Single-Region Virginia Only (`us-east-1` ALB)** | `220ms` TCP + `220ms` TLS + `220ms` HTTP + `10ms` app = **`670 ms`** (`230 ms` warm) | `220ms` HTTP + `4 × 1.5ms` local DB + `8ms` app = **`234 ms`** warm | `220ms` HTTP + `15ms` local ACID tx = **`235 ms`** warm | `1,555 TB × $0.085/GB` = **`$132,175 / mo`** |
| **2. Anti-Pattern: Chatty Edge Function → Virginia DB** | `24ms` local TLS + `4 × 220ms` serial WAN SQL = **`904 ms`** (if uncached) | `24ms` local TLS + **`4 × 220ms = 880ms`** WAN SQL + `8ms` = **`912 ms`** (**3.9× slower!**) | `24ms` local TLS + `3 × 220ms` serial tx statements (`BEGIN` / `WRITE` / `COMMIT`) = **`684 ms`** | High cross-ocean DB wire chatter + connection pool exhaustion |
| **3. Principal Topology: Edge Cache + Singapore Regional Replica + Batched Home Write** | **`14 ms`** (`100%` local Singapore Edge PoP cache hit, `0` ocean crossings!) | `14ms` Edge → `3ms` Singapore API → `4 × 1.5ms` local replica + `8ms` = **`31 ms`** (**7.5× faster!**) | `14ms` Edge TLS + **`1 × 220ms`** warm backbone RPC to Virginia + `15ms` local tx = **`249 ms`** (saves `420 ms` cold handshake!) | `1,555 TB × 15% misses ÷ 3.5 Brotli = 66.6 TB` origin + `~18 TB` DB WAL replication ≈ **`$7,200 / mo` origin egress (saves `>$110k/mo`!)** |

**Key Engineering Numbers to Internalize**:

1. **Serial Round-Trip Multiplication**:
   - Three serial `90 ms` cross-region database round trips cost **`270 ms`**.
   - Five serial `220 ms` trans-Pacific queries cost **`1,100 ms`** of pure ocean fiber propagation before adding a single millisecond of SQL execution!
   - Co-locating the orchestrating API handler next to a local regional replica (`1.5 ms` query RTT) collapses `1,100 ms` of SQL network wait down to **`7.5 ms`**.

2. **Database Connection Hold-Time Explosion (Little's Law $L = \lambda \times W$)**:
   - Running a 4-query transaction locally holds a Postgres connection for $W = 0.010\text{ s}$ (`500 RPS × 0.010s = 5 active connections`).
   - Running those same 4 queries over a `220 ms` ocean link holds the Postgres connection open for $W = 0.890\text{ s}$ (`500 RPS × 0.890s =` **`445` active connections—an `89×` connection pool tax for the exact same throughput!**).

## Failure Modes: What Happens When You Skip This

1. **The Chatty Edge N+1 Connection-Pool Collapse**:
   - *Trigger*: Developers migrate a monolithic SSR web app to global Edge Functions while keeping their primary PostgreSQL database and Redis session cluster in `us-east-1`.

   - *Exact Cascade*: European (`90 ms` RTT) and Asian (`220 ms` RTT) requests execute 5–8 sequential Redis/SQL round trips per page render. Not only does user latency exceed 1.5 seconds, every single transaction holds a PgBouncer backend slot `50–100×` longer while waiting on undersea fiber packets. At `800 RPS`, PostgreSQL hits `max_connections` while DB CPU sits idle at `14%`, taking down **domestic US users** along with international traffic!

   - *Architectural Fix*: Keep multi-query business logic **inside regional compute co-located with the database or regional read replica**. Edge functions must make at most **one** coarse-grained upstream regional RPC per request.

2. **300-PoP Unshielded Cache Expiry Stampede**:
   - *Trigger*: A popular `60-second` cached catalog endpoint expires across 300 global edge PoPs during a livestream launch without an **Origin Shield** or `stale-while-revalidate`.

   - *Exact Cascade*: Even with per-isolate request coalescing, `300 PoPs × 6 active edge isolates = 1,800 concurrent cache-miss fetches` hit the home database every 60 seconds on the dot, creating violent 60-second CPU and latency spikes at the origin.

   - *Architectural Fix*: Enable **Tiered Caching / Regional Origin Shield** (funneling all 300 PoPs through 1 shield node next to `us-east-1` so only **1 request** hits the origin API) and serve `stale-while-revalidate=300` so end users experience zero cache-miss stall.

3. **Private Data Leakage via Edge Cache Deception (`Missing Vary / Private Headers`)**:
   - *Trigger*: An engineer enables CDN edge caching on `/api/v1/account/*` or GraphQL GET routes to speed up global navigation, forgetting that responses include personalized user balances when an `Authorization` header or `session_id` cookie is present.

   - *Exact Cascade*: User A requests `/api/v1/bootstrap` in London PoP; the edge caches the JSON under the URL key without `Cache-Control: private, no-store`. Two hundred milliseconds later, User B in London requests `/api/v1/bootstrap` and receives **User A's full name, email, and wallet balance** straight from London Edge RAM!

   - *Architectural Fix*: Enforce a strict edge gateway rule: **bypass edge storage (`Cache-Control: private, no-store`) whenever `Authorization` or session cookies exist**, unless caching explicitly public anonymous routes where incoming cookies/auth headers are stripped before lookup.

4. **Read-Your-Own-Writes Disappearing Edits Across Global Replicas**:
   - *Trigger*: A customer in Sydney submits a profile or cart update (forwarded to `us-east-1` primary), receives `200 OK`, and their browser immediately reloads `/cart` from the `ap-southeast-2` Sydney read replica (`550 ms` async WAL lag behind Virginia).

   - *Exact Cascade*: Because the WAL bytes are still mid-flight under the Pacific Ocean, the Sydney replica returns the **pre-update cart**, making the item appear to vanish right after adding it!

   - *Architectural Fix*: Return the updated state directly in the `POST/PUT` response payload, and attach a short-lived cookie/token recording the primary's commit **WAL LSN (or `pinned_until = now + 3s`)**. If the local regional replica's replayed LSN is behind the client's LSN, the edge/regional router transparently proxies that read to the primary (or waits `100 ms` for local LSN catch-up).

## Global Placement Verification Checklist & Related Chapters

Before moving any route from a regional cluster to an Anycast Edge runtime, confirm four architecture checks:
- **Maximum `1` WAN Hop Rule**:
  - Trace every `await` inside the edge handler; if any single request makes `>1` sequential network call to a distant home region, move that orchestration back to a co-located regional service.
- **Origin Shield & Coalescing Active**:
  - Confirm `300+` edge PoPs funnel cache misses through a regional shield with `stale-while-revalidate` and `stale-if-error` headers configured.
- **Auth-Gated Cache Bypass**:
  - Run an automated test firing an authenticated `GET` followed immediately by an unauthenticated `GET` to the exact same URL from the same PoP—confirm `CF-Cache-Status` / `X-Cache` returns `BYPASS` or `DYNAMIC` whenever auth credentials exist.
- **Related Architecture Guides**:
  - Pair edge placement with [Browser caches and CDNs](/architecture/29-browser-caches-and-cdns), [Cache stampedes](/architecture/30-cache-stampedes), [Consistency models](/architecture/36-consistency-models), [Active-passive vs active-active regions](/architecture/43-active-passive-vs-active-active-regions), and [Cloudflare and tiered caching](/architecture/76-cloudflare-and-tiered-caching).

### Speed-of-Light Fiber Reference Budget

Keep this physical round-trip latency reference in mind whenever evaluating whether to place compute in an Edge PoP or a Regional Datacenter:

| Network Path | Physical Distance | Minimum Ideal Fiber RTT | Real-World Production RTT |
|---|---|---|---|
| **Same Availability Zone (`Intra-AZ LAN`)** | `< 2 km` | `0.02 ms` | **`0.2 – 0.6 ms`** |
| **Cross-AZ Within Same Region (`us-east-1a ↔ 1b`)** | `15 – 60 km` | `0.3 – 0.6 ms` | **`1.0 – 2.2 ms`** |
| **US East ↔ US West (`Virginia ↔ Oregon`)** | `~3,900 km` | `39 ms` | **`62 – 72 ms`** |
| **US East ↔ Western Europe (`Virginia ↔ Frankfurt`)** | `~6,500 km` | `65 ms` | **`85 – 98 ms`** |
| **US East ↔ Southeast Asia (`Virginia ↔ Singapore`)** | `~15,500 km` (submarine route `~21,000 km`) | `155 – 210 ms` | **`215 – 245 ms`** |

## 💡 Tips & Tricks

- **Latency**: Turn on **HTTP/3 (QUIC)** at your Anycast edge! On packet-lossy mobile 4G/5G networks in dense cities, a single lost TCP packet stalls *every* multiplexed HTTP/2 stream (TCP head-of-line blocking) for a full RTT, whereas QUIC recovers individual UDP streams independently and supports `0-RTT` connection migration when a user walks from Wi-Fi onto cellular.

- **Operations**: Emit **W3C `Server-Timing` headers** on every response (`Server-Timing: edge;dur=3.2, shield;desc="HIT", origin_rtt;dur=0, regional_db;dur=5.8`). Real-User Monitoring (RUM) in the browser can then chart exact edge-vs-WAN-vs-DB latency breakdowns per country and ISP without guesswork!

- **Architecture**: Before paying the operational complexity of active-active multi-region distributed databases, ask whether **Tenant Home-Region Routing (Cell Architecture)** solves 99% of your latency! Lookup `tenant_id → region` in an Edge KV (`<1 ms`), route the request to that tenant's dedicated regional stack (`eu-central-1`, `us-east-1`, or `ap-southeast-1`), and enjoy zero cross-ocean consensus latency and effortless data-residency compliance.

- **Cost**: Price **inter-region WAL/binlog replication and cross-AZ cloud traffic** before spawning read replicas in 12 regions! Streaming `80 MB/s` of heavy write WAL across 6 global regions transfers `~207 TB/month × 6 = 1.24 PB/month` at `$0.02–$0.09/GB` (`$25k–$110k/month`). Deploy database replicas only in 2–4 major continental hubs (`US`, `EU`, `APAC`) and let Anycast Edge PoPs cover the last-mile metro hops.

- **Sizing**: Configure **Surrogate-Key / Cache-Tag purging** (`Surrogate-Key: product-9921 category-shoes`) at the CDN edge so catalog price updates purge only affected objects in `<300 ms` globally, allowing you to safely increase edge `s-maxage` from `30 seconds` to **`24 hours`** and raise cache hit ratios above `98%`!

## ⚠️ Edge Cases & Gotchas

- **Routing Skew**: "Nearest Anycast PoP" means **shortest BGP AS-path / ISP peering cost**, *not* shortest physical GPS distance! Without premium local ISP peering, a user in Chennai can get routed via submarine cable to Marseille or Singapore even when your cloud origin sits 300 km away in Mumbai (`ap-south-1`). Always validate regional p95 RUM by country + ASN (`Autonomous System Number`) rather than trusting PoP map dots.

- **Connection Exhaustion**: Serverless edge isolates do not share a fixed 20-pod connection pool—during a global spike, `4,000` short-lived isolates across `250` PoPs opening direct Postgres connections will annihilate `max_connections` in seconds. Always route edge-to-database traffic through a regional connection multiplexer / HTTP-to-SQL pooling proxy (PgBouncer / Hyperdrive / RDS Proxy).

- **Propagation Lag**: When rotating OAuth/JWT signing keys, Edge KV stores take up to `60 seconds` to propagate the new public JWKS across all 300 PoPs. Always **publish the new public key (`kid`) to Edge KV at least 15 minutes BEFORE** the auth service begins signing tokens with that private key!

- **Replay Hazard**: TLS 1.3 / QUIC `0-RTT` Early Data can be replayed by an on-path network attacker or middlebox retry. **Reject `0-RTT` Early Data with `HTTP 425 Too Early`** at the edge on any `POST`/`PUT`/`DELETE` or state-mutating route!

- **Replica Lag**: Never validate **security revocations, password resets, or wallet balance checks** against an eventually consistent regional read replica or Edge KV without checking staleness bounds—an attacker can exploit a `600 ms` trans-ocean replication window to withdraw funds concurrently across two continents (`double-spend` race)! Always route balance-deducting checks straight to the authoritative primary row lock.

## 🧠 Spot the Architecture Flaw

A global B2B project-management SaaS runs its API and primary PostgreSQL database in **`eu-west-1` (Dublin)** behind **PgBouncer (`pool_mode = transaction`, `default_pool_size = 120` backend Postgres connections)**.
- Loading `/api/workspace` executes **6 sequential SQL queries inside a single `READ COMMITTED` transaction block (`BEGIN ... 6 queries ... COMMIT`)** to ensure a consistent view of workspace permissions and tasks.
- When the API ran inside `eu-west-1` next to Postgres, each SQL query took `1.5 ms` (`9 ms` SQL + `3 ms` app serialization = **`12 ms` total transaction hold time**).
- To *"accelerate North America and Asia,"* the team moves the `/api/workspace` TypeScript handler into **global Edge Functions**, connecting over TLS through a TCP tunnel straight to the Dublin PgBouncer endpoint.
- At 14:00 UTC (**600 RPS** from North America at `95 ms` RTT to Dublin, **200 RPS** from Asia at `210 ms` RTT to Dublin, and **400 RPS** from Europe at `15 ms` RTT to Dublin), **PostgreSQL CPU in Dublin is only `19%`**, yet **`/api/workspace` collapses globally with `504 Gateway Timeout` and PgBouncer `query_wait_timeout`—even for users sitting right in Dublin!**

Use Little's Law ($L = \lambda \times W$) to prove why 19%-CPU Postgres ran out of connections, and describe the exact architectural fix.

<details>
<summary>Check your reasoning</summary>

**The Connection-Pool Math (Little's Law: $L = \lambda \times W$)**:
1. In PgBouncer `transaction` pooling mode, a backend Postgres server connection is pinned from `BEGIN` until `COMMIT` (**all 6 sequential queries + every network RTT in between!**).
2. **Before (Co-located in Dublin)**:
   - Hold time $W = 12\text{ ms} = 0.012\text{ s}$ for all users regardless of continent (ocean RTT happened *outside* the DB transaction between browser and Dublin API!).
   - At `1,200 total global RPS`: $L = 1,200 \times 0.012 = \mathbf{14.4\text{ active Postgres connections}}$ (12% of PgBouncer's `120` pool!).
3. **After (Edge Function Opening a Transaction Across the Ocean — 7 WAN Round Trips including `BEGIN`/`COMMIT` or 6 pipelined round trips)**:
   - North America (`600 RPS`, `95 ms` RTT × 6 round trips + `12 ms`): $W_{\text{NA}} = 0.582\text{ s} \implies L_{\text{NA}} = 600 \times 0.582 = \mathbf{349.2\text{ connections}}$.
   - Asia (`200 RPS`, `210 ms` RTT × 6 round trips + `12 ms`): $W_{\text{APAC}} = 1.272\text{ s} \implies L_{\text{APAC}} = 200 \times 1.272 = \mathbf{254.4\text{ connections}}$.
   - Europe (`400 RPS`, `15 ms` RTT × 6 round trips + `12 ms`): $W_{\text{EU}} = 0.102\text{ s} \implies L_{\text{EU}} = 400 \times 0.102 = \mathbf{40.8\text{ connections}}$.
   - **Total Concurrent Backend Connections Required** = $349.2 + 254.4 + 40.8 = \mathbf{644.4\text{ connections}}$ against a **`120`-connection PgBouncer pool (`5.4×` oversubscribed!)**. Postgres CPU sits idle at `19%` because all `120` backend processes are sleeping on undersea fiber network sockets while `524+` requests queue and time out—starving Dublin users too!

**The Architectural Fix**:
1. **Never Hold a Database Transaction Across WAN Round Trips**: Move the 6-query transaction back into **regional API compute co-located `<1 ms` from the database** (`W` drops back to `12 ms`!).
2. **Deploy Co-Located Regional Read Replicas** in `us-east-1` and `ap-southeast-1` (or geo-home workspaces by region), keeping the Edge Function solely for local TLS/HTTP3 termination, stateless JWT verification, and **1 single coarse-grained HTTP/2 call** to the nearest co-located regional API!

</details>
