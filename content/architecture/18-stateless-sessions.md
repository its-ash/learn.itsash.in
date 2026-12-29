---
title: "Stateless sessions"
description: "Keep users signed in across replacement hosts."
section: "Scaling strategies"
tags: ["scaling strategies", "browser", "any web replica", "session store", "account"]
---

# Stateless sessions

Every Tuesday at 4:00 PM, your team deploys a minor UI fix to your 12-server checkout fleet—and every Tuesday at 4:02 PM, customer support gets flooded with angry tickets because **thousands of logged-in shoppers were abruptly kicked back to the login screen mid-checkout**.

The culprit is local process session memory: when a user signed in on Web Server 4, the web framework stored their authenticated session object inside Web Server 4's local heap (`Map<SessionId, UserSession>`). Either the load balancer lacked sticky sessions (so the shopper's very next click landed on Web Server 7, which treated them as logged out), or sticky sessions *were* enabled—meaning the rolling deployment's restart of Web Server 4 instantly vaporized all 18,000 active sessions living in that process!

A Principal Architect enforces a non-negotiable invariant for horizontal compute: **any healthy web replica must be able to verify and serve any returning user request at any millisecond, with zero affinity to the host that processed login**. Building stateless web tiers requires moving session truth out of local process RAM into either **centrally revocable opaque sessions in an external low-latency store (Redis)**, **short-lived cryptographically signed tokens (JWT / PASETO) paired with stateful refresh-token rotation**, or the **Phantom Token Gateway hybrid** combining both.

<details>
<summary>Quick thought experiment: To save a 0.5 ms Redis lookup on every API call, an engineer switches completely to stateless 7-day JWT cookies with no central session store. Three days later, an enterprise customer reports a stolen laptop and demands immediate forced logout of that employee. What happens?</summary>

**A purely stateless 7-day JWT cannot be revoked individually before its `exp` timestamp** unless you either rotate the global signing key (which forcefully logs out *every single user across your entire platform*) or query a central revocation blocklist in Redis on every request (re-introducing the exact Redis network call you tried to avoid!). Production systems therefore either use **opaque Redis-backed sessions** (giving instant `0-second` revocation at `0.5 ms` cost) or keep stateless access JWTs **very short-lived (`5–15 minutes`)** backed by a revocable stateful Refresh Token.

</details>

::request-flow{notes="Send an opaque session identifier with the request.|Allow any healthy host to process a returning user.|Check the current session and its expiration centrally.|Load only the account authorized by the verified session." actions="Request,Look up,Resolve,Expire" fork="2" branch="Login redirect" reason="Session cannot be verified" steps="Browser/Any web replica/Session store/Account"}
::

::mask-matrix{title="Session strategies vs the instant-revocation invariant" columns="Opaque Redis session, Short JWT + refresh, Stateless 7-day JWT, Phantom token hybrid" rows="Revoke one stolen device instantly,good;auth_version bump + UNLINK,warn;access token lingers up to 15 minutes,bad;key rotation logs out everyone,good;gateway introspection stops it|Any healthy pod verifies any user,good;0.4 ms central GET,good;local signature check,good;self-contained exp check,good;signed internal JWT downstream|Survives pod death mid-session,good;sessions live outside the heap,good;stateless by design,good;stateless cookie survives restarts,good;tokens carry no host state"}
::

## Production Topology & Component Wiring

A production stateless-web session architecture decouples replaceable application containers from centralized, multi-AZ session state:

1. **Browser / Mobile App → L7 Load Balancer (Envoy / NGINX) → Any Stateless Web Replica**
   - Upon MFA login, any web replica generates a **256-bit cryptographically random opaque `session_id`** (32 bytes of CSPRNG entropy in base64url) and sets a hardened cookie: `Set-Cookie: __Host-sid=<token>; HttpOnly; Secure; SameSite=Lax; Path=/`.
   - The `__Host-` cookie prefix forces browsers to enforce HTTPS and reject `Domain` overrides, blocking subdomain cookie-injection/fixation attacks.
