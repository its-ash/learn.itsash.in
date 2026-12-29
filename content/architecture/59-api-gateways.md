---
title: "API gateways"
description: "Centralize transport policy without concentrating domain rules."
section: "Security and isolation"
tags: ["security and isolation", "client", "gateway", "service policy", "data"]
---

# API gateways

💡 **In plain English**: An API gateway concentrates transport policy (TLS, headers, auth, rate limits) so individual services stay simple. But concentrate *transport policy only*; never concentrate domain rules (business invariants belong inside the owning service or you create an untestable monolith).

Walk into a fast-growing engineering organization with twenty microservices and no coherent ingress architecture, and you will witness one of two opposite train wrecks.

In the first, mobile and web apps hardcode twenty distinct service hostnames—forcing five product teams to re-implement TLS termination, CORS headers, JWT signature checks, W3C trace injection, body-size limits, and IP rate limiting slightly differently across Go, Python, and Java repositories (inevitably leaving two services wide open).
In the second, a platform team overcorrects and builds a monstrous "Smart Enterprise Gateway" packed with custom SQL queries, cross-service payload joins, and domain business rules—creating a deployment bottleneck where no product team can ship an order field without coordinating a risky monolith gateway release.

A Principal Architect draws an uncompromising line through the ingress tier: **centralize transport policy, decentralize domain logic**.
The API Gateway owns protocol mechanics—TLS 1.3 and HTTP/3 termination, request size caps, untrusted header sanitization, cryptographic identity verification, coarse perimeter rate limiting, versioned routing, and deadline propagation.
Upstream domain services retain 100% ownership of business invariants, resource-level authorization, and database schemas.
Engineered this way, the gateway absorbs internet chaos at the edge in single-digit milliseconds while every backend team deploys autonomously.

::request-flow{notes="Send a versioned request to the shared entry point.|Enforce size limits and establish trusted context.|Check the caller’s permission for the specific operation.|Scope the final lookup to the authorized resource." actions="Route,Forward,Query,Reject" fork="2" branch="Rate limit" reason="Reject excess requests" steps="Client/Gateway/Service policy/Data"}
::

::scale-bars{title="Live traffic split and managed quota headroom" bars="Stable Envoy pods,95,95pct live traffic|Canary pods,5,5pct traffic wave|AWS REST regional quota,16.7,10000 of 60000 sustained RPS"}
::

### Quick Thought Experiment

A bank's API Gateway validates a caller's OAuth JWT, confirms `sub = "user_alice"` and `scope = "transfers:write"`, and sees `POST /v2/transfers` with `{ "from_account": "acc_991", "to_account": "acc_442", "amount": 5000 }`.
Should the API Gateway authorize whether Alice is permitted to move `$5,000` out of `acc_991`?

<details>
<summary>Check your reasoning</summary>

**No!
The gateway must verify *identity and coarse transport scope*, then let the Transfers Service authorize the *account relationship and domain state*.**

Deciding whether Alice can transfer `$5,000` out of `acc_991` requires knowing whether Alice is a primary owner or restricted signatory on `acc_991`, whether `acc_991` is currently frozen under fraud review, whether `$5,000` exceeds her remaining daily transfer limit, and locking the ledger balance atomically.
Putting ledger database replicas and domain rules inside the API Gateway couples every microservice schema change to the ingress proxy and turns the gateway into a distributed monolith!

</details>

## Production Topology & Component Wiring

A high-throughput ingress architecture separates L3/L4 volumetric absorption, L7 stateless proxy workers, and asynchronous control-plane configuration so live user traffic **never** depends on a configuration database staying up.

1. **Anycast Edge & L4 Load Balancer (Cloudflare / AWS NLB)**:
   - Public DNS resolves to an Anycast CDN/WAF perimeter that absorbs volumetric SYN/UDP floods, drops malformed HTTP request-smuggling frames, caches public static assets, and forwards clean dynamic API streams over persistent connections to regional L4 Network Load Balancers.
