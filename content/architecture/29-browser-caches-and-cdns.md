---
title: "Browser caches and CDNs"
description: "Serve immutable assets near the viewer."
section: "Caching"
tags: ["caching", "browser", "edge cache", "regional cache", "origin"]
---

# Browser caches and CDNs

💡 **In plain English**: A browser cache lives inside each user's laptop — you cannot remotely purge it, ever. A CDN edge cache lives in 300 cities worldwide — you *can* purge it in 150 ms. The single most important rule: immutable content-hashed assets get `max-age=31536000, immutable`; entry HTML gets `max-age=0, s-maxage=60` so deploys propagate in 60s while browsers never get stuck with a stale shell.

At `09:00 UTC`, your engineering team deploys a polished checkout redesign to a global learning site serving 250,000 active readers. Within three minutes, Sentry explodes with thousands of `ChunkLoadError: Loading chunk 482 failed` crashes. Students in Tokyo, São Paulo, and Frankfurt who opened a lesson five minutes before the deploy—or whose browsers cached yesterday's HTML shell—click "Enroll," prompting their browser to fetch `/static/checkout.a1b2c3.js`. Because your CI/CD pipeline replaced `/dist` inside the new container image with `/static/checkout.f9e8d7.js` and deleted the old files, the origin returns `404 Not Found`—or worse, an SPA fallback `index.html` with `text/html` MIME type that crashes the JavaScript parser on the spot.

### You can purge the edge only

A Principal Architect treats browser caches and Content Delivery Networks (CDNs) as a **globally distributed, eventually consistent storage tier where browser state cannot be remotely revoked**.

Calling "Purge Cache" in Cloudflare, Fastly, or CloudFront clears **edge servers**, never the private disk cache sitting inside two million user laptops! Once you send `Cache-Control: max-age=31536000` to a browser, that browser will not even send a network packet for that URL for a full year.

Mastering edge architecture requires coordinating four mechanisms together:
- **Content-hashed immutable URLs** (`app.8f3d2a1c.js`) for versioned static assets.
- **Short edge TTLs + instant background revalidation** (`max-age=0, s-maxage=60, stale-while-revalidate=300`) for HTML entry documents that point to those hashed filenames.
- **Tiered Caching (Origin Shielding) + Request Collapsing** so 300 global edge cities never stampede your origin simultaneously.
- **Multi-version additive asset retention** in object storage so older live HTML tabs never hit broken chunk links during or after a deploy.

Quick thought experiment: your CDN operates **300 global Points of Presence (PoPs)**, and every PoP has local request collapsing enabled. When a shared 5 MB course preview bundle expires at `12:00:00`, why can your origin still get hit by **300 simultaneous downloads (`1.5 GB/s` burst)**—and what topology change drops that to **1**?

<details>
<summary>Check your reasoning</summary>

Without **Tiered Caching (Origin Shielding)**, each of the 300 Edge PoPs deduplicates concurrent misses *only among viewers in its own city*—so Tokyo, London, Mumbai, and 297 other PoPs each forward **1 upstream miss simultaneously** to your origin (`300 × 5 MB = 1.5 GB` burst). Routing all Edge PoP misses through **1 designated Regional Cache / Origin Shield PoP** located next to your cloud region collapses all 300 city misses into **1 single origin fetch**.

</details>

::request-flow{notes="Check whether a local response is still fresh.|Use a shared copy only for appropriate public content.|Combine misses from multiple edges before contacting origin.|Publish immutable versions and keep old assets reachable." actions="Request,Miss,Miss,Hit" fork="2" branch="Viewer response" reason="Serve a local hit" steps="Browser/Edge cache/Regional cache/Origin"}
::

::mask-matrix{title="The same miss through four cache tiers (no shield vs origin shield)" columns="Browser cache, Edge PoP, Origin Shield, Origin S3 and SSR" rows="Best-case response,good;fresh immutable asset served in under 0.2 ms,warn;hit served over a 5-20 ms RTT,good;warm copy without an origin trip,idle;no request arrives|On a local miss,warn;one conditional request goes out,good;collapses 1200 viewers into 1 upstream request,good;collapses 300 PoPs into 1 origin fetch,bad;300 simultaneous fetches at a 1.5 GB/s burst"}
::

