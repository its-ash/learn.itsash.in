---
title: "URL shortener"
description: "Keep redirect reads fast while respecting link expiry."
section: "Design challenges"
tags: ["design challenges", "short code", "cache", "mapping store", "redirect"]
---

# URL shortener

At first glance, a URL shortener looks like a weekend toy project: hash a URL into 7 characters, store a row, return an HTTP redirect. Then a Super Bowl commercial airs displaying a single short link (`sho.rt/sb26`) on 40 million television screens at the exact same second—while simultaneously your fraud-detection system discovers a compromised marketing account shortened a phishing URL that must be disabled globally within 2 seconds, and a major retail partner edits the destination of an active campaign link five minutes after launch because their landing page crashed.

A naive setup hashes URLs with `MD5(long_url)[:7]`, returns `HTTP 301 Moved Permanently` with a 24-hour CDN cache header, writes click analytics synchronously to PostgreSQL on every redirect, and lets Redis cache entries outlive link expiration timestamps. Under real-world conditions, `301` permanently traps millions of browsers on the broken landing page (making link edits, revocations, and accurate click counts impossible), synchronous analytics writes melt the primary database at 500,000 redirects/s, and predictable sequential IDs (`sho.rt/0000101`, `sho.rt/0000102`) let attackers scrape every private document link in your system.

A Principal Architect designs a URL shortener around **extreme read/write asymmetry (`1,000:1`), non-enumerable Base62 token generation, TTL-clamped edge/origin caching, `302`/`307` revocation-safe HTTP semantics, and completely asynchronous click telemetry**. Redirect resolution must run in `< 10 ms` at p99 without ever touching a disk on cache hits or blocking on analytics.

### Design Challenge Brief

Design a high-throughput URL shortener supporting custom aliases, expiring campaign links, editable destinations, and instant owner/abuse disablement:
- **Traffic asymmetry**: `1,000:1` read-to-write ratio — `250` new links created/s (`~21.6M/day`, `~40B` links over 5 years) vs `250,000` sustained redirects/s surging to `1,000,000` redirects/s on viral hot keys.
- **Hard constraints**: Owners can edit destinations or disable links immediately; expired links must never redirect even 1 second past `expires_at`; click analytics must capture counts without adding latency to redirects.
- **Architectural task**: Sketch the write, redirect, and revocation paths, identify the owner of uniqueness and state, size storage, RAM, and bandwidth, choose one synchronous dependency to remove from the redirect path, and explain how you handle hot-key cache stampedes and abuse takedowns.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Validate the requested code before lookup.|Use a cached destination only within its expiry window.|Verify ownership rules, destination and current validity.|Use a response policy compatible with future link edits." actions="Lookup,Miss,Resolve,Hit,Return" fork="2" branch="Hit" reason="Redirect without lookup" steps="Short code/Cache/Mapping store/Redirect"}
::

::scale-bars{title="Redirect read path at 1M redirects-s burst" bars="Pod L1 TinyLFU cache,99,>99% viral hit-ratio under a 2-second TTL|Redis L2 four shards,64.5,161k sustained redirects-s|ScyllaDB mapping store,0.5,1.25k cache-miss reads-s plus 250 writes-s"}
::

Generate 7–8 character Base62 (`[0-9A-Za-z]`) opaque codes using pre-allocated range blocks scrambled via Format-Preserving Encryption (Feistel cipher) so codes are collision-free *and* non-enumerable, enforcing uniqueness in the authoritative sharded mapping store for custom aliases. Validate URL schemes strictly (`https://`, `http://` only—blocking `javascript:` and internal SSRF targets). On redirect, validate character format at the edge, check L1 local memory + L2 Redis cache storing `{destination, expires_at, status}`, clamp Redis TTL to `min(default_ttl, expires_at - now())`, and enforce `now() < expires_at && status == ACTIVE` in code before issuing `302 Found` (or `307`) with short `Cache-Control` (`private, max-age=0, no-cache` or `s-maxage=5` at CDN with instant purge on edit/disable). Emit click telemetry asynchronously via non-blocking ring buffers to Kafka.