2. **Stateless L7 API Gateway Data Plane (Envoy Proxy / NGINX / Kong)**:
   - A horizontally scaled pool of stateless Envoy or NGINX pods across 3 Availability Zones terminates external TLS 1.3 (`HTTP/2` and `HTTP/3 QUIC` for lossy mobile networks) and multiplexes upstream calls over **warm, persistent HTTP/2 or HTTP/1.1 keepalive connection pools** directly to Kubernetes pod IPs (bypassing redundant internal VIP hops and eliminating per-request TCP + TLS handshakes).
3. **Deterministic In-Memory Transport Filter Pipeline (`< 4 ms` p99 budget)**:
   - *Sanitize & Bound*: Enforce strict header limits (`max 8 KB`) and JSON body caps (`client_max_body_size = 2 MB`—redirecting large binary uploads straight to S3 pre-signed URLs!), normalize URL paths (blocking `../` path traversal confusion), and **strip all untrusted internal headers** (`X-User-*`, `X-Tenant-*`, spoofed `X-Forwarded-For` hops).
   - *Authenticate & Shed*: Verify `EdDSA` JWT signatures locally against cached JWKS keys (or resolve Phantom Token cookies in Redis), enforce coarse per-IP and per-tenant token buckets, and attach W3C `traceparent` plus a monotonic deadline header (`x-request-deadline-ms` / `grpc-timeout`).
   - *Route & Canary Split*: Match versioned routes (`/v2/orders/*`), shift weighted canary percentages (`95% stable / 5% canary`), and eject unhealthy backend pods within milliseconds via passive outlier detection.
4. **Static-Stable Control Plane (Envoy xDS / Declarative GitOps CRDs)**:
   - Teams define their own route contracts in Git via namespace-scoped **Kubernetes Gateway API (`HTTPRoute`)** manifests validated by CI linters for path collisions and timeout invariants.
   - The Control Plane compiles and streams route snapshots over xDS gRPC to Envoy workers.
     **Static stability guarantee**: Envoy pods hold the last-known-good snapshot in memory and on local disk—if the xDS Control Plane crashes completely for 4 hours, the Data Plane continues routing 100% of live customer traffic without dropping a single packet!
5. **Upstream Domain Services & Replicated Shards**:
   - Domain services receive verified caller context over cluster mTLS, enforce fine-grained object authorization (see [Authentication vs authorization](/architecture/58-authentication-vs-authorization)), route writes to the primary shard by entity ID, and let asynchronous database replication propagate state to read replicas.

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## Trace the deployment

In this example NGINX sits between the client and two application servers.
It chooses one healthy server per request.
The application chooses the database shard by order ID.
Only the database replication process sends a second copy to a replica.
Write two orders, copy one and check which order is missing on the read path.

::network-lab
::

## Technology Choices & Critical Parameters

Default Linux socket settings and unguarded proxy retries are responsible for some of the most infamous gateway outages in production history.

| Gateway Engine | Production Sweet Spot | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Envoy Proxy** (Envoy Gateway / Contour / Istio Ingress) | High-scale REST + gRPC, dynamic xDS canary routing, adaptive concurrency, circuit breaking | `max_connections=50000`; `max_pending_requests=2048`; retries strictly on idempotent routes with `retry_on=connect-failure,refused-stream` + **`retry_budget=20%`**; outlier detection `consecutive_5xx=5`, `base_ejection_time=30s`, **`max_ejection_percent=50%`**. | Leaving `max_ejection_percent=100%` causes Envoy to eject **every single backend pod** during a 2-second shared database hiccup, blackholing 100% of traffic even after the database recovers! |
| **NGINX / OpenResty** | Ultra-low-footprint HTTP reverse proxy, edge micro-caching, deterministic C performance | `worker_processes auto`; `worker_rlimit_nofile 262144`; `worker_connections 65535`; `client_max_body_size 2m`; `proxy_connect_timeout 2s`; `proxy_read_timeout 8s`; **`upstream { keepalive 512; keepalive_requests 10000; }`** + `proxy_http_version 1.1; proxy_set_header Connection "";`. | Forgetting `upstream keepalive` + `proxy_http_version 1.1` opens/closes a new TCP socket on every request, exhausting all 28,232 Linux ephemeral ports (`TIME_WAIT`) at **`~470 RPS`** per upstream IP (`502 Bad Gateway`)! |
| **Kong / Apache APISIX** | Public partner developer portals, API-key monetization, rich plugin ecosystems | Run in **DB-less declarative mode** (or decoupled Control Plane / Data Plane hybrid mode); size `lua_shared_dict` (`256m–512m`) so JWKS, route tables, and local rate counters never evict under load. | Coupling Data Plane workers synchronously to a shared Postgres/Cassandra config DB means any config-DB failover freezes API routing across the entire company. |
| **Managed Cloud Gateways** (AWS API Gateway / Cloudflare Workers) | Serverless Lambda backends, spiky low-ops external webhooks | AWS API Gateway hard payload cap `10 MB`, max integration timeout `29s` (default), regional account throttle `10,000 RPS` (`5,000` burst) unless quota-escalated. | Routing `60,000 sustained internal RPS` through AWS REST API Gateway (`~$1.00–$3.50 / million`) burns **`$155,000–$540,000/month`**, whereas 6 reserved Envoy pods handle the same load for **`<$1,800/month`**! |

