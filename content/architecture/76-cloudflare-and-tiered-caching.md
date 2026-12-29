---
title: "Cloudflare and tiered caching"
description: "Protect origin capacity across many edge sites."
section: "Case studies"
tags: ["case studies", "viewer", "local edge", "upper tier", "origin"]
---

# Cloudflare and tiered caching

Suppose you run an origin cluster in `us-east-1` engineered to handle `3,000 requests/sec` and place a global Anycast CDN with **330 edge Points of Presence (PoPs)** in front of it. Everything looks rock solid — until you publish a breaking news homepage, drop a `60 MB` game patch binary, or purge `/api/v2/catalog` during a live livestream event driving `250,000 requests/sec` worldwide.

In a **flat (single-tier) CDN topology**, all 330 edge PoPs operate as independent sibling caches talking directly to your origin. The instant a hot asset's TTL expires (or an engineer clicks Purge), viewers in Tokyo, London, São Paulo, Mumbai, Frankfurt, and Sydney all miss their local PoPs in the same second — and **all 330 PoPs open direct connections to your single origin simultaneously**! Worse, if a large metro PoP houses 100 edge servers without intra-PoP hash routing and request coalescing, thousands of parallel misses punch straight through the CDN, saturate your origin's `10 Gbps` NIC, and knock your backend offline *through* the very CDN deployed to shield it.