2. **Stateless Web Replica → Connection Pool → Dedicated HA Redis Session Cluster (Primary + Cross-AZ Replicas)**
   - Before returning the login response, the web replica hashes the raw cookie token with SHA-256 and writes `sess:{sha256(token)}` to a **dedicated Session Redis cluster** (`SET ... EX 86400`) storing a compact binary/JSON record (`user_id`, `tenant_id`, `auth_version`, `issued_at`, `abs_exp`).
   - Storing only `sha256(token)` as the Redis key ensures that even a leaked Redis RDB backup or memory dump cannot be replayed directly as valid browser cookies!
3. **Zero-Affinity Request Verification & Edge Phantom-Token Option**
   - When Request #2 lands on Web Replica 19 (or at the Envoy API Gateway), it hashes `__Host-sid`, executes a single `0.4 ms` `GET sess:{hash}`, verifies absolute/sliding expiry and `auth_version`, and injects a verified identity context (or a 60-second internal signed JWT for downstream microservices).
   - Rolling updates, spot-instance terminations, and AZ failovers replace web pods continuously without dropping a single user session.
4. **Instant Global Revocation Path (PostgreSQL Account Store + Redis Set Index)**
   - Password changes, role demotions, or "Sign out all devices" increment `users.auth_version` in PostgreSQL and `UNLINK` all active token hashes listed in Redis `user_sessions:{user_id}`—revoking access globally across every web pod in `<2 milliseconds`.

### Comparing Session Architectures

| Architecture Pattern | Revocation Speed | Per-Request Store Lookup | Cookie Size | Ideal Production Fit |
|---|---|---|---|---|
| **Opaque Cookie + Dedicated HA Redis** | **Instant (`0s`)** | `1` Redis `GET` (`~0.4 ms`) | Tiny (`~80 B`) | Monoliths, BFFs, fintech, healthcare, B2B SaaS with strict security controls. |
| **Short JWT (`5–10m` `EdDSA`) + Rotating Refresh Token** | `5–10m` window (instant on refresh/critical routes) | `0` on read APIs; `1` DB/Redis call every `5–10m` | Medium (`400–900 B`) | Consumer apps & high-RPS read APIs tolerant of a 5-minute access window. |
| **Phantom Token (Opaque at Edge → Internal 60s JWT)** | **Instant (`0s`)** at edge gateway | `1` Redis `GET` at API Gateway; `0` across 15 internal microservices | Tiny (`~80 B`) | Large microservice meshes wanting both instant external logout and zero internal Redis fan-out. |
| **Sticky Load Balancer + Local Heap** | Lost on pod restart! | `0` | Tiny (`~64 B`) | **Anti-pattern for stateless web** (acceptable only as a temporary legacy migration bridge). |

## Technology Choices & Critical Parameters

Misconfiguring eviction policies, persistence, or TTL refresh thresholds on a session store turns routine traffic spikes into mass customer logouts:

| Component / Mechanism | Role | Critical Tuning Parameters | Failure Boundary & Gotcha |
|---|---|---|---|
| **Dedicated Session Redis (Primary + 2 Replicas across 3 AZs)** | Authoritative active session store | **`maxmemory-policy = noeviction` or `volatile-ttl`** (NEVER `allkeys-lru` shared with page caches!), AOF `appendfsync everysec`, `repl-backlog-size 256mb`, steady RAM kept **`<= 45–50%`** of host RAM | Sharing one `allkeys-lru` Redis between bursty HTML/catalog caches and user sessions causes catalog scraping spikes to **evict hundreds of thousands of logged-in buyers**! |
| **Throttled Sliding-TTL Refresh** | Extending idle sessions without write amplification | Only issue `EXPIRE` / `SET` update when `remaining_ttl < 0.75 * sliding_window` (e.g., once per 6 hours on a 24h session), **never** on every HTTP `GET`! | Writing a new `last_seen` JSON payload on all `50,000 RPS` turns a 99% read workload into `50,000 writes/sec`, saturating AOF disk `fsync` and dirtying 100% of CoW pages during `BGSAVE`! |
| **JWT Signing & Refresh Rotation** | Cryptographic stateless claims + session renewal | Asymmetric **`EdDSA` (`Ed25519`) or `ES256`** via cached JWKS endpoint (never shared `HS256` secret across 20 teams!), **`15-second` refresh reuse grace window** for parallel browser tabs | Strict zero-grace refresh token rotation mistakes 3 waking browser tabs refreshing concurrently within `20 ms` for token theft and falsely revokes the legitimate user's session! |
| **PostgreSQL / DynamoDB Durable Backing ("Remember Me")** | 30–90 day long-lived device refresh tokens | Indexed `token_sha256` primary key, partitioned daily/weekly expiry cleanup (`DROP PARTITION` instead of massive `DELETE` vacuum storms) | Deleting 15 million expired rows via one hourly `DELETE FROM sessions WHERE expires_at < now()` bloats Postgres MVCC tables and stalls checkout IOPS. |