## Capacity & Sizing Math

Let us size a 3-AZ **Envoy API Gateway Fleet** handling **80,000 peak RPS** across **300,000 concurrent persistent mobile HTTP/2 & WebSocket clients** within a strict **100 ms end-to-end SLA**:

| Resource / Budget | Formula & Engineering Multipliers | Concrete Production Numbers |
| :--- | :--- | :--- |
| **1. End-to-End Latency Budget** | `100 ms` total SLA − `25 ms` mobile last-mile RTT = `75 ms` datacenter budget; Gateway slice = TLS decrypt + EdDSA verify (`0.05 ms`) + local/pipelined Redis quota (`0.8 ms`) + L7 route & warm pool forward (`1.6 ms`) | **`≤ 4.5 ms` p99 Gateway overhead**, preserving **`70.5 ms`** for microservice logic & database queries |
| **2. Downstream Client Socket RAM** | `300,000 concurrent TLS connections` × `~24 KB/conn` (TLS session state + Linux kernel `sk_buff` read/write buffers + HTTP/2 HPACK dynamic header table) | **7.2 GB total connection RAM** across the gateway fleet |
| **3. Upstream Keepalive & FD Math** | `40 upstream microservices` × `128 warm keepalive sockets/pod` = `5,120 upstream FDs` + `50,000 downstream FDs/node` | **`~55,120` active file descriptors/node** → set `ulimit -n 262144` and `ip_local_port_range = 1024 65535` |
| **4. Compute & AZ Failover Fleet** | One `8-vCPU` ARM64 node (`c7g.2xlarge`) routes `~28,000 HTTP/2 RPS` at `60%` safe CPU (`22,000 RPS` conservative budget allowing TLS reconnect bursts). `80,000 / 22,000 = 3.64` active nodes → scale for **3-AZ loss survival (`N + 2`)** | **6 Gateway nodes (`2 per AZ × 3 AZs`, `8 vCPU / 16 GB RAM` each = `48 vCPUs, 96 GB RAM` total)**; if 1 entire AZ dies, 4 surviving nodes run at `80k / 4 = 20k RPS/node` (**`55%` CPU—zero brownout!**) |
| **5. NIC Network Throughput** | `80,000 RPS` × (`2 KB` req + `12 KB` gzip/brotli JSON resp = `14 KB/req`) = `1.12 GB/s` (`8.96 Gbps`) fleet total ÷ `6` nodes (`4` on AZ failover) | **`1.49 Gbps/node` normal (`2.24 Gbps` during AZ loss)**—well inside `12.5 Gbps` baseline NIC limits |

## Failure Modes: What Happens When You Skip This