**Dependency removed from critical path** · Remove synchronous click-analytics database writes (and synchronous safe-browsing third-party lookups) from the redirect path—clicks stream asynchronously to Kafka → ClickHouse, keeping redirects pure read-only memory lookups.

### Reference Architecture Trade-Offs & Design Rationale
- **Write Ownership**: Range Allocator (`etcd` / Postgres) owns integer counter block leases; ScyllaDB Mapping Store (`LOCAL_QUORUM`) owns link state, custom-alias uniqueness, destination edits, and `DISABLED` tombstones; ClickHouse owns eventually consistent click telemetry.
- **Why Feistel Cipher Over `MD5(url)[:8]` or `RANDOM()`?**: `MD5(url)[:8]` produces identical codes when two users shorten the same URL (breaking per-owner edit/expiry/analytics isolation!) and requires collision-resolution DB loops. Pure random Base62 requires `SELECT`-before-`INSERT` or `IF NOT EXISTS` lightweight transactions on every write. A 48-bit Feistel permutation over pre-leased counter blocks is a 1-to-1 bijection: **zero collisions, zero coordination per link, and non-enumerable random-looking codes**.
- **Why `302` + `2s` Pod L1 Cache Over `301`?**: A 2-second pod-local L1 cache shields Redis and ScyllaDB from `99.99%` of viral hot-key load while keeping worst-case revocation/edit propagation under `2 seconds` (`< 50 ms` via Redis Pub/Sub invalidation). Returning `301` surrenders control permanently to millions of unreachable client browsers.

</details>

### Quick Thought Experiment: The Permanent Redirect Trap

To maximize speed and reduce server bills, a teammate proposes returning `HTTP 301 Moved Permanently` on all shortened links and only switching a link to `410 Gone` in the database when the campaign expires or an owner disables it. Why does that break both product requirements *before* the link even expires?

<details>
<summary>Check your reasoning</summary>

Once a browser (Chrome, Mobile Safari) or corporate proxy receives `HTTP 301 Moved Permanently`, it caches the `short_url → destination_url` mapping **locally on the user's device** (often indefinitely if `Cache-Control` is omitted or generous) and navigates directly to the old destination **without ever sending another HTTP request to your shortener servers**! As a result: (1) editing a broken destination URL fails for every returning visitor, (2) disabling a hijacked link or enforcing `expires_at` cannot stop cached browsers from visiting it, and (3) repeat click analytics vanish completely. Editable, expiring, or revocable links must use `302 Found` / `307 Temporary Redirect` with explicit `Cache-Control: private, no-cache, max-age=0` (or tight `s-maxage=5` CDN caching with instant purge).

</details>

## Production Topology & Component Wiring

### 1. Anycast Edge & L7 CDN / Proxy (Cloudflare / Envoy)
Terminates TLS close to the user, rejects malformed paths (`length > 32` or characters outside `[0-9A-Za-z_-]`) at the edge before hitting origin (`400/404`), caches negative lookups (`404 Not Found` for `30s`) to stop brute-force scanners from penetrating to the database, and optionally caches ultra-hot public redirects for `2–5 seconds` (`s-maxage=5`) paired with instant cache-tag purge API calls on owner edit/disable.

### 2. Stateless Redirect Fleet (Rust / Go Pods)
Ultra-lean HTTP servers running behind **Envoy**. Each pod keeps a tiny **L1 in-process TinyLFU cache** (`50,000` hottest keys, **2-second TTL**, ~`15 MB` RAM) + **Singleflight request coalescing** (`golang.org/x/sync/singleflight`). That tiny 2-second L1 cache absorbs `1,000,000 req/s` Super Bowl traffic on a single viral link in local pod memory without turning one Redis shard into a smoking crater.

### 3. L2 Distributed Cache (Redis Cluster)
Multi-shard **Redis 7 Cluster** storing compact serialized structs (Protobuf/MsgPack) per `u:{short_code}` containing `{dest_url, expires_at_epoch, flags}` plus negative-cache tombstones (`TOMBSTONE_404` / `DISABLED_410`). When populating Redis, the app sets `PEXPIRE` to `min(3600s, expires_at - now())` **and** validates `now() < expires_at` after fetching so clock skew or sub-second expiry boundaries never leak an expired redirect.