## Capacity & Sizing Math

Engineers routinely underestimate Redis session RAM by multiplying `Active Users × JSON String Length` and ignoring Redis key headers, `dictEntry` pointers, TTL dictionary pointers, jemalloc allocator rounding, and **`fork()` Copy-on-Write (`BGSAVE`) memory doubling**. Here is the real Principal-level math for **10 million active sessions** at **50,000 authenticated RPS**:

| Memory / Throughput Component | Exact Byte & Multiplier Math | Production Capacity Figure |
|---|---|---|
| **Compact Session Payload** | MsgPack / terse JSON (`uid`, `tid`, `role_v`, `csrf`, `iat`, `abs_exp`) | **`240 bytes`** |
| **Redis Key + Internal Object Overhead** | `69 B` key (`sess:` + 64-char SHA-256 hex) + `dictEntry` + `redisObject` + TTL expires entry + jemalloc bucket | **`~96 bytes` structural overhead / key** |
| **Per-User Device Revocation Set** | `SADD user_sess:{uid} {hash}` amortized across `10M` sessions (`4M` unique users) | **`~84 bytes` amortized / session** |
| **True Raw Memory per Session** | `240 B + 96 B + 84 B` (`1.75×` raw payload size!) | **`420 bytes` / session** |
| **Base Live Dataset + Fragmentation** | `10,000,000 × 420 B = 4.20 GB` × `1.25` jemalloc fragmentation ratio | **`5.25 GB` steady RSS** |
| **`BGSAVE` / Replica Sync `fork()` Peak** | `5.25 GB × 1.60` Copy-on-Write page-dirtying headroom + `512 MB` replication buffers | **`8.90 GB` peak host RAM required** |
| **Right-Sized Node Selection** | Keep steady RSS `<35–45%` of physical VM RAM (`8.9 GB < 16 GB`) | **1 Primary + 2 Cross-AZ Replicas on `16 GB RAM` VMs** (or 2× `16 GB` shards) |
| **Read & Throttled Write RPS** | `50,000 GETs/sec` (`<35%` of 1 Redis vCPU, `120 Mbps` NIC) + throttled TTL refresh (`<800 EXPIREs/sec`) | **Single-digit millisecond failover, `<40%` single-core CPU** |

### Deep-Dive Walkthrough: Login, Request Verification, Refresh & Global Revocation

Seeing how every byte moves during the four critical lifecycle moments makes the trade-offs concrete:

1. **Moment 1 — Login & Session Creation (`POST /auth/login`)**:
   - Web Pod 3 verifies Argon2id password + WebAuthn passkey against PostgreSQL (`users` row holds `id = 88412`, `auth_version = 7`).
   - Pod 3 reads 32 random bytes from OS CSPRNG (`/dev/urandom`), encodes `raw_token` (`43` base64url chars), and computes `token_hash = sha256(raw_token)`.
   - Pod 3 pipelines two commands to Session Redis (`0.5 ms` RTT):
     - `SET sess:{token_hash} {uid:88412, av:7, iat:1735200000, abs_exp:1735804800} EX 86400` (`24h` idle sliding window, `7d` absolute cap).
     - `SADD user_sess:88412 {token_hash}` + `EXPIRE user_sess:88412 604800` (device index bounded to max 10 active sessions per user; oldest evicted if `SCARD > 10`).
   - Browser receives `Set-Cookie: __Host-sid={raw_token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`.