1. **Ephemeral Port Exhaustion (`TIME_WAIT` Brick Wall at 470 RPS)**:
   - *Trigger*:
     An engineer configures NGINX `proxy_pass http://checkout-service.prod.svc.cluster.local:8080;` pointing to a single ClusterIP VIP using NGINX's default upstream `HTTP/1.0` (`Connection: close`) without an `upstream { keepalive ...; }` pool.
   - *Exact Cascade*:
     Every single request opens a fresh TCP socket and closes it immediately after the response, leaving the 4-tuple `(gateway_ip, cluster_vip, ephemeral_port, 8080)` locked in Linux `TIME_WAIT` for `60 seconds`.
     With `28,232` default ephemeral ports (`32768–60999`), each gateway pod hits a hard mathematical ceiling at `28,232 / 60 = 470.5 RPS`!
     At `500 RPS`, `connect()` fails with `EADDRNOTAVAIL`, returning **`502 Bad Gateway` on 50% of traffic while Gateway and Backend CPUs sit idle at 8%**!
   - *Architectural Fix*:
     Configure persistent upstream connection pools (`keepalive 512; proxy_http_version 1.1; proxy_set_header Connection "";` in NGINX, or HTTP/2 connection pooling in Envoy) **and** load-balance directly across individual backend Pod IPs via EndpointSlices so warm sockets serve tens of thousands of requests without opening new TCP ports.

2. **Gateway Retry Storm + Non-Idempotent Double Charges**:
   - *Trigger*:
     The gateway enables `retries = 3` across all `502/503/504/timeout` errors with a `2.0s` read timeout—including `POST /v1/orders/pay` without requiring client `Idempotency-Key` headers or configuring an Envoy Retry Budget.
   - *Exact Cascade*:
     A brief 2.2-second PostgreSQL WAL checkpoint pause causes live payment requests to cross `2.0s`.
     The gateway immediately fires **3 retry attempts per user**, multiplying database load by **`4×` (`80k → 320k RPS`)** and pushing PostgreSQL into total lockup—while charging customers' credit cards **2–4 times** because their first attempt actually finished committing at `2.15s` right after the gateway disconnected!
   - *Architectural Fix*:
     Never auto-retry non-idempotent `POST`/`PATCH` routes at the proxy unless the request carries a verified `Idempotency-Key` and fails on `connect-failure` / `refused-stream` (guaranteed zero server execution before bytes were processed); cap fleet-wide retries with an **Envoy `retry_budget` (`≤ 20%` of active requests)**.

3. **Timeout Inversion & Zombie Backend Exhaustion**:
   - *Trigger*:
     The mobile app HTTP client times out at `4 seconds`, the API Gateway `proxy_read_timeout` is left at `60 seconds`, and downstream services do not read incoming deadline headers.
   - *Exact Cascade*:
     During a partial slowdown, impatient users tap "Retry" every 4 seconds.
     Even though the mobile client disconnected 56 seconds ago, the gateway and backend hold database transactions and worker threads open grinding away on 15 abandoned duplicate requests per user—starving every fresh request of PgBouncer connections.
   - *Architectural Fix*:
     Enforce **strictly decreasing timeouts down the call tree** (`Mobile 10s → CDN 9s → Gateway 8s → App Service 6.5s → Postgres statement_timeout 5s`), enable `proxy_ignore_client_abort off` / HTTP/2 `RST_STREAM` cancellation propagation, and pass remaining budget (`grpc-timeout` / `X-Deadline-Ms`) so downstream services abort expired work before starting SQL queries.

4. **Global Routing Push Brick ("The Misplaced Wildcard")**:
   - *Trigger*:
     Multiple teams edit a monolithic `nginx.conf` or global Envoy config map directly; one developer adds a greedy route prefix `/v1/* → catalog-service` above `/v1/payments/*` (or introduces a catastrophic backtracking regex path matcher).
   - *Exact Cascade*:
     The global reload pushes to all 6 gateway nodes simultaneously in 1 second, misrouting payment captures to `404` or pinning all 48 gateway vCPUs at **100% in regex ReDoS evaluation**—taking down every API across the entire company at once.
   - *Architectural Fix*:
     Ban arbitrary PCRE backtracking regexes in gateway path matchers (use prefix/exact/RE2 linear-time matchers only), isolate team routes via namespace-scoped `HTTPRoute` CRDs validated for overlap in CI, and roll out gateway config updates via a **1-pod canary wave (`5%` traffic, 3-minute automated 5xx watch)** before updating the remaining fleet.

## 💡 Tips & Tricks

- **Throughput & Cost**: **Keep large binary payloads (`> 2–5 MB`) completely off your API Gateway!** Proxying a `500 MB` video upload or `200 MB` CSV export download through Envoy/NGINX saturates proxy RAM buffers, ephemeral temp disks, and cross-AZ NIC bandwidth.
  Have your API return a short-lived (`60-second`), size-bounded **S3 / GCS Pre-Signed URL** (`1 KB` JSON) so clients transfer binary blobs directly to/from object storage edge endpoints.