[Cloudflare's Tiered Cache architecture](https://developers.cloudflare.com/cache/how-to/tiered-cache/) eliminates global fan-out amplification by structuring edge locations into a **two-tier cache hierarchy** paired with **intra-tier consistent hashing and collapsed forwarding (request coalescing)**: **330 Lower-Tier Edge PoPs** terminate viewer TLS connections within `5–20 ms` for blazing warm hits, while forwarding local cache misses exclusively to a tiny ring of **Upper-Tier Regional Parent PoPs** (or **1 single Smart Upper-Tier PoP** adjacent to your origin) — collapsing 330 potential origin stampede paths down to **1 single coalesced origin fill**.

> **Quick Thought Experiment**: Does inserting an Upper-Tier cache layer between your Lower-Tier edge PoPs and your origin *always* make every single request faster?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No!** On a **warm edge hit** (`~90%` of traffic), latency is identical (`~10 ms` straight from the Local Edge PoP). On an **Upper-Tier hit** (`Lower miss → Upper hit`), latency is much *faster* and cheaper than going all the way into an overloaded origin database. However, on a **true cold miss at every layer** (`Local Edge miss → Upper-Tier miss → Origin`), adding an Upper-Tier introduces an **extra proxy hop**! If you misplace a single US Upper-Tier in front of a Tokyo origin, a cold request in Osaka hair-pins `Osaka → Virginia Upper-Tier → Tokyo Origin` (`+280 ms` detour!). That is why production CDNs place **Smart Upper-Tier parents `1–3 ms` next to the origin metro** (making cold-miss geometric detour `~0 ms`) and **bypass tiered caching entirely for uncacheable `POST` / `private` dynamic routes**.
>
> </details>

::request-flow{notes="Request a public asset with its correct representation key.|Serve a fresh local copy or contact a parent cache.|Combine matching regional misses into fewer upstream requests.|Monitor the residual traffic during simultaneous expiration." actions="Request,Miss,Miss,Hit" fork="2" branch="Edge hit" reason="Bypass upper tiers" steps="Viewer/Local edge/Upper tier/Origin"}
::

::scale-bars{title="Origin-bound share of the 400-Gbps viewer demand" bars="Flat CDN origin egress,12,48 Gbps,24000 origin RPS|Two-tier origin egress,1.8,7.2 Gbps,6.7x origin offload|After 80pct 304 revalidations,0.36,1.44 Gbps,another 5x offload|Flat 60-MB release spike,18,72 Gbps,7.2x over a 10-Gbps NIC|Tiered 60-MB release spike,0.06,240 Mbps,1 coalesced Upper-Tier fetch"}
::

## Production Topology & Component Wiring

A battle-tested global edge & origin-shield pipeline wires **four layers of key normalization, fan-in concentration, and asynchronous revalidation**:

### 1. Anycast Edge Ingress & Representation Key Hygiene
**Viewer Browser/App → BGP Anycast Local Lower-Tier PoP → Pingora / NGINX L7 Edge Proxy**
- BGP Anycast routes every viewer's QUIC (HTTP/3) or TLS 1.3 packet to the topologically closest of **330 Lower-Tier Edge PoPs** (`5–20 ms` RTT), absorbing L3/L4 SYN floods and TLS handshake CPU right at the edge.
- Before touching cache storage, the edge proxy computes a **strictly normalized Cache Key**:
  - Strips marketing/tracking query parameters (`utm_*`, `fbclid`, `gclid`, `_ga`) and sorts remaining functional query parameters (`?category=shoes&page=2`) alphabetically.
  - Normalizes `Accept-Encoding` into explicit canonical representation buckets (`br` for Brotli, `gzip` for legacy clients, `identity` for pre-compressed binaries) rather than keying raw client header strings.
  - Verifies cache eligibility: bypasses shared cache storage whenever incoming requests carry session cookies on dynamic paths (unless explicitly public) or when origin responses carry `Cache-Control: private / no-store` or `Set-Cookie`.

### 2. Intra-PoP Consistent Hashing & Collapsed Forwarding (Cache Lock)
**Ingress Edge Machine → Consistent-Hashed Storage Owner Inside Local PoP**
- A major metro PoP like Frankfurt or Ashburn runs **80–200+ physical servers**. If every server maintained an isolated local disk cache, Frankfurt's hit rate would fracture and Frankfurt alone would fire 150 duplicate origin requests on a cold asset!
- Instead, the ingress server runs **consistent hashing on the normalized cache key** over high-speed internal PoP 100GbE switches to route all requests for Asset `X` inside Frankfurt to **1 single designated PoP cache owner node**.
- On a miss, that owner node acquires an **in-flight Cache Lock (Collapsed Forwarding / Singleflight)**: if 4,000 German viewers request `/patch-v4.bin` within the `80 ms` fill window, Request #1 triggers **1 upstream fetch to the Upper-Tier** while Viewers #2–#4,000 stream bytes concurrently from Request #1's fill buffer as chunks arrive!

### 3. Upper-Tier Parent Concentration & Backbone Routing
**Lower-Tier Edge PoPs → Persistent mTLS Backbone → Smart / Regional Upper-Tier Hub**
- When Frankfurt's Lower-Tier cache misses, it is **forbidden from connecting directly to your origin**.
- Instead, it routes over pre-warmed, multiplexed HTTP/2 backbone connections (with congestion-aware Argo smart routing) to a designated **Upper-Tier Data Center**:
  - **Single-Origin Setup (`us-east-1` Virginia)**: Uses **Smart Tiered Cache** selecting **1–2 mega-capacity Upper-Tier PoPs in Ashburn** (`< 2 ms` from AWS `us-east-1`).
  - **Multi-Region Active-Active Origins (US, EU, APAC)**: Maps European Lower-Tiers to a **Frankfurt/Amsterdam Upper-Tier**, Asian Lower-Tiers to a **Singapore/Tokyo Upper-Tier**, and Americas Lower-Tiers to **Ashburn/San Jose Upper-Tiers**.
- Inside the Upper-Tier PoP, a **second consistent-hash + request-coalescing barrier** merges simultaneous misses arriving from Dublin, Paris, Madrid, Warsaw, and Frankfurt into **1 single HTTP request to your origin**!

### 4. Authenticated Origin Shield & Background Revalidation
**Upper-Tier PoP → mTLS Authenticated Origin Pull → Origin ALB / NGINX → S3 / App Fleet**
- Your origin firewall drops *all* public internet traffic on port `443` except connections presenting a cryptographic **Authenticated Origin Pull mTLS client certificate** from the CDN (preventing attackers from bypassing the CDN via leaked origin IPs!).
- When `s-maxage` expires, **`stale-while-revalidate`** allows both Lower and Upper tiers to immediately serve the warm cached object (`0 ms` viewer wait!) while the Upper-Tier sends **1 asynchronous conditional `If-None-Match: "etag-89a1"`** request to your origin — receiving a **`0-byte 304 Not Modified`** header refresh whenever data hasn't changed!

## Technology Choices & Critical Parameters

| Layer / Mechanism | Production Stack / Policy | Critical Operational Parameters | Failure / Misconfiguration Behavior |
| :--- | :--- | :--- | :--- |
| **Tiered Topology Mode** | **Cloudflare Smart Tiered Cache** (Pingora) / **Fastly Shielding** / **NGINX Two-Tier Varnish** | Single origin: **1 Smart Upper-Tier** (`1–3 ms` from origin); Multi-origin: **Regional Upper-Tier** per origin region; persistent upstream keepalives | Disabling Tiered Cache across 330 PoPs causes a **`330×` origin traffic spike** on every TTL cliff or purge. Picking an Upper-Tier on the wrong continent adds `150–300 ms` hairpin latency to every cache miss. |
| **Cache-Control Contract** | **RFC 9111 + RFC 5861 (`SWR` / `SIE`)** | Dynamic JSON catalogs: `public, s-maxage=60, max-age=15, stale-while-revalidate=300, stale-if-error=86400`; Hashed bundles (`app.8f2c.js`): `public, max-age=31536000, immutable` | Omitting `stale-while-revalidate` forces thousands of live requests to pause synchronously behind `cache_lock` every 60 seconds. Sending `Vary: User-Agent` or `Vary: Cookie` fragments 1 URL into 20,000 keys, tanking hit rate below `5%`! |
| **Collapsed Forwarding & Hit-For-Pass** | **Pingora Cache Lock / Varnish Hit-For-Pass / NGINX `proxy_cache_lock`** | `cache_lock_timeout = 5s`; **mandatory `"Hit-For-Pass"` (`120s` uncacheable key marker)** whenever upstream returns `private / no-store / Set-Cookie`; slice streaming **`4 MB` chunks** | **Catastrophic Serial Queue Bug**: Without `Hit-For-Pass` (such as basic NGINX `proxy_cache_lock` misapplied to a route returning `private`), 2,000 coalesced requests wait in a **single-file serial line** (`Request #1 → 50ms → uncacheable → Request #2 → 50ms...`), causing `100-second` timeouts! |
| **Purge & Invalidation Hygiene** | **Immutable Content Hashes** + **Cache-Tag / Surrogate-Key Soft Purge** | **Soft Purge** (marks object `stale` rather than deleting bytes, triggering graceful background `If-None-Match / SWR` refill!) vs hard delete; TTL jitter `±10%` | Hard **"Purge Everything"** physically deletes terabytes of cached data across Lower and Upper tiers simultaneously, dropping hit ratio to `0.0%` and instantly DDoSing your own origin database and egress NICs! |

## Capacity & Sizing Math

Let us run the exact **residual origin RPS, egress bandwidth, cloud bill savings, and synchronized purge burst math** for a software & media platform serving **200,000 global requests/sec** across **300 Lower-Tier PoPs** with a blended payload size of **`250 KB`** (API feeds, high-res images, and `60 MB` app updates).

### Step-by-Step Multiplicative Miss-Rate & Origin Shield Math

1. **The Non-Linear Math of Residual Miss Rates**:
   - Humans think linearly about percentages (`"88% hit rate vs 98.2% hit rate is pretty much the same, right?"`).
   - Your **origin database and cloud egress invoice** only ever see **`1 - Hit_Rate` (the residual miss rate)**:
     - At `88.0%` hit rate, **`12.0%`** hits your origin.
     - Adding an Upper-Tier that catches `85.0%` of regional misses leaves $0.12 \times (1 - 0.85) = \mathbf{1.8\%}$ hitting your origin — a **`6.67×` drop in origin servers, database read replicas, and AWS/GCP internet egress charges**!
   - Add conditional `ETag` revalidation (`80%` of those `1.8%` TTL refreshes return a `0-byte 304 Not Modified` instead of re-downloading `250 KB`!) and actual origin payload bandwidth drops another **`5×`** down to **`1.44 Gbps`** out of `400 Gbps` viewer demand (**`99.64%` bandwidth offload**!).

| Traffic Scenario / Metric | Flat CDN (`300` Independent PoPs) | Two-Tier CDN (`300` Lower PoPs $\rightarrow$ `6` Regional / `1` Smart Upper Hub) | Net Architectural Gain |
| :--- | :--- | :--- | :--- |
| **Global Viewer Edge Demand** | $200,000\text{ RPS} \times 250\text{ KB} = \mathbf{50\text{ GB/s (400 Gbps)}}$ | $200,000\text{ RPS} \times 250\text{ KB} = \mathbf{50\text{ GB/s (400 Gbps)}}$ | Same viewer throughput |
| **Steady-State Hit Ratios** | Lower-Tier hit rate = **`88%`** (`12%` long-tail PoP misses go straight to origin) | Lower-Tier = **`88%`**; `6` Upper-Tiers absorb **`85%`** of Lower misses: $\text{Miss} = 0.12 \times 0.15 = \mathbf{1.8\%}$ | Global hit ratio climbs from **`88.0%` $\rightarrow$ `98.2%`**! |
| **Residual Steady Origin RPS** | $200,000 \times 12\% = \mathbf{24,000\text{ origin RPS}}$ | $200,000 \times 1.8\% = \mathbf{3,600\text{ origin RPS}}$ | **`6.7×` fewer origin DB/API queries** |
| **Origin Egress Bandwidth & Cost** | $24,000 \times 250\text{ KB} = \mathbf{6.0\text{ GB/s (48 Gbps)}}$ (`~15.5 PB/mo` $\approx$ **`$310,000+/mo`** AWS egress!) | $3,600 \times 250\text{ KB} = \mathbf{0.9\text{ GB/s (7.2 Gbps)}}$ (`1.44 Gbps` after `80%` `304 Not Modified`!) | **Saves `40.8–46.5 Gbps` (`> 13 PB/mo`) origin egress!** |
| **`60 MB` Binary Release Spike (`20,000` Concurrent Users in `2s`)** | Even *with* per-PoP coalescing: `1` fill/PoP $\times 300\text{ PoPs} \times 60\text{ MB} \div 2\text{ s} = \mathbf{9.0\text{ GB/s (72 Gbps!)}}$ $\rightarrow$ **Blows `10 Gbps` origin NIC `7.2×` over!** | With **1 Smart Upper-Tier + Coalescing**: `300` PoPs funnel into `1` Upper-Tier $\rightarrow$ **`1` single `60 MB` origin fetch (`240 Mbps` over `2s`)!** | **`300×` peak origin bandwidth reduction!** |

Study that bottom row carefully: **a `96%` vs `99%` global cache hit ratio doesn't sound dramatic (`+3%`), yet moving from `4%` miss to `1%` miss cuts your origin server fleet and egress bandwidth by `75%` (`4×`) — and moving from 300 flat PoPs to 1 Smart Upper-Tier cuts synchronized expiration spikes by `300×`!**

## Failure Modes: What Happens When You Skip This

### 1. Authenticated Account Takeover via Edge Cache Poisoning (`"Cache Everything"` Trap)
- **Trigger**: During a Black Friday database CPU spike, an engineer creates an emergency CDN Page Rule: **`Match: example.com/api/* → Cache Level: Cache Everything, Edge TTL: 5 minutes`**. Unbeknownst to them, `/api/v1/session/init` reads the `Cookie` header and returns `{ "user_id": 9182, "email": "ceo@client.com", "auth_jwt": "eyJ..." }` without setting a custom per-user cache key — or `/index.html` reflects an unkeyed `X-Forwarded-Host: attacker-cdn.com` header into `<script src="https://attacker-cdn.com/app.js">`.
- **Exact Cascade**: With Tiered Cache active, the blast radius isn't even confined to one city! The first user to miss into the Ashburn Upper-Tier writes their live authenticated JWT (or the attacker's XSS script URL) into the **global Upper-Tier parent slot**. Within milliseconds, **every visitor across 300 global PoPs** pulling from that Upper-Tier logs straight into `ceo@client.com`'s session or executes the attacker's JavaScript!
- **Architectural Fix**: **Never** use blind `"Cache Everything"` overrides on domains or prefixes carrying `Cookie` or `Authorization` headers! Serve public cacheable APIs from a **dedicated cookieless hostname (`public-cdn.example.com`)**, enforce CDN rules that **refuse to cache any response containing `Set-Cookie` or `Cache-Control: private / no-store`**, and strip/ignore untrusted `X-Forwarded-*` headers at origin ingress.