### 4. Token Generation & Write API
- **Auto-generated codes**: Workers lease blocks of `10,000` sequential 64-bit integers from an etcd/PostgreSQL range allocator, pass the integer through a bijective **48-bit Feistel cipher** (producing a pseudorandom, non-predictable 48-bit integer with *zero* mathematical collisions), and Base62-encode it into an 8-character code (`62^8 = 218.3 trillion` namespace). Zero read-before-write DB collision loops!
- **Custom campaign aliases** (`sho.rt/summer-sale`): Written directly with a primary-key uniqueness check (`INSERT ... ON CONFLICT DO NOTHING` or ScyllaDB LWT `IF NOT EXISTS`) against a separate custom-alias namespace prefix/flag.
- **URL Safety Filter**: Blocks `javascript:`, `data:`, `file:`, RFC1918 private IPs, and known phishing domains via a locally replicated Bloom/radix filter updated asynchronously from Google Web Risk / PhishTank feeds.

### 5. Authoritative Mapping Store (ScyllaDB / Hash-Sharded PostgreSQL)
Partitioned by `short_code` for deterministic `O(1)` single-partition point lookups (`p99 < 4 ms` on cache misses), with a materialized secondary table partitioned by `owner_id` so campaign managers can list and edit their links. When an owner edits or disables a link, the Write API commits to the mapping store at `LOCAL_QUORUM`, overwrites Redis with a `DISABLED_410` tombstone (or updated URL), broadcasts an invalidation event on **Redis Pub/Sub** so all Redirect pods evict their 2-second L1 entry within `< 50 ms`, and triggers an asynchronous CDN cache-tag purge.

### 6. Async Click Analytics Pipeline
Redirect pods push click events (`short_code, ts, country, referrer_domain, ua_family`) into a bounded lock-free memory ring buffer flushed every `100 ms` to **Kafka**, ingested into **ClickHouse** materialized views for real-time campaign dashboards. If Kafka completely dies, the ring buffer drops telemetry metrics and increments a Prometheus drop counter—**redirect availability remains 100%**.

| Tier / Hop | Hit Ratio | Latency Contribution | Peak RPS Handled (at 250k Sustained / 1M Burst) |
| :--- | :--- | :--- | :--- |
| **Pod L1 In-Memory Cache (`2s` TTL)** | `~35%` normal / `>99%` viral single-key | `< 0.05 ms` | `87,500 RPS` sustained / `999,000+ RPS` viral hot-key |
| **Redis Cluster L2 (`4` primary shards)** | `~64.5%` | `0.6–1.2 ms` | `161,250 RPS` (`~40,300 RPS/shard`, `<35%` shard CPU) |
| **ScyllaDB Mapping Store (`18` NVMe nodes)** | `0.5%` misses + writes | `2.0–4.5 ms` | `1,250 reads/s` + `250 writes/s` (`<85 IOPS/node`) |
| **Async Click Buffer → Kafka → ClickHouse** | `100%` non-blocking | `0.00 ms` on redirect | `250,000–1,000,000 events/s` batched (`100 ms` flush) |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **HTTP Redirect Status** | `302 Found` (or `307 Temporary Redirect`) | `Cache-Control: private, no-cache` for instant revocation/per-click tracking, or `public, max-age=0, s-maxage=5` if CDN-assisted | Returning `301 Moved Permanently` without tight `Cache-Control` causes Chrome/Safari to cache the redirect indefinitely—breaking edits, expiry, disablement, and analytics forever. |
| **Short Code Generator** | Range-Allocated Counter + 48-bit Feistel Permutation → Base62 (`8 chars`) | Block lease size = `10,000` IDs per writer pod; alphabet `[0-9A-Za-z]` (`62^8 = 2.18 × 10^14`) | Random `7-char` generation with DB retries degrades sharply as keyspace fills; raw sequential Base62 (`0000001`, `0000002`) leaks business volume and exposes private links to enumeration. |
| **L1 + L2 Cache Tier** | In-Process TinyLFU (`2s` TTL) + Redis 7 Cluster | Redis `maxmemory-policy=allkeys-lfu`, TTL = `min(3600s, remaining_lifetime)`, negative-cache `404` TTL = `30s`, Singleflight enabled on misses | Without L1 cache + Singleflight, a single viral link receiving `400,000 RPS` hashes to **one** single-threaded Redis shard (`~120,000 RPS` ceiling), pegging that shard at 100% CPU and cascading misses to the DB. |
| **Mapping Store** | ScyllaDB (3 AZs, NVMe) | `RF=3`, Read/Write `LOCAL_QUORUM` ( ensures edits/disables are immediately visible on subsequent misses), `LeveledCompactionStrategy` (read-optimized for updates/edits) | Using `ONE` read + `ONE` write consistency allows a disabled phishing link to continue resolving from a stale replica during network jitter. |
| **Analytics Store** | Kafka → ClickHouse | Non-blocking producer buffer (`queue.buffering.max.ms=100`, drop-on-full), ClickHouse `SummingMergeTree` partitioned by month | Writing `UPDATE links SET clicks = clicks + 1` in Postgres/ScyllaDB on a viral link creates massive row-lock or LWT contention, capping throughput at `<2,000 RPS`. |