- **Architecture (Gateway vs. BFF)**: Do not stuff UI-specific JSON reshaping, multi-service GraphQL joins, or mobile-vs-web field stripping into your edge ingress proxy!
  Keep one thin, rock-solid **Edge Transport Gateway** in front, and deploy independent **Backend-for-Frontend (BFF)** microservices (`mobile-bff`, `web-bff`, owned by those frontend teams) *behind* the gateway when screens need tailored aggregation.
- **Resilience**: Pair active `/health/ready` checks (`5s` interval) with **Envoy Passive Outlier Detection** (`consecutive_5xx = 5` ejects a bad pod in `< 50 ms` for `30s`, bounded by `max_ejection_percent = 50%`).
  Active health checks often return `200 OK` on a pod whose downstream thread pool or disk write path is broken; passive outlier detection spots real 5xx traffic failures 100× faster while the `50%` safety ceiling prevents total-fleet ejection cascades.
- **Evolution**: Execute **Strangler Fig monolith migrations** seamlessly at the gateway: route `/api/v1/invoicing/*` (`1% → 10% → 50% → 100%`, or dark-shadow traffic mirroring via Envoy `request_mirror_policies`!) from the legacy monolith to the new Invoicing service without changing a single mobile client hostname or shipping an app-store update.
- **Observability**: Log a single structured JSON access event at the gateway containing `trace_id`, `upstream_addr`, `request_time` (total wall time), and **`upstream_response_time`** (backend wait time).
  Comparing `request_time - upstream_response_time` tells you in 2 seconds whether a latency spike lives inside a slow client upload/gateway filter or inside the backend microservice!

## ⚠️ Edge Cases & Gotchas

- **Spoofed `X-Forwarded-For` Rate-Limit & Geo-IP Bypass**: If your gateway appends to whatever `X-Forwarded-For` header the client sent and downstream rate-limiters/audit logs read the *first* (leftmost) IP (`X-Forwarded-For: <attacker_fake_ip>, <real_client_ip>`), any script sending random `X-Forwarded-For` values per request completely bypasses IP rate limiting and geo-restrictions!
  Configure exact **`xff_num_trusted_hops`** in Envoy (or `set_real_ip_from` trusted CDN CIDRs + `real_ip_recursive on` in NGINX) and read the **rightmost untrusted IP**.
- **HTTP Request Smuggling (`CL.TE` / `H2.TE` Desynchronization)**: When a front CDN/ALB downgrades HTTP/2 to HTTP/1.1 toward an API Gateway over a shared keepalive connection, subtle disagreements over duplicate `Content-Length`, `Transfer-Encoding: chunked`, or obs-fold headers allow an attacker to smuggle a hidden prefix request into the TCP stream—hijacking the *next* innocent customer's cookie/response!
  Enforce strict RFC 9112 framing at ingress (`reject_headers_with_underscores`, reject dual `CL`+`TE`), and speak **end-to-end HTTP/2** across internal proxy hops.
- **Path Normalization Mismatches (`/v1/public/../admin/users`)**: If your gateway checks ACL rules *before* normalizing URL dot-segments or percent-encoding (`/v1/public/%2e%2e/admin/users` matches `/v1/public/*` → skip auth!), and then the upstream framework normalizes the path to `/v1/admin/users`, attackers bypass gateway authentication altogether!
  Enable `normalize_path: true` and `merge_slashes: true` in Envoy **before** route/filter evaluation, and reject encoded `%2f` / `%2e` traversal sequences at ingress.
- **Streaming SSE / WebSocket / LLM Token Timeout Cuts**: Standard `8s` REST `proxy_read_timeout` settings will sever quiet WebSocket connections or streaming LLM Server-Sent Events (SSE) pauses mid-thought—and NGINX `proxy_buffering on` buffers the entire LLM stream in RAM instead of delivering tokens incrementally!
  Isolate streaming routes (`/v1/chat/stream`, `/ws`) onto dedicated route policies with `proxy_buffering off` (`X-Accel-Buffering: no`), `30s` heartbeat frames, and explicit `max_stream_duration` budgets.