### 2. NGINX `proxy_cache_lock` Head-of-Line Serialization Collapse (Missing Hit-For-Pass)
- **Trigger**: You build a DIY regional Upper-Tier Origin Shield using NGINX (`proxy_cache_lock on; proxy_cache_lock_timeout 10s;`) in front of `/api/feed`. A backend developer deploys a patch that accidentally adds `Set-Cookie: ab_bucket=B` (or `Cache-Control: no-cache`) to `/api/feed` responses — making NGINX treat the response as **uncacheable**.
- **Exact Cascade**: At `5,000 RPS`, 500 concurrent requests arrive in the first `100 ms` for `/api/feed`. NGINX locks the key behind Request #1 (`40 ms` origin fetch). When Request #1 returns `Set-Cookie`, NGINX refuses to store it in the shared cache — and instead of releasing all 499 waiting requests in parallel, standard NGINX `proxy_cache_lock` **lets only Request #2 go next (`+40 ms`), keeping Requests #3–#500 locked**! Parallel concurrency collapses to **`25 RPS` single-file serial execution (`1,000 ms ÷ 40 ms`)**, queuing thousands of sockets until every worker hits `proxy_cache_lock_timeout` (`10s`) and explodes in `504` timeouts!
- **Architectural Fix**: Use a proxy engine supporting **Hit-For-Pass negative-coalescing markers** (Cloudflare Pingora, Varnish `return(pass)` `hit-for-pass`, or Fastly `beresp.cacheable = false` cache-lock bypass) so the instant Request #1 discovers a key is uncacheable, a 2-minute `"do not coalesce this key"` marker releases all queued waiters immediately — and add automated CI integration tests asserting `Cache-Control` and zero `Set-Cookie` on every public CDN endpoint!