## Production Topology & Component Wiring

A high-scale web delivery pipeline wires four distinct caching tiers from the viewer's screen inward to object storage and dynamic compute:

### 1. Tier 1 — Browser Memory & Disk Cache (Private Per-Device)
- Before touching the Wi-Fi or cellular radio, the browser checks its in-process memory cache (for active tab sub-resources) and persistent disk cache.
- If an asset carries a fresh `max-age` (e.g., `max-age=31536000, immutable`), the browser resolves it in **`< 0.2 ms` with zero network packets**.
- Once `max-age` expires (or when `max-age=0` / `no-cache` is set), the browser sends a lightweight conditional request carrying `If-None-Match: "etag-v42"`.
- If the content has not changed, the edge replies **`304 Not Modified`** (~300 bytes of headers, zero body transfer), refreshing the browser's timer without re-downloading megabytes.

### 2. Tier 2 — Anycast Edge PoP (Cloudflare / Fastly / CloudFront Edge)
- BGP Anycast routes each viewer to the topologically closest Edge PoP (typically **5–20 ms RTT** away), terminating TLS 1.3 and HTTP/3 (QUIC) right in the viewer's metro area so TCP and TLS handshakes never cross oceans.
- The Edge PoP looks up a strictly normalized **Cache Key** (`scheme + host + path + normalized Accept-Encoding + allowlisted query params`) on local NVMe SSDs and hot RAM tiers.
- **Edge Request Collapsing (Lock-on-Miss)**: If 1,200 viewers in Mumbai ask for a cold public course page in the same 80 ms window, the PoP parks 1,199 readers on a local wait queue while sending **1 single upstream request**.

### 3. Tier 3 — Regional Cache / Origin Shield (Single Parent Funnel)
- Instead of allowing 300 global Edge PoPs to open direct connections into your VPC, every Edge miss funnels through an **Origin Shield PoP** in the exact metro region hosting your origin (e.g., Ashburn `us-east-1` or Frankfurt `eu-central-1`).
- The Shield maintains a much larger working-set SSD cache, keeps warm persistent HTTP/2 keepalive pools to your origin, and collapses misses across **all 300 global edges into 1 single origin request**.
- Read the [Cloudflare and tiered caching case study](/architecture/76-cloudflare-and-tiered-caching) to see how multi-tier topologies absorb massive global flash crowds without overloading regional origins.

### 4. Tier 4 — Split Origin (Object Storage for Static Bundles + Envoy/App Fleet for Dynamic HTML)
- `/_assets/*` (JS, CSS, fonts, images, media segments) routes straight from Origin Shield to **Amazon S3 / Cloudflare R2 / GCS**.
- CI/CD pipelines upload fingerprinted build artifacts **additively** *before* rolling application pods, retaining historical asset hashes for **30–60 days** via bucket lifecycle rules so active user tabs never hit missing chunks.
- HTML pages and public catalog APIs route through Envoy to stateless SSR/API pods, separating private browser freshness (`max-age`) from shared CDN freshness (`s-maxage`).

## Technology Choices & Critical Parameters

Every response class requires an explicit header contract. Mixing `max-age` and `s-maxage` carelessly is one of the fastest ways to cause either an origin outage or a cross-user privacy leak:

| Response Class | Exact `Cache-Control` & Validation Headers | Cache Key & `Vary` Policy | Why It Works & What Breaks at the Limit |
|---|---|---|---|
| **Content-Hashed Bundles** (`app.8f3d2a1c.js`, `.css`, `.woff2`) | `public, max-age=31536000, immutable` | `host + path + Accept-Encoding` (`br`, `gzip`) — ignore all cookies & query strings | Safe for 365 days because **changing 1 byte changes the URL hash**. `immutable` prevents browsers from sending conditional `304` checks on reload. **Fatal if applied to unhashed `/app.js`!** |
| **HTML Entry Shell / Public SSR Pages** (`/courses/system-design`) | `public, max-age=0, s-maxage=60, stale-while-revalidate=300, stale-if-error=86400` + `ETag` | `host + path + allowlisted query params` (`lang`, `page`; **strip `utm_*`, `fbclid`, `gclid`!**) | Browsers always check the edge (`max-age=0`) so deploys roll out within 60s, while CDN serves from edge RAM (`s-maxage=60`), refreshes silently in background (`300s`), and rides out a 24h origin crash (`stale-if-error`). |
| **Public Catalog / Docs JSON** (`/api/v1/catalog`) | `public, max-age=15, s-maxage=120, stale-while-revalidate=60` + `Cache-Tag: catalog course-42` | `host + path + sorted allowlisted params` + `Vary: Accept-Encoding` | `Cache-Tag` (Cloudflare) / `Surrogate-Key` (Fastly) lets editors purge **only `course-42`** globally in `< 150 ms` on update without flushing unrelated pages. |
| **Authenticated / Personalized Routes** (`/api/v1/me`, `/checkout`) | `private, no-store` (or `private, no-cache` + `ETag` for non-sensitive user prefs) | **Bypass shared CDN cache completely** whenever `Authorization` or session cookie is used | Accidentally emitting `public` or `s-maxage` on an authenticated endpoint stores User A's private profile at the Edge PoP and serves it to User B (**Web Cache Deception / GDPR breach**). |

### Decoding `Cache-Control` Directives Without Ambiguity

Many outages happen because engineers confuse `no-cache` with `no-store`, or forget who reads `s-maxage`:

- **`max-age=N`**: Freshness lifetime in seconds obeyed by **both** private browsers and shared CDN caches (unless overridden for CDNs by `s-maxage`).
- **`s-maxage=N` (Shared Max-Age)**: Overrides `max-age` **exclusively for shared proxies and CDNs**. Pairing `max-age=0, s-maxage=300` keeps the CDN edge hot for 5 minutes while ensuring browsers never get stuck with an unpurgeable local copy!
- **`no-cache` (Misnamed!)**: Does **NOT** mean "do not store"! It means **"you may store this response, and you MUST revalidate with `If-None-Match` (`304`) before serving it."** Great for `index.html` when paired with strong `ETag`s.
- **`no-store`**: The true **"never write these bytes to disk or RAM anywhere"** directive—mandatory for banking tokens, PII responses, and authenticated secrets.
- **`immutable`**: Instructs browsers not to send wasteful `If-None-Match` conditional checks even when the user clicks the browser Reload button. Only ever combine `immutable` with cryptographic content hashes in the filename!

### Zero-Downtime Atomic Multi-Tier Deployment Sequence

To deploy frontend + backend updates 50 times a day with **zero `404` chunk errors**:
1. **Upload New Hashed Static Assets First**: Sync `/_assets/app.<new_hash>.js` and `.css` additively to S3/R2 (leaving the last 30–60 days of `<old_hash>` files untouched in the bucket!).
2. **Roll Backend / SSR Pods**: Roll out new application pods referencing `<new_hash>` in their rendered HTML manifest. During the 3-minute rollout, old pods refer to `<old_hash>` (exists in S3!) and new pods refer to `<new_hash>` (also exists in S3!).
3. **Soft-Expire HTML Tag at the CDN**: Trigger a **soft purge** (marking cached HTML entries *stale* rather than hard-deleting them!) so `stale-while-revalidate` refreshes every Edge PoP through the Origin Shield smoothly with zero origin spike.

## Capacity & Sizing Math

Let us run the exact bandwidth, request rate, and cloud egress cost math for a major course launch where **250,000 visitors** load the platform over **1 hour** (with a peak 5-minute surge at **4× the hourly average rate**):

- **Payload per Cold Visitor**:
  - `15 KB` Brotli-compressed HTML shell
  - `1.80 MB` across 8 fingerprinted JS/CSS/font bundles
  - `3.20 MB` across 4 hero diagrams and preview assets
  - **Total per cold visitor** = **`5.015 MB`** across **`13` HTTP requests**.