- **gRPC L4 Load-Balancing Skew**: Routing internal gRPC (HTTP/2) through a naive L4 TCP load balancer (`ClusterIP` kube-proxy iptables) pins every multiplexed RPC from one gateway pod onto **one single backend pod** forever, leaving newly scaled backend pods at `0%` CPU!
  Because Envoy is an L7 HTTP/2-aware proxy, configure Envoy to discover **headless Kubernetes EndpointSlices** and balance individual HTTP/2 streams across all healthy pod IPs evenly.

## 🧠 Spot the Architecture Flaw

An e-commerce company deploys **4 NGINX API Gateway VMs** (`8 vCPU, 16 GB RAM`, default Linux `ip_local_port_range = 32768 60999`, `tcp_fin_timeout = 60`) in front of an internal Order Service L4 VIP (`10.0.4.50:8080`) backed by 30 healthy Go pods.
Their NGINX configuration sets:
- `proxy_pass http://10.0.4.50:8080;` (default NGINX upstream HTTP/1.0, no `upstream keepalive` block)
- `proxy_read_timeout 30s;`
- `proxy_next_upstream error timeout http_500 http_502 http_503 http_504;` across all routes, including `POST /v1/checkout`.

During a flash sale, right as traffic crosses **7,500 RPS**—less than 10% of what 32 NGINX vCPUs can theoretically handle—**60% of requests suddenly fail with `502 Bad Gateway`**, NGINX error logs flood with `connect() to 10.0.4.50:8080 failed (99: Cannot assign requested address)`, and dozens of customers tweet screenshots of **double credit-card charges**.
Prove mathematically why the gateway hit a wall below 2,000–4,000 RPS and fix both bugs.

<details>
<summary>Check your reasoning</summary>

**Bug 1 — Exact `TIME_WAIT` Ephemeral Port Exhaustion Math**:
1. Default Linux `net.ipv4.ip_local_port_range = 32768 60999` provides **`28,232` ephemeral source ports** per unique `(source_ip, dest_ip, dest_port)` tuple.
2. Because all upstream calls target **one single internal VIP (`10.0.4.50:8080`)** and omit `upstream keepalive` + `proxy_http_version 1.1`, NGINX opens a fresh TCP connection for *every single HTTP request* and closes it immediately, locking that ephemeral port in `TIME_WAIT` for **60 seconds**.
3. The hard mathematical ceiling per NGINX VM is `28,232 ports / 60 seconds = 470.5 RPS`!
Across **4 NGINX VMs**, the entire gateway cluster exhausts every single ephemeral socket at **`4 × 470.5 = 1,882 RPS`** (`~3,760 RPS` max even if `tcp_tw_reuse` recycles half after 1s timestamps)—throwing `errno 99 (EADDRNOTAVAIL: Cannot assign requested address)` → `502 Bad Gateway` on the remaining thousands of RPS while CPUs sit idle!

**Bug 2 — Non-Idempotent `proxy_next_upstream` Replay Double-Charging Customers**:
- By default, NGINX's `proxy_next_upstream` guards `POST` *unless* `non_idempotent` is set or timeouts/errors trigger upstream failover; replaying timed-out or `502`/`504` `POST /v1/checkout` requests onto a second pod without a mandatory backend `Idempotency-Key` charges the customer's card a second time whenever the first pod actually succeeded right after the timeout/reset!

**The Architectural Fix**:
1. Define an explicit `upstream orders_pool` with **`keepalive 512; keepalive_requests 10000;`** and set **`proxy_http_version 1.1; proxy_set_header Connection "";`**—reusing warm persistent sockets so new TCP handshakes drop from `7,500/sec` to `< 1/sec`.
2. Balance directly across **discovered Pod IPs (`30` endpoints)** rather than a single internal VIP (multiplying the 4-tuple port space by `30×` and removing an extra L4 hop), and widen `net.ipv4.ip_local_port_range = 1024 65535`.
3. Restrict automatic upstream retries strictly to idempotent methods (`GET`, `HEAD`) or mutations verified by an atomic server-side **`Idempotency-Key`** ledger lock.

</details>