### 3. Ad-Campaign Query String & `Vary: User-Agent` Cache Busting
- **Trigger**: Marketing launches a Super Bowl campaign linking to `https://shop.com/launch?utm_source=tv&fbclid=<unique_per_user_token>`, while a legacy Express/Django compression middleware emits `Vary: Accept-Encoding, User-Agent` on `/launch`.
- **Exact Cascade**: Every single human clicking the link has a unique `fbclid` URL *and* one of 12,000 browser `User-Agent` strings! Even with a Smart Upper-Tier PoP, `100%` of requests have unique cache keys — dropping both Lower-Tier and Upper-Tier hit rates to **`0.0%`**, bypassing request coalescing completely, evicting warm static CSS/JS files out of Upper-Tier SSDs, and slamming `200,000 RPS` directly into the origin!
- **Architectural Fix**: Configure CDN **Query String Sort & Allowlist Mode** (include *only* known functional parameters like `page`, `lang`, `q` in the cache key, stripping all unknown tracking params automatically!), strip `Vary: User-Agent` at the origin/edge, and restrict `Vary` strictly to normalized **`Accept-Encoding`** (plus `Accept` if serving WebP/AVIF content negotiation).

### 4. SPA Deployment Skew + Cached `404 Not Found` Poisoning
- **Trigger**: During a Kubernetes rolling deploy of a React/Vue Single-Page App, New Pod B serves updated `index.html` referencing `<script src="/assets/main.9d4e1a.js">`, while Old Pod A (still taking `50%` of origin ALB traffic for 30 seconds!) does *not* have `main.9d4e1a.js` in its container filesystem! A user gets `index.html` from Pod B, requests `/assets/main.9d4e1a.js`, misses through the Upper-Tier, lands on Old Pod A, and Old Pod A returns **`404 Not Found`**!
- **Exact Cascade**: By default, many CDNs (including Cloudflare standard status-code TTL defaults) **positively cache `404 Not Found` responses for `3 to 5 minutes`** to protect origins from broken-link scans! Because the `404` is now cached inside the **Upper-Tier parent**, even after Old Pod A terminates 30 seconds later, **100% of users worldwide receive a white-screen broken app (`404` on `main.9d4e1a.js`) for the entire next 5 minutes**!
- **Architectural Fix**: **Never** serve hashed static assets (`/assets/*`) out of rolling stateful app containers! Upload immutable fingerprinted bundles to **object storage (`S3 / GCS / R2`) *before* deploying `index.html`**, set `Cache-Control: no-store` or `s-maxage=5` on `404` responses under `/assets/*`, and serve `index.html` with `s-maxage=30, stale-while-revalidate=60`.