2. **Moment 2 — High-Speed Authenticated Request on Any Pod (`GET /api/orders`)**:
   - Request lands on Web Pod 27 (Pod 3 was terminated 10 minutes ago during a deploy!).
   - Pod 27 hashes `__Host-sid` in `0.002 ms`, fetches `GET sess:{token_hash}` from local-AZ Redis read replica or primary (`0.4 ms`), checks `now < abs_exp`, and confirms `TTL` (`21 hours` left > `18h` 75% threshold → **skips redundant `EXPIRE` write**!).
3. **Moment 3 — Zero-Downtime Pod Termination Mid-Checkout**:
   - The shopper fills out shipping details (`Pod 27`), applies a promo code (`Pod 11`), and submits payment (`Pod 4`). Because zero checkout cart or auth state lived in Pod 27's heap, killing Pod 27 mid-form causes **zero user-visible hiccup**.
4. **Moment 4 — Emergency Compromised-Account Kill Switch (`POST /auth/logout-all`)**:
   - User or security admin triggers global sign-out. Any web pod increments `auth_version = 8` in PostgreSQL, reads `SMEMBERS user_sess:88412` (`3` active devices: laptop, phone, tablet), and executes `UNLINK sess:{h1} sess:{h2} sess:{h3} user_sess:88412` in one atomic pipeline (`0.6 ms`).
   - If the architecture also uses 60-second internal Phantom JWTs, bumping a tiny `revoked_user:88412 = 8` key in edge gateway cache invalidates even in-flight 60-second tokens immediately!

### Browser Cookie Security Checklist for Stateless Fleets

- **`__Host-` Prefix**: Guarantees the cookie was set over `Secure` HTTPS, targets `Path=/`, and omits `Domain`—preventing a compromised marketing subdomain (`blog.example.com`) from planting a forged session cookie on `app.example.com`!
- **`HttpOnly`**: Blocks client-side JavaScript (`document.cookie`) from reading the session token during an XSS vulnerability, forcing attackers out of passive token exfiltration.
- **`SameSite=Lax` + Explicit Anti-CSRF**: Stops cross-origin `POST` form submissions automatically while keeping top-level external links (`<a href="...">` from email/Slack) signed in smoothly; pair with `Sec-Fetch-Site` header validation or cryptographic CSRF tokens bound to `session_id`.

## Failure Modes: What Happens When You Skip This

1. **Co-Tenanted Cache + Session Redis Evicts Logged-In Buyers (`allkeys-lru` War Story)**
   - **Trigger**: To save `$90/month`, a team stores both product-catalog search caches (`12 GB` bursty) and active customer login sessions (`2 GB`) inside one shared Redis cluster set to `maxmemory-policy = allkeys-lru`.
   - **Exact Cascade**: At 11:00 AM, an aggressive SEO bot crawls 800,000 long-tail product pages. Redis hits `maxmemory` and evicts least-recently-used keys—purging **600,000 active login sessions** belonging to real shoppers who paused 3 minutes on the shipping address form! When they click "Pay Now," their session is gone.
   - **Architectural Fix**: **Physically isolate your Session Redis cluster from your Cache Redis cluster** ([Redis vs Memcached](/architecture/28-redis-vs-memcached)). Cache clusters run `allkeys-lru` (safe DB fallback); Session clusters are primary state stores running `noeviction` (with urgent paging at `70%` memory) or `volatile-ttl`.

2. **Returning `HTTP 401` Instead of `503` During a Redis Blip Triggers a Mobile Password-Hashing DDoS**
   - **Trigger**: Session Redis experiences a `4-second` network partition during Sentinel failover. Auth middleware catches the Redis socket timeout and returns **`HTTP 401 Unauthorized`** instead of **`HTTP 503 Service Unavailable`**.
   - **Exact Cascade**: Two hundred thousand active iOS/Android mobile apps receive `401`—which mobile auth SDKs interpret as *"token permanently revoked—delete stored Keychain credentials and show the Login screen!"* Seconds later, 200,000 users re-submit passwords and SMS MFA codes simultaneously. Because Argon2id / bcrypt intentionally burns **`250 ms` of CPU per password check**, `10,000 logins/sec` requires **`2,500 vCPUs`**, completely melting your auth fleet for an hour!
   - **Architectural Fix**: Return **`401 Unauthorized` ONLY when a token is positively verified as invalid, expired, or revoked**. Whenever the session store itself is unreachable or timing out, protected endpoints **MUST fail closed with `HTTP 503 Service Unavailable` + `Retry-After: 3`** so clients retry cleanly with existing tokens intact!