## Capacity & Sizing Math

Let's size for **250 writes/s** (`~7.88B` links/year → **40 billion links over 5 years**) and **250,000 sustained redirects/s** (`1,000,000 RPS` viral burst):

### 1. Short-Code Namespace & Collision Math
- `7` Base62 characters = `62^7 = 3.52 × 10^12` (`3.52 trillion` codes). At `40B` links, random 7-char generation suffers a `~1.14%` collision probability per insert, requiring extra DB read-before-write round trips.
- `8` Base62 characters = `62^8 = 2.18 × 10^14` (`218.3 trillion` codes). Pairing a monotonic range counter with a **48-bit bijective Feistel cipher** (`2^48 = 281.4 trillion` within 8-9 Base62 chars, or cycle-walking Feistel inside `62^8`) guarantees **`0.00%` collisions** with single-shot blind writes and zero sequential predictability!

### 2. Authoritative Mapping Store Disk Sizing (5-Year Horizon)
- Per-link row layout:
  - `8 B` `short_code` partition key + `220 B` average destination URL
  - `16 B` `owner_uuid` + `8 B` `created_at` + `8 B` `expires_at` + `4 B` `status_flags`
  - `56 B` ScyllaDB SSTable cell/bloom-filter/index overhead = **`320 bytes/link`**.
- Primary logical dataset: `40,000,000,000 links × 320 bytes = 12.8 TB` (+ `~2.4 TB` for the `links_by_owner` management index = `15.2 TB` logical).
- With `RF=3` across 3 AZs and `1.3×` compaction headroom: `15.2 TB × 3 × 1.3 = 59.3 TB` → deploy **18 ScyllaDB nodes × 3.84 TB NVMe SSD (`69.1 TB` raw)**.

### 3. Redis L2 Working-Set RAM Sizing (Pareto Hot Set)
- Redirect reads follow a steep power law: caching the active **`100 million`** recent/campaign links serves `> 99%` of origin misses.
- Per cached Redis entry:
  - `10 B` key (`u:a8Kz91Qp`) + `180 B` MsgPack value (`dest_url + expires_at_ms + status`)
  - `74 B` Redis `dictEntry` + `robj` + SDS header + jemalloc slab overhead = **`264 bytes/key`**.
- Raw cache memory: `100,000,000 × 264 bytes = 26.4 GB` (+ `~500 MB` for `30s` negative-cache `404` sentinels).
- Provisioned RAM with `1.3×` fragmentation and `1.5×` failover/`BGSAVE` Copy-on-Write margin: `26.9 GB × 1.3 × 1.5 = 52.5 GB` → deploy **4 Redis primary shards × 16 GB RAM (`64 GB` primary + `4 × 16 GB` replicas)**.