### Step 1: Total Viewer Demand at the Edge
- **Hourly Data Volume**: `250,000 visitors × 5.015 MB =` **`1,253.75 GB (~1.25 TB/hour)`**.
- **Peak 5-Minute Edge Bandwidth (`4×` burst)**: `(1,253.75 GB / 3,600 s) × 4 = 1.393 GB/s =` **`11.14 Gbps`**.
- **Peak 5-Minute Edge Request Rate**: `(250,000 × 13 req / 3,600 s) × 4 =` **`3,611 req/s`**.

### Step 2: Origin Impact Comparison

| Metric | Scenario A: Unoptimized Edge (Default Query Strings + No Origin Shield, 20% Hit Ratio) | Scenario B: Fingerprinted S3 + Query Allowlist + Origin Shield (99.6% Byte Hit Ratio) | Engineering Impact |
|---|---|---|---|
| **Static Bundle Origin Fetches** | ~800 Gbps-seconds wasted via `fbclid`/300-PoP misses | Each of 50 unique files fetched **once** by Origin Shield = **`50 MB` total** (`99.996%` hit rate) | S3 sees virtually zero load regardless of viral spikes. |
| **Dynamic HTML Origin Rate** (`40` unique course URLs, `s-maxage=60`) | `2,500+ SSR req/s` hitting Node/Python + Postgres | Origin Shield refreshes 40 pages once/min = **`0.67 req/s`** (`10 KB/s`) | **3,700× reduction** in SSR compute & database queries! |
| **Peak Origin Egress Bandwidth** | **`8.91 Gbps`** (saturates 10 Gbps instance NICs!) | **`< 2 Mbps`** steady-state (`45 Mbps` for 1 second right after deploy) | Zero NIC saturation; runs comfortably on 2 small HA pods. |
| **30-Day AWS Origin Egress Bill** (if 1 launch window/day @ `$0.085/GB`) | `30 TB/mo × $85/TB =` **`$2,550 / month`** (+ 25 autoscaled SSR VMs) | `< 10 GB/mo` origin-to-shield egress = **`< $1 / month`** (zero-egress with R2 / CloudFront-to-S3!) | Cuts origin infrastructure and egress bills by **> 98%**. |

## Failure Modes: What Happens When You Skip This

### 1. SPA Deployment Skew + Poisoned `immutable` Fallback (`Unexpected token '<'`)
- **Trigger**: Your deployment swaps old pods for new pods serving static chunks from local container disk, configures NGINX `try_files $uri /index.html;` across the whole server, puts `max-age=31536000, immutable` on `/static/*`, and runs "Purge All CDN Cache" after deploy.
- **Exact Cascade**: Browsers with tabs opened 5 minutes earlier still reference old chunk `/static/settings.22bb33.js`. When clicked, the purged CDN misses and forwards `/static/settings.22bb33.js` to a new pod where `22bb33.js` no longer exists. NGINX's `try_files` falls back to `/index.html` with **`200 OK`**—and because the URL matched `/static/*`, stamps `max-age=31536000, immutable` onto HTML bytes! Both the CDN and browser permanently cache `index.html` as a JavaScript module for 365 days!
- **Architectural Fix**: Serve static `/static/*` or `/_assets/*` strictly from **object storage (S3/R2)** populated additively *before* rolling app pods, retain old hashed files for **30–60 days**, return an explicit **`404 Not Found` with `Cache-Control: no-store`** for any missing `/static/*` asset (never fall back to `/index.html` on asset prefixes!), and catch chunk load errors in the frontend router to trigger a clean page navigation to the new HTML shell.