## 💡 Tips & Tricks

- **Resilience**: Pair short freshness TTLs (`s-maxage=30`) with long **`stale-while-revalidate=300`** and **`stale-if-error=86400`**. Users experience `100%` instant cache hits without periodic TTL latency spikes, and if your origin suffers a 45-minute AWS RDS failover outage, your public storefront and catalog APIs stay `100%` online serving warm cached content with zero `5xx` errors!
- **Large Files**: Enable **Byte-Range Slice Caching (`4 MB` chunks)** whenever caching video segments, ISO installers, mobile game assets, or ML weights (`> 20 MB`). Without chunk slicing, a mobile client disconnecting 5% into a `2 GB` download either aborts the Upper-Tier cache fill or forces edge proxies to buffer gigabytes in RAM before forwarding byte 1.
- **Invalidation**: Prefer **Soft Purge (Mark Stale)** by **Cache-Tag (`Cache-Tag: product-441, category-shoes`)** over hard purge deletion! Soft-purging marks matching keys expired while *keeping the stale bytes on disk*, allowing `stale-while-revalidate` + Upper-Tier request coalescing to refresh your origin smoothly via `1` background `If-None-Match` check per key instead of blocking live viewers!
- **Metrics**: Never let an executive dashboard lull you to sleep with *"97% Global CDN Cache Hit Ratio!"* Track **Residual Origin RPS**, **Origin Egress Mbps**, and **Conditional Upper-Tier Hit Ratio (`Upper_Hits ÷ Upper_Requests`)** — dropping from `99%` global hit ratio to `97%` global hit ratio **triples (`3×`) load on your origin servers**!
- **Dynamic Bypass**: Exclude non-cacheable dynamic API routes (`/api/private/*`, GraphQL `POST`, WebSockets, checkout mutations) from Tiered Cache routing rules so authenticated traffic takes the fastest direct Anycast/Argo network path without transiting an Upper-Tier cache node.