### 4. Redirect Fleet, DB Miss Rate & Network Bandwidth
- **Redirect Pod Count**: `32` stateless Go/Rust pods (4 vCPU, 4 GB RAM each across 3 AZs) easily serve `250,000` sustained RPS (`~7,800 RPS/pod`) and burst to `1,000,000 RPS` (`~31,250 RPS/pod` from local `15 MB` L1 RAM cache).
- **ScyllaDB Load**: At `99.5%` combined L1+L2 hit rate on `250,000 RPS`, ScyllaDB handles just **`1,250 point reads/s` + `250 writes/s`** (`< 85 IOPS/node` across 18 NVMe nodes—leaving `30×` cold-cache recovery headroom).
- **Network Egress**: `250,000 RPS × 550 bytes` (`HTTP/2 302` headers + `Location` + TLS framing) = `137.5 MB/s` (**`1.1 Gbps` sustained**, `4.4 Gbps` at `1M RPS` Super Bowl burst).
- **ClickHouse Analytics Storage**: `250,000 clicks/s × 86,400 s = 21.6B clicks/day`. Columnar Zstd encoding in ClickHouse compresses each click event (`code, ts, country, ua, ref`) to `~14 bytes/row` → `302 GB/day` raw (`~11 TB/year` for detailed raw logs, `< 150 GB/year` for hourly `SummingMergeTree` rollups).

## Failure Modes: What Happens When You Skip This

### 1. Permanent `301` Caching → Unrevocable Phishing or Broken Campaign Link
- **Trigger**: To save origin bandwidth, an engineer returns `301 Moved Permanently` with `Cache-Control: public, max-age=86400`. Ten minutes after sending 5 million marketing emails, the client realizes the destination checkout URL has a typo—or Trust & Safety flags a hijacked link pointing to malware.
- **Exact Cascade**: You update ScyllaDB and flush Redis, **but nothing changes** for every user whose mobile browser, corporate proxy, or ISP resolver already cached the `301`. Even worse, browsers default-cache `301` responses heuristically even when `Cache-Control` is omitted!
- **Architectural Fix**: Always serve editable, expiring, or revocable short links with **`302 Found`** (or `307 Temporary Redirect` if HTTP method preservation is desired) and explicit **`Cache-Control: private, no-cache, max-age=0`** (or CDN-only `s-maxage=5, max-age=0` so *browsers* never cache locally while your CDN absorbs bursts for 5 seconds and supports instant API purge).

### 2. Expiry Drift Between Cache Fill and Lookup → Post-Deadline Access
- **Trigger**: A flash-sale voucher link expires at `12:00:00 UTC`. At `11:55:00 UTC`, a cache miss loads the link into Redis with a static hardcoded `TTL = 3600s` (1 hour).
- **Exact Cascade**: From `12:00:01` to `12:55:00`, Redis keeps returning a cache hit for an expired campaign link for 55 extra minutes!
- **Architectural Fix**: Enforce **defense-in-depth expiration**: (1) clamp Redis `PEXPIRE` on write to `min(3600_000, expires_at_ms - now_ms)`, AND (2) serialize `expires_at_ms` inside the cached value itself so the Redirect pod compares `clock.now_ms() >= entry.expires_at_ms` on every L1/L2 cache hit and returns `410 Gone` immediately even if TTL rounding or a 1-second L1 entry lags.