### 2. Marketing Ad-Click Query-String DDoS (Cache Key Fragmentation)
- **Trigger**: Growth launches an Instagram/Google ad campaign sending 120,000 visitors with unique per-click URLs (`/?utm_campaign=launch&fbclid=IwAR_unique_9482734...`), while your CDN uses its default "Cache Everything Including All Query Parameters" key policy.
- **Exact Cascade**: Because `fbclid` is unique per click, **120,000 requests for the exact same public homepage become 120,000 unique cache keys and 120,000 cache misses**. Every single request bypasses both Edge and Origin Shield straight into your SSR pods and PostgreSQL database, causing 100% CPU saturation and `502 Bad Gateway` outages within 15 seconds.
- **Architectural Fix**: Switch the CDN cache-key policy on public pages to an **Explicit Query Parameter Allowlist** (strip all query params before cache lookup except functional keys like `page`, `q`, `sort`), and sort allowlisted parameters alphabetically at the edge (`?b=2&a=1` → `?a=1&b=2`). Client-side analytics scripts in the browser still read the original `window.location.search` `fbclid` unchanged!

### 3. `Vary: User-Agent` or `Vary: Cookie` Silently Destroying Hit Ratio
- **Trigger**: An authentication or analytics middleware attaches `Vary: Cookie` (or a responsive layout helper attaches raw `Vary: User-Agent`) onto public HTTP responses.
- **Exact Cascade**: Because there are tens of thousands of minor `User-Agent` browser build strings and every returning visitor carries unique `_ga` or `ab_test` cookies, the CDN fractures each URL into hundreds of thousands of single-viewer cache entries. Edge hit ratio collapses below 4% and SSD eviction churn evicts genuinely shared assets.
- **Architectural Fix**: Audit production response headers in CI to ensure public routes emit **only `Vary: Accept-Encoding`** (which CDNs normalize cleanly to `br`, `gzip`, or `identity`). Strip non-session cookies at the edge before forwarding public routes, and if server-rendered HTML genuinely differs by mobile vs desktop, normalize to a two-state edge header (`Sec-CH-UA-Mobile` `?0`/`?1`) rather than raw `User-Agent`.

### 4. Web Cache Deception & Authenticated PII Leaks
- **Trigger**: A backend returns `200 OK` user profile HTML on wildcard routes like `/account/settings/avatar.css` (ignoring the trailing `.css` in an overly permissive router), while a naive CDN rule says *"If URL ends in `.css` or `.js`, force-cache for 7 days (`Cache-Control` override)!"*
- **Exact Cascade**: An attacker sends a logged-in victim a link to `https://app.co/account/settings/leak.css`. The victim's browser visits with their session cookie; the origin renders their private settings page with API keys and home address; and the CDN caches that response publicly under `/account/settings/leak.css` for the attacker to download!
- **Architectural Fix**: Never write CDN path-extension caching overrides (`*.css`) that ignore origin `Cache-Control: private, no-store` or `Set-Cookie` headers! Enforce strict framework routing (rejecting trailing path garbage with `404`), and configure the CDN edge to **never store** any response when the origin emits `private`, `no-store`, or `Set-Cookie`.

### 5. Unkeyed Header Cache Poisoning (`X-Forwarded-Host`)
- **Trigger**: Your SSR app builds absolute asset URLs using an unvalidated `X-Forwarded-Host` or `X-Original-URL` request header (`<script src="https://${req.headers['x-forwarded-host']}/bundle.js">`), while `X-Forwarded-Host` is **not** part of the CDN's cache key.
- **Exact Cascade**: An attacker sends `GET /?cb=1` (or waits for `/` to expire) with `X-Forwarded-Host: attacker.example`. Your origin renders HTML loading scripts from `attacker.example`, and the CDN caches that poisoned HTML for `/` and serves XSS malware to every subsequent visitor!
- **Architectural Fix**: Strip or overwrite untrusted `X-Forwarded-*` headers strictly at your trusted outer edge proxy, hardcode canonical `PUBLIC_ASSET_BASE_URL` in environment config rather than echoing request headers into HTML, and validate `Host` against an explicit allowlist.

## 💡 Tips & Tricks