3. **Failing Open to "Guest Context" Corrupts User Carts & Pricing**
   - **Trigger**: Trying to be "resilient," a developer catches `RedisConnectionError` in session middleware, sets `ctx.user = AnonymousGuest`, and lets requests proceed.
   - **Exact Cascade**: While harmless on a static `/about` page, when a logged-in B2B buyer's SPA calls `/api/cart/sync` during that 2-second Redis blip, the server sees `AnonymousGuest` and returns an empty guest cart payload or public retail pricing—causing the browser SPA's local state reducer to overwrite the customer's 40-item saved cart!
   - **Architectural Fix**: Default **all routes to fail closed (`503` on store timeout)**, and require an explicit opt-in decorator (`@PublicAnonymousAllowed`) strictly on idempotent public content reads that never mutate client-synced account state.

4. **Session Fixation & Post-Demotion Privilege Persistence**
   - **Trigger**: An app issues a `sid` cookie to anonymous visitors for guest carts and simply attaches `user_id = 402` to that **same `sid` string** after login; additionally, RBAC roles (`["admin"]`) are copied into a 24-hour JWT/session without checking account changes.
   - **Exact Cascade**: An attacker who tricked a user into using a pre-seeded `sid` link prior to login now owns an authenticated session (**Session Fixation**), and an employee terminated by HR at 10:00 AM keeps full `"admin"` data-export access until 10:00 AM tomorrow!
   - **Architectural Fix**: **Always mint a brand-new `session_id` and destroy the pre-login key** on every authentication or privilege-elevation step, and validate `auth_version` (or push invalidations to Redis) whenever roles, MFA, or employment status change.

5. **Multi-Region Active-Active Session Split-Brain ("Logged Out Across the Atlantic")**
   - **Trigger**: A global travel site runs active-active regions in `us-east-1` and `eu-west-1` behind Anycast routing, each with an isolated regional Redis cluster and async cross-region replication (`350 ms` lag under spike). A mobile traveler on a VPN or dual-stack cellular network logs in via `us-east-1` and their immediate post-login redirect routes to `eu-west-1` `80 ms` later.
   - **Exact Cascade**: `eu-west-1` Redis does not have `sess:{hash}` yet, returning `401` and bouncing the user right back to `/login` in a maddening login redirect loop!
   - **Architectural Fix**: Encode a lightweight 2-byte **home-region hint prefix** (`us1_<opaque_token>`) or set a short 10-second signed login-bootstrap JWT cookie alongside the opaque session token so edge routers either pin the user's home cell or verify the freshly minted login cryptographically during the 1-second cross-region replication window!

## 💡 Tips & Tricks

- **Latency**: Deploy the **Phantom Token Pattern** at your API Gateway when scaling past 5–10 microservices: browsers hold only a tiny `80-byte` opaque cookie; Envoy/Kong looks up the session once in local-AZ Redis (`0.4 ms`), enforces instant revocation, and forwards a short-lived `60-second` asymmetrically signed JWT internally so downstream services verify identity locally in `0.02 ms` with zero internal Redis traffic!
- **Operations**: Migrate a legacy sticky-session monolith to stateless Redis with **zero user logouts** using a 3-release rollout: **(1)** Dual-write local RAM + Redis (read local, fallback Redis), **(2)** Read primary from Redis & turn off load-balancer sticky cookies, **(3)** Delete local session map and chaos-test terminating pods mid-session.
- **Safety**: Enforce **dual session clocks**: a **Sliding Idle Timeout** (e.g., `2 hours` of inactivity for financial dashboards) *plus* an un-extendable **Absolute Maximum Lifetime** (e.g., `12 hours` or `7 days`) so an automated keepalive script cannot keep a hijacked cookie valid indefinitely.
- **Performance**: Use Redis Hash or MsgPack binary serialization with short field keys (`u`, `t`, `v`, `e`) rather than verbose pretty-printed JSON keys (`authenticated_organization_tenant_identifier`); saving 180 bytes per key across 20M sessions trims `3.6 GB` of live primary + replica RAM instantly.
- **Cost**: Keep session records lean (`<250 bytes`—just `user_id`, `tenant_id`, `auth_version`, and timestamps). Never stuff 15 KB of shopping-cart items, UI preferences, or full user profile avatars into the session object loaded on every single API request!