## ⚠️ Edge Cases & Gotchas

- **Multi-Origin Geo-Steering Mismatch With Single Upper-Tier**: If you run 3 regional origins (`US`, `EU`, `Tokyo`) with GeoDNS steering, enabling a **single global Upper-Tier in Virginia** breaks geo-locality: a Tokyo cache miss routes `Tokyo Lower-Tier → Virginia Upper-Tier → US Origin` (`+180 ms` trans-Pacific RTT + serving US regional data to Japan!). When operating multi-region origins, always configure **Regional Tiered Cache** (or include the target origin region tag in routing) so each continent's Lower-Tiers miss into their *own* continent's Upper-Tier!
- **Synchronized Hourly Cron Expiration Cliffs**: If a backend batch job regenerates 100,000 stock-quote or weather JSON files at `:00` of every hour with `Expires: <next_hour>:00:00 GMT`, all 100,000 URLs expire at the **exact same millisecond**, overwhelming even a single Upper-Tier's origin connection pool! Always apply **random TTL jitter (`s-maxage = 3600 + random(0..300)`)**.
- **CORS `Origin` Header Caching Bug (`Missing Vary: Origin`)**: Suppose `https://web.example.com` fetches `https://cdn.example.com/fonts/brand.woff2` and your origin dynamically echoes `Access-Control-Allow-Origin: https://web.example.com` *without* returning `Vary: Origin`. When `https://admin.example.com` later requests that same font, the Upper-Tier serves the cached response carrying `Access-Control-Allow-Origin: https://web.example.com` — and the browser **blocks the font with a CORS security failure**! Either emit `Access-Control-Allow-Origin: *` on public static assets or explicitly include `Vary: Origin`.
- **Double Compression or Raw Brotli Served to Legacy Clients**: If your origin compresses responses to Brotli (`Content-Encoding: br`) *without* sending `Vary: Accept-Encoding` (and CDN auto-decompression isn't enabled), an old embedded IoT/Python client sending `Accept-Encoding: gzip` receives cached raw Brotli bytes it cannot decode! Always enforce `Vary: Accept-Encoding` and let the CDN normalize encoding variants cleanly.
- **Signed URLs / Presigned S3 Query Tokens Defeating Shared Cache**: Serving public assets with per-user expiring AWS S3 presigned query strings (`?X-Amz-Signature=<unique_per_request_hmac>&X-Amz-Expires=300`) gives every single user a distinct URL, dropping Upper-Tier cache hit rate to **`0%`**! Validate short-lived edge access tokens inside a **CDN Edge Worker / Signed Cookie** *before* cache lookup, stripping the signature from the normalized cache key so all authorized viewers share **1 single cached object**!
- **HTTP `200 OK` Wrapping GraphQL / Application Errors**: If an overloaded origin GraphQL or RPC server returns HTTP **`200 OK`** with body `{ "errors": [{ "message": "Database connection timeout" }] }` alongside a cacheable `s-maxage=300` header, both Lower and Upper tiers happily cache the database outage JSON for 5 minutes! Never emit `public, s-maxage` headers when application-level partial or fatal errors occur.
- **Origin Keepalive Pool Exhaustion From `Connection: close`**: Even when Upper-Tier concentration cuts origin RPS down to `2,000 RPS`, misconfiguring your origin NGINX (`keepalive_requests 100` too low or omitting upstream HTTP/1.1 `Connection: ""` / HTTP/2 multiplexing) forces constant TCP + mTLS handshakes between the Upper-Tier and your origin ALB. Set origin `keepalive_requests 10000` and `keepalive_timeout 65s` (`> CDN idle pool timeout`).

## 🧠 Spot the Architecture Flaw

A live cricket & football streaming service expects **500,000 requests/sec** across **280 global CDN edge PoPs** for its `/api/v1/live-match-state` endpoint (`15 KB` JSON). Their single origin Kubernetes cluster in **Mumbai (`ap-south-1`)** maxes out at **`2,000 RPS`** before Redis/Postgres and pod CPU saturate.

An engineer configures their CDN as follows:
1. Enables **Single Global Upper-Tier Cache** pinned in **Ashburn, Virginia (`us-east`)** (`~190 ms` RTT from Mumbai!).
2. Sets `Cache-Control: public, s-maxage=4` (strict 4-second live score updates, **no `stale-while-revalidate`**).
3. Leaves their Express.js middleware emitting `Vary: Accept-Encoding, User-Agent`.
4. Push notifications send users to `https://api.sports.example/api/v1/live-match-state?match=ind-aus&push_uid=<per_device_uuid>` with default CDN query-string caching enabled.

**Show mathematically why the Mumbai origin dies instantaneously at `> 400,000 RPS`, explain the secondary latency bug even after fixing cache keys, and give the exact 4-step Principal fix to keep Mumbai origin load below `2 RPS` with `< 20 ms` global viewer latency.**

<details>
<summary>Check your reasoning</summary>

1. **`push_uid=<per_device_uuid>` + `Vary: User-Agent` Annihilates Both Cache Tiers (`> 450,000 RPS` Hits Mumbai Origin!)**:
   - Including a unique per-device `push_uid` query parameter plus 10,000+ raw `User-Agent` permutations inside the cache key guarantees nearly **every viewer generates a unique cache key (`~0%` hit rate at both Lower and Upper tiers, `0%` request coalescing!)**. Over **`450,000 RPS` (`6.75 GB/s` / `54 Gbps`)** slams into the `2,000 RPS` Mumbai origin — an instant **`225×` catastrophic outage**!
2. **Wrong-Continent Upper-Tier Hairpin (`+380 ms` Cold Detour for Indian Viewers!) + Missing `SWR` 4-Second Freezes**:
   - Even after fixing cache keys, pinning the single Upper-Tier in **Virginia (`us-east`)** when the origin is in **Mumbai (`ap-south-1`)** forces an Indian viewer's cache miss in Delhi/Mumbai to travel **`Mumbai Edge → Virginia Upper-Tier (190 ms) → Mumbai Origin (190 ms) = +380 ms` trans-global hairpin**!
   - And because `s-maxage=4` lacks `stale-while-revalidate`, every 4.0 seconds all 280 PoPs pause live viewer requests synchronously behind `cache_lock` waiting for that `380 ms` global round-trip!

**The 4-Step Principal Fix**:
1. **Sanitize the Cache Key**: Configure edge query-string allowlisting to keep **only `?match=`** (stripping `push_uid` and `utm_*`), delete `Vary: User-Agent`, and normalize `Accept-Encoding` into `{br, gzip}` (**maximum `2` cache keys per match globally!**).
2. **Move Smart Upper-Tier Next to Origin (Mumbai `ap-south` Upper-Tier PoP)**: Co-locate the single Smart Upper-Tier inside Mumbai (`~2 ms` from `ap-south-1` origin), eliminating the `380 ms` Virginia hairpin while keeping a `280 : 1` PoP fan-in shield.
3. **Enable `stale-while-revalidate=20, stale-if-error=3600` alongside `s-maxage=4`**: All 500,000 viewers/sec receive warm `< 15 ms` local edge responses continuously with **zero 4-second synchronous lock stalls**, while background refreshes update scores every 4 seconds.
4. **Resulting Origin Math**: `2` encoding variants (`br`, `gzip`) coalesced through `1` Mumbai Upper-Tier refreshing every `4` seconds = **$2 \div 4\text{ s} = \mathbf{0.5\text{ requests/sec}}$ (`< 1 RPS`!)** hitting the Mumbai origin across **500,000 live viewers/sec**!

</details>

### Two-Tier Cache Walk: Cold Miss vs Regional Hit vs Local Warm Hit

| Request Path Scenario | Hops Traversed | Typical Viewer Latency | Origin Load Generated |
| :--- | :--- | :--- | :--- |
| **1. Warm Local Edge Hit (`~88–92%` of traffic)** | `Viewer → Local Lower-Tier PoP` | **`6–18 ms`** | **`0` requests, `0` bytes** |
| **2. Regional Upper-Tier Hit (`~8–10%` of traffic)** | `Viewer → Local PoP (miss) → Upper-Tier Parent (hit)` | **`22–55 ms`** (fast CDN fiber backbone) | **`0` requests, `0` bytes** |
| **3. `SWR` Background Refresh (`s-maxage` expired)** | `Viewer ← Stale Local/Upper Hit` (`Async Upper-Tier → Origin If-None-Match`) | **`6–18 ms`** (`0 ms` viewer block!) | **`1` coalesced `304` (`0 B` body) or `200` fill** |
| **4. True Global Cold Miss (`< 0.5%` brand-new URL)** | `Viewer → Local PoP → Smart Upper-Tier → Origin` | **`45–160 ms`** (1 coalesced fill globally) | **`1` single origin fetch worldwide** |

### Production `Cache-Control` Header Playbook

| Asset / Endpoint Archetype | Recommended `Cache-Control` Header | Tiered Cache Routing | Invalidation Mechanism |
| :--- | :--- | :--- | :--- |
| **Hashed Static Bundles (`app.9f3a.js`, `.woff2`)** | `public, max-age=31536000, immutable` | **Enabled** (Smart / Regional Upper-Tier) | None needed — new build produces new URL hash |
| **HTML App Shell (`index.html`)** | `public, max-age=0, s-maxage=30, stale-while-revalidate=60, stale-if-error=86400` | **Enabled** (Smart Upper-Tier) | Automatic 30s SWR roll-forward or instant soft purge |
| **Public Live JSON Feeds (`/api/catalog`, `/scores`)** | `public, max-age=5, s-maxage=15, stale-while-revalidate=120, stale-if-error=3600` | **Enabled** (Cookieless domain + query allowlist!) | Background SWR + `Cache-Tag` soft purge on edit |
| **Large Media & Patch Binaries (`> 20 MB`)** | `public, max-age=86400, s-maxage=604800` + `Accept-Ranges: bytes` (`4 MB` slice mode) | **Enabled** (1 Smart Upper-Tier + slice coalescing) | Versioned path (`/releases/v4.2.1/patch.bin`) |
| **Authenticated User Data (`/api/me`, `POST /checkout`)** | `private, no-store, no-cache, must-revalidate` | **Bypassed** (Direct low-latency Argo path to origin) | Never cached at shared CDN tiers |

### Edge & Origin Shield Hardening Checklist

- **Cache Key Allowlisting**: Strip ad-tracking parameters (`utm_*`, `fbclid`, `gclid`), ban `Vary: User-Agent`, and normalize `Accept-Encoding` into `{br, gzip, identity}` before computing cache hashes.
- **Origin-Adjacent Upper Tier**: Place a single Smart Upper-Tier `1–3 ms` next to single-region origins, or Regional Upper-Tiers matched `1:1` per active-active origin continent, bypassing Tiered Cache for `private` / `POST` traffic.
- **Hit-For-Pass Coalescing**: Pair request coalescing (`cache_lock`) with `Hit-For-Pass` negative markers so an unexpectedly uncacheable response never serializes thousands of concurrent viewers into a single-file timeout queue.
- **Soft Purge + Authenticated Pulls**: Upload hashed static assets to S3/R2 *before* swapping `index.html`, cap `404` negative TTLs to `<= 10s`, invalidate via `Cache-Tag` soft purges with `stale-while-revalidate`, and block direct origin bypasses using mTLS Authenticated Origin Pulls.

**Related lessons** · [Browser caches and CDNs](/architecture/29-browser-caches-and-cdns) · [Cache-aside and invalidation](/architecture/27-cache-aside-and-invalidation) · [Cache stampedes](/architecture/30-cache-stampedes) · [API gateways](/architecture/59-api-gateways)