- **Latency**: Pair `s-maxage=60` with **`stale-while-revalidate=300`** on dynamic public HTML and catalog endpoints; viewers hitting an expired edge entry at second `61` still get an instant **5 ms edge hit** while the PoP refreshes asynchronously in the background—eliminating p99 cache-miss spikes!
- **Resilience**: Always include **`stale-if-error=86400`** on public pages and read-only catalog APIs so if a bad migration or cloud region outage causes your origin to return `500`/`502`/`503`/`504`, the CDN serves the last healthy cached page for 24 hours while your team fixes the backend without panic.
- **Cost & Speed**: Pre-compress immutable build assets at CI build time using **Brotli level 11 (`.br`)** and **Zstandard (`.zst`)**; static Brotli-11 shrinks JS/CSS bundles **18–25% smaller** than on-the-fly Gzip level 6, cutting both mobile download times and monthly CDN byte charges.
- **Operations**: Invalidate changed CMS articles or product prices with **Cache Tags / Surrogate Keys** (`Surrogate-Key: product-882 category-shoes`) rather than "Purge Everything"; global tag purges propagate in `< 150 ms` and protect your origin from a cold-cache [stampede](/architecture/30-cache-stampedes).
- **Networking**: Host static `/_assets/*` on the **same apex/domain** (e.g., `learn.example.com/_assets/...`) rather than an old HTTP/1.1-era `cdn-static.example.com` shard domain; over HTTP/2 and HTTP/3, a single domain reuses **1 warm TLS/QUIC congestion window**, enables **HTTP/3 `103 Early Hints`**, and avoids an extra DNS lookup + TLS handshake!
- **Observability**: Inspect **`CF-Cache-Status`** (`HIT`, `MISS`, `EXPIRED`, `STALE`, `BYPASS`, `REVALIDATED`) or **`X-Cache` + `Age`** headers in synthetic monitoring across regions, and track **Byte Hit Ratio** separately from **Request Hit Ratio** (a 99% request hit rate on tiny 1 KB icons still bankrupts egress if 50 MB videos miss!).

## ⚠️ Edge Cases & Gotchas

- **Irrevocable `max-age` on `/index.html` or `/sw.js`**: Shipping `Cache-Control: public, max-age=31536000` on `/index.html` or a Service Worker `/sw.js` for even 15 minutes traps every visitor from that window on a dead build for a **year**—no CDN purge can reach their local disk! Only emitting `Clear-Site-Data: "cache"` from a *different* uncached same-origin API call that the broken client happens to invoke can force their browser to evict it.
- **Missing `Vary: Origin` Breaking Multi-Subdomain CORS**: If `assets.example.com` dynamically echoes `Access-Control-Allow-Origin: https://app.example.com` for `app` and `https://studio.example.com` for `studio`, omitting **`Vary: Origin`** causes the CDN to cache the `app.example.com` CORS header and block every `studio.example.com` font/script fetch in browser CORS checks!
- **Large Video / PDF `Range` Request Multiplier**: Media players request `Range: bytes=0-1048575` (`206 Partial Content`). Enable **CDN Slice / Byte-Range Caching** (caching large objects in fixed 1–4 MB chunks); otherwise, a user scrubbing 5 seconds into a 1.5 GB lecture video either triggers a full 1.5 GB blocking origin download or misses cache on every seek offset.
- **Premature Social Launch Caching `404`s (Negative Caching)**: Most CDNs cache `404 Not Found` responses for **3–5 minutes by default** to block 404 floods. Posting a live product URL 10 seconds before CI finishes uploading to S3 causes the first click to cache a `404` at the edge for everyone! Set explicit short `Cache-Control: public, max-age=5` on 404 responses and gate release webhooks strictly *after* asset upload verification.
- **Signed URLs Busting Shared Edge Caches**: Attaching per-user S3 pre-signed query parameters (`?X-Amz-Signature=unique_per_user`) to a public hero video makes every viewer's URL unique—dropping CDN hit ratio to **0%**! For shared premium assets (like a live paywalled webinar stream), validate entitlement at the CDN edge using **Signed Cookies** (`CloudFront-Signature` / Cloudflare Edge HMAC Worker) so the asset URL itself remains identical and 100% shared across all authorized viewers!
- **Proxy Re-Compression Breaking Strong `ETag`s**: If your app emits strong `ETag: "94a8f"` on uncompressed JSON and an upstream NGINX proxy Gzips it on the fly, NGINX converts the tag to weak `W/"94a8f"` (or alters bytes), breaking naive strong-comparison `If-None-Match` handlers and turning cheap `304`s back into full `200` transfers.