### Zero-Downtime Signing Key Rotation (JWKS Lifecycle)

If your stateless tier uses signed internal or external JWTs (`EdDSA` / `ES256`), hardcoding a single static secret env var means rotating a leaked or expiring key logs out 100% of in-flight requests! Always wire asymmetric **JWKS (`kid` Key ID) Dual-Key Overlap**:

1. **Publish New Public Key Early (`t = -24 hours`)**: Generate key pair `kid = "2026-10-b"`. Add its **public key** to your `/.well-known/jwks.json` endpoint alongside active key `kid = "2026-09-a"` **24 hours before** signing a single token with `"2026-10-b"`, ensuring every microservice cache (`15m` JWKS refresh TTL) already trusts both keys.
2. **Switch Signing Key (`t = 0`)**: Flip the auth issuer to sign newly minted `10-minute` JWTs with private key `kid = "2026-10-b"`. Both `"2026-09-a"` (existing tokens) and `"2026-10-b"` (new tokens) verify cleanly with `0` errors.
3. **Retire Old Key (`t = +1 hour` or Emergency Drain)**: Once the `10-minute` maximum token TTL expires (plus `5m` clock-skew margin), remove `"2026-09-a"` from `jwks.json` cleanly.

## ⚠️ Edge Cases & Gotchas

- **4 KB Browser Cookie Cliff (`HTTP 431`)**: Enterprise B2B users assigned to 80 teams or 150 fine-grained permission scopes routinely push stateless JWT cookies past **4,096 bytes** (where Chrome/Safari **silently drop the `Set-Cookie` header completely!**) or **8 KB** (NGINX `large_client_header_buffers` `400/431` error)—breaking logins *exclusively* for your highest-paying enterprise admins! Keep browser cookies under `256 bytes`.
- **`SameSite=Strict` Breaks Email & OAuth Links**: Setting `SameSite=Strict` causes browsers to strip the session cookie on the initial top-level click when an already-signed-in user clicks a report link from Slack, Jira, Gmail, or an OAuth callback—making your app look broken on first load! Use **`SameSite=Lax`** on session cookies combined with anti-CSRF tokens / `Sec-Fetch-Site` validation on state-changing requests.
- **Async Redis Replication 2-Millisecond Failover Window**: Standard Redis replication to standby nodes is asynchronous. If Primary crashes hard `2 ms` after committing a brand-new `SET sess:{hash}` before streaming those bytes to the replica, users who logged in during that exact `2 ms` window simply see a clean login prompt once—acceptable for web auth, unlike payment ledgers.
- **Concurrent Tab Refresh Race**: Mobile networks and waking laptops frequently fire 4 parallel API calls right as an access token expires. Always retain rotated refresh tokens in an **idempotent 15-second grace cache** returning the same replacement token pair to same-device concurrent requests before triggering theft revocation.
- **Redis Single-Threaded `KEYS *` Outage During Admin Session Lookup**: Never scan active sessions for a user via `KEYS sess:*` or unindexed Lua scans (`O(N)` across 10 million keys freezes the single Redis command thread for `3–8 seconds`, stalling **every single HTTP request across your entire company**!). Maintain the explicit per-user set `user_sess:{user_id}` (`O(K)` where `K <= 10` devices) and disable `KEYS` in Redis ACLs (`rename-command KEYS ""`).
- **WebSockets & Long-Lived Streams Outliving Session Revocation**: HTTP session middleware only runs once during the initial WebSocket `HTTP 101 Switching Protocols` upgrade handshake! If an employee's session is revoked 10 minutes later, an already-open WebSocket stays connected forever unless your Redis revocation handler also publishes `{type: "SESSION_REVOKED", uid: 88412}` onto a Redis Pub/Sub channel that prompts WebSocket gateways to close matching sockets immediately.