### 3. Single Hot-Key Stampede + Cache Penetration Attack
- **Trigger**: Two events hit simultaneously: (a) a celebrity posts one brand-new link driving `350,000 RPS` before it is cached, and (b) a botnet scans `150,000 RPS` of random nonexistent 8-character codes (`sho.rt/zzzz9999`).
- **Exact Cascade**: Without request coalescing, `350,000` concurrent misses on the celebrity link slam the single ScyllaDB partition simultaneously; meanwhile, `150,000` nonexistent codes bypass Redis on every request ("cache penetration"), saturating ScyllaDB disk reads and causing widespread redirect timeouts.
- **Architectural Fix**: Wrap cache misses in per-pod **Singleflight** (so 5,000 concurrent requests on one pod wait on **1** single Redis/DB fetch) + L1 `2s` local pod cache; defeat random-code scanners by **negative-caching `404` sentinel markers** in Redis for `30 seconds` (and verifying valid Feistel range bounds mathematically before querying storage—if `FeistelDecrypt(Base62Decode(code)) > max_allocated_counter` and it doesn't match the custom-alias Bloom filter, reject in `0.01 ms` with zero DB I/O).

### 4. Open Redirect & SSRF Exploitation (`javascript:` / Metadata URLs)
- **Trigger**: The link creation API accepts arbitrary strings without strict URL parsing.
- **Exact Cascade**: Attackers shorten `javascript:fetch(...)` payloads or `http://169.254.169.254/latest/meta-data/` links, abusing your trusted brand domain to bypass corporate email filters, trigger XSS in naive webviews, or probe internal services during link-preview unfurling.
- **Architectural Fix**: Parse URLs strictly with RFC 3986 compliance, allowlist schemes solely to `https` and `http`, block self-referential redirect loops (links pointing back to your own shortener domains), and isolate any server-side OpenGraph title/preview crawler in a sandboxed egress VPC that blocks all RFC1918, loopback, and cloud link-local (`169.254.0.0/16`) IP ranges after DNS resolution.

### Outage Detection, Redis Failover Degradation & Recovery Verification
- **Surviving Full Redis Cluster Loss**: If an entire Redis shard fails over or cold-restarts, each Redirect pod's `Singleflight` + expanded emergency L1 cache (`250,000` entries / `75 MB` pod RAM activated automatically when Redis error rate `> 5%`) caps ScyllaDB miss traffic while Envoy sheds excessive unauthenticated `404` scanner IPs first.
- **Revocation SLA Verification**: Continuously test a synthetic canary link every 60 seconds—create link, warm L1/L2/CDN caches, invoke `DISABLE`, and page on-call if global probes resolve `302` instead of `410 Gone` more than `2.5 seconds` after disablement.

## 💡 Tips & Tricks

- **Security**: Use a **48-bit Feistel cipher** over monotonic range-allocated integers before Base62 encoding. Because a Feistel network is a mathematical bijection, two different counter integers *never* collide (giving you `O(1)` DB inserts with zero retry queries), yet sequential inputs (`1001`, `1002`) output completely random-looking codes (`K9p2Qx7A`, `3mNv8LzR`) that competitors cannot enumerate.
- **Latency**: Add a 15 MB in-memory L1 TinyLFU cache (`TTL = 2 seconds`) inside every Redirect pod paired with Redis Pub/Sub invalidation. It shaves p99 latency on viral links down to `< 0.4 ms` and makes your Redis cluster immune to single-key celebrity hotspots.
- **Operations**: Distinguish HTTP **`404 Not Found`** (code never existed) from **`410 Gone`** (link expired or disabled by owner/abuse team) so social media crawlers and search engines drop dead campaign links rapidly while users see a clear `"This link has expired"` landing page instead of a broken error.
- **Cost**: Batch and sample bot/crawler click storms (Slackbot, WhatsApp link previewers, iMessage unfurlers) separately from human clicks at the analytics ingestion layer—messaging apps pre-fetch every texted URL before the human even taps it, inflating naive campaign click counts by `2×`!

## ⚠️ Edge Cases & Gotchas

- **Messaging App Link Unfurlers Triggering One-Time Links**: iMessage, Slack, WhatsApp, and enterprise email security scanners (`Proofpoint`, `Mimecast`) automatically `GET` shortened links immediately upon message send to render previews or scan for malware. Never consume single-use tokens or trigger state-mutating actions on a bare `GET` redirect without filtering preview User-Agents or requiring an explicit confirmation click on an interstitial page.
- **Query Parameter & UTM Forwarding Conflicts**: Marketing teams routinely append `?utm_source=instagram` to an already-shortened link (`sho.rt/deal?utm_source=ig`) whose stored destination *already* has query parameters (`example.com/shop?promo=10#top`). Naive string concatenation (`dest + "?" + req.query`) produces broken URLs with two `?` characters or places parameters *after* the `#fragment`. Always parse and merge URL query trees cleanly before serializing `Location`.
- **Case-Sensitivity & OCR/Print Ambiguity**: Base62 distinguishes `0/O` and `1/l/I`. For links printed on TV ads, billboards, or SMS flyers where humans type manually, support an optional **Base58** (`[1-9A-HJ-NP-Za-km-z]`) human-friendly mode or case-folded custom aliases so a mistyped `I` vs `l` doesn't lose 20% of TV commercial conversions.
- **Redirect Loop Amplifiers**: An attacker creates Link A → Link B and edits Link B → Link A (or chains 15 shorteners together). Browsers abort after ~20 hops, burning your quota in amplified loops; reject destinations whose registrable domain matches any domain in your own shortener portfolio.
- **Redis `allkeys-lru` Evicting Negative-Cache Sentinels**: Keep negative-cache entries tiny (`1-byte` sentinel marker `\x00`, 30s TTL) and cap scanner IPs with an Envoy token-bucket rate limit on consecutive `404` responses (`> 30 misses/10s/IP → 429`) so a distributed dictionary scan cannot push hot valid links out of Redis RAM.

## 🧠 Spot the Architecture Flaw

A growth team launches a URL shortener before Black Friday with this configuration:
- **64 Redirect pods** querying a **6-shard Redis Cluster** (no pod-local L1 cache, no Singleflight), backed by PostgreSQL (`max_connections=300`, no PgBouncer, each pod running a 10-connection pool).
- On a cache hit, pods return **`HTTP 301`** with `Cache-Control: public, max-age=3600` and execute an async-awaited `UPDATE short_links SET click_count = click_count + 1 WHERE code = $1` before flushing the response.
- At 9:00 AM, a push notification blasts **one brand-new link** `sho.rt/bf-vip` to 8 million app users, generating **220,000 redirects/s** within 3 seconds. At 9:04 AM, the merchant realizes `sho.rt/bf-vip` points to staging and edits the destination URL in the dashboard.

Trace the **four consecutive production failures** that happen between 9:00 AM and 9:05 AM, and state the exact architectural fix for each.

<details>
<summary>Check your reasoning</summary>

1. **9:00:00 AM — Cold-Miss Connection Exhaustion**: `sho.rt/bf-vip` starts cold. Without Singleflight, thousands of simultaneous misses across 64 pods attempt `64 × 10 = 640` Postgres connections against `max_connections=300`, immediately rejecting over half the pods with `FATAL: too many clients`. **Fix**: Add PgBouncer transaction pooling + per-pod `singleflight` request coalescing.
2. **9:00:01 AM — Single-Row Lock Contention & Synchronous Click Write Collapse**: Performing `UPDATE short_links SET click_count = click_count + 1` on `220,000 RPS` serializes all 64 pods on a **single PostgreSQL row-level exclusive lock** (`< 1,500 TPS` physical ceiling due to lock wait + MVCC dead-tuple bloat), stalling every redirect until client sockets time out! **Fix**: Remove DB writes from redirects completely; push clicks into a non-blocking memory buffer → Kafka → ClickHouse.
3. **9:00:05 AM — Single-Shard Redis CPU Meltdown**: All `220,000 RPS` for key `u:bf-vip` hash to **one single Redis primary shard** (`~110,000–130,000 RPS` single-thread ceiling), saturating that shard at 100% CPU and starving every other short link sharing those hash slots. **Fix**: Add a 2-second in-process L1 cache inside each of the 64 Redirect pods (`220,000 RPS` absorbed in local pod RAM; Redis sees just `32 fetches/second` total!).
4. **9:04:00 AM — Broken Staging Link Permanently Stuck on Customer Phones**: Every customer who received `HTTP 301` with `max-age=3600` has cached the broken staging URL locally inside their mobile browser—editing the DB at 9:04 AM cannot rescue them for at least an hour (and often longer on `301`). **Fix**: Return `302 Found` with `Cache-Control: private, no-cache, max-age=0` (or `s-maxage=5` at CDN with instant API purge on edit).

</details>

**Related lesson** · [Sharding vs partitioning](/architecture/24-sharding-vs-partitioning)