### Key Takeaways for Production Reviews
1. **Immutable URLs (`max-age=31536000, immutable`)** belong exclusively on content-hashed filenames stored additively in object storage with 30–60 day historical retention.
2. **Entry HTML & Dynamic Public JSON** should separate browser TTL (`max-age=0`) from shared edge TTL (`s-maxage=60..300`) with `stale-while-revalidate`, `stale-if-error`, query-parameter allowlisting, and **Origin Shielding**.
3. **Authenticated & `Set-Cookie` responses** must strictly enforce `private, no-store` with edge bypass rules so private user bytes never enter shared PoP storage.
4. **Never treat a CDN purge as a browser purge**: once a browser receives a long `max-age`, only a changed URL or `Clear-Site-Data` on an active API call can replace those local bytes before expiration.
5. **Measure Byte Hit Ratio alongside Request Hit Ratio** across all regions, and guard `/static/*` prefixes against SPA `index.html` fallback rules so missing chunks return uncached `404` responses rather than poisoning immutable cache keys.

## 🧠 Spot the Architecture Flaw

An online store configures its CDN and 12 Kubernetes NGINX+React pods as follows:
1. `/index.html` returns `Cache-Control: public, max-age=3600` (1 hour) and loads `/static/cart.91c4e.js`.
2. `/static/*` is served directly from inside the Kubernetes pod filesystem (not S3) with `Cache-Control: public, max-age=31536000, immutable`, and NGINX uses a single server-wide `try_files $uri /index.html;` directive for client-side routing.
3. On every release, Kubernetes rolls out 12 new pods containing `/static/cart.44f0a.js` (replacing the old container image where `cart.91c4e.js` lived), and the deploy script immediately calls the CDN API's **"Purge Everything"** endpoint *"so users get the latest files right away."*

Trace the exact three-step failure that breaks checkout for returning shoppers 2 minutes after deploy—and explain why calling **"Purge Everything"** actually turned a temporary glitch into a **365-day browser outage**.

<details>
<summary>Check your reasoning</summary>

Here is the exact three-step trap:
1. **Browsers Ignore the CDN Purge and Keep Old `index.html`**: Because `/index.html` used `max-age=3600` (instructing *browsers* to cache locally for an hour, rather than `max-age=0, s-maxage=3600`), every shopper who visited in the last 60 minutes reads yesterday's `index.html` from local browser disk without asking the CDN.
2. **"Purge Everything" Deletes the Working Chunk From the CDN**: When that shopper opens their cart, the old `index.html` requests `/static/cart.91c4e.js`. Had CI *not* purged the CDN, the Edge PoP likely still held `cart.91c4e.js`! Because CI wiped the CDN, the edge misses and forwards `/static/cart.91c4e.js` to the newly rolled Kubernetes pods.
3. **`try_files` Poisons `cart.91c4e.js` with HTML for 1 Full Year (`immutable`)**: `cart.91c4e.js` does not exist in the new container image, so NGINX's `try_files $uri /index.html;` returns **`200 OK` containing `index.html` HTML bytes**—under `/static/*`'s `max-age=31536000, immutable` header! Both the CDN and the user's local browser permanently cache HTML under `/static/cart.91c4e.js` for 365 days, crashing checkout with `SyntaxError: Unexpected token '<'`.

**The Fix**: Serve `/index.html` with `Cache-Control: public, max-age=0, s-maxage=60, stale-while-revalidate=300`; publish hashed `/static/*` bundles additively to **S3** retaining 30+ days of old builds; configure `/static/*` to return strict `404` (`Cache-Control: no-store`) on missing files instead of falling back to `/index.html`; and **never run "Purge Everything"** on routine releases.

</details>