### Session Architecture Quick Audit Before Production Launch

1. **Pod-Kill Chaos Test**: Log in a test browser, begin a 3-step checkout flow, forcefully `kill -9` the web pod that served step 1, and verify step 2 and step 3 complete with zero re-login or lost form state.
2. **Store-Down Fail-Closed Test**: Block network access to Session Redis in staging for `10 seconds`; confirm `/api/account/*` returns **`HTTP 503` (never `200 Guest` and never `401 Wipe-Credentials`)** and recovers automatically when unblocked.
3. **Revocation Latency Test**: Trigger "Log out all devices" and verify an active token stops working on a different web pod in **`<100 milliseconds`**.

## 🧠 Spot the Architecture Flaw

A streaming platform with **8 million active logged-in users** (`35,000 authenticated RPS` at prime-time peak) backs its stateless web pods with **1 Redis Primary + 1 Replica running on two `8 GB RAM` VMs** (`maxmemory = 6.5gb`, `maxmemory-policy = noeviction`, RDB background snapshots configured every 15 minutes via `save 900 1000`):

- Each session key stores a `550-byte` JSON user summary (`8M × (550 B JSON + 100 B Redis key/metadata overhead) = 5.2 GB` raw → **`6.1 GB` actual steady RSS with jemalloc fragmentation**).
- To maintain a sliding 7-day session expiry, authentication middleware executes `SET sess:{hash} {updated_last_seen_json} EX 604800` **on every single authenticated HTTP request (`35,000 RPS`)**.

At 9:00 AM (`3M` active sessions), everything hums smoothly. At 8:15 PM prime time (`8M` active sessions, `6.1 GB` RSS), **the Redis Primary VM abruptly dies with a Linux kernel OOM kill at the exact 15-minute mark**, triggering a failover loop that kills the promoted Replica 15 minutes later! Explain the exact kernel + Redis math behind the crash and specify the two fixes.

<details>
<summary>Check your reasoning</summary>

**The Flaw: 100% Copy-on-Write (`fork()`) Memory Doubling Caused by Unthrottled `35,000/s` Sliding-TTL Writes on an `85%+` Full `8 GB` VM**.

1. **The Exact Memory & `fork()` Crash Math**:
   - At 8:15 PM, Redis already consumes **`6.1 GB` RSS** on an **`8.0 GB` VM** (leaving `<1.4 GB` free RAM after Linux kernel/OS buffers).
   - At the 15-minute mark (`save 900 1000`), Redis calls `fork()` to write an RDB snapshot (`BGSAVE`). Linux shares the `6.1 GB` memory pages read-only between parent and child via **Copy-on-Write (CoW)**.
   - However, because middleware fires **`35,000 unconditional `SET` writes per second`** mutating `last_seen` across active keys, the parent Redis process **dirties nearly 100% of those `6.1 GB` 4-KB memory pages** during the multi-second disk RDB dump!
   - Linux CoW must allocate duplicate physical pages for every mutated page, driving host RAM demand toward **`6.1 GB + ~5.5 GB = 11.6 GB`** on an `8 GB` box—forcing the Linux OOM Killer to `SIGKILL` the Redis Primary (and 15 minutes later, the promoted Replica!).
2. **The Two Architectural Fixes**:
   - **Throttle sliding-TTL writes**: Only send `EXPIRE` when remaining TTL drops below `5 days` (cutting writes by `99.5%` from `35,000/s` down to `<150/s`, keeping `BGSAVE` CoW page dirtying under `<2%`!).
   - **Shrink session payload & right-size RAM headroom**: Strip cached profile bloat out of the session record (`550 B → 140 B`, dropping live RSS from `6.1 GB` to `~2.4 GB`) and run on **`16 GB RAM` nodes** so steady RSS never exceeds `45%` of physical host memory.

</details>
