---
title: "Load balancing"
description: "Route uneven work to healthy instances."
section: "Scaling strategies"
tags: ["scaling strategies", "client", "load balancer", "healthy instance", "response"]
---

# Load balancing

💡 **In plain English**: Load balancing isn't “split traffic across servers.” It's “route expensive work away from busy workers while ejecting failed hosts without cascading a fleet blackout.” Three things make or break it: the *algorithm* you use (P2C beats round-robin on heterogeneous cost), the *OSI layer* you balance at (HTTP/2 multiplexing requires L7), and *upstream keepalive* (opening a fresh TCP port per request kills you at ~500 RPS).

Suppose you run a multi-tenant SaaS reporting cluster behind four identical `8-vCPU` application servers using standard **Round-Robin** load balancing. Ninety-five percent of API requests are lightweight JSON lookups finishing in **`4 milliseconds`**, while five percent are multi-year CSV/PDF tax aggregations taking **`2.2 seconds`** of solid CPU.

By pure statistical chance over a three-second window, Server 2 catches six consecutive heavy tax-export requests on its round-robin turns (`#2, #6, #10, #14...`). Server 2's CPU pins at `100%` with 13 seconds of queued work, yet Round-Robin remains completely blind to server queue depth—continuing to route every 4th fast `4-ms` lookup straight onto Server 2's stalled queue while Servers 1, 3, and 4 idle at `18%` CPU! Customers suffer erratic 8-second p99 tail latencies even though average cluster CPU is barely `38%`.

A Principal Architect understands that load balancing is not "splitting packets evenly"; it is **matching heterogeneous request cost to real-time backend capacity across OSI Layer 4 (transport) and Layer 7 (application) while ejecting degraded hosts without triggering cascading fleet blackouts**. Doing it right requires picking the right routing algorithm (**Power of Two Random Choices Least-Request** vs Round-Robin vs Bounded-Load Consistent Hashing), balancing at the **HTTP/2 or gRPC request stream layer** rather than raw TCP sockets, and maintaining warm upstream connection pools.

<details>
<summary>Quick thought experiment: Service A calls 10 pods of Service B over gRPC (which multiplexes RPCs over HTTP/2) through a default Kubernetes ClusterIP Service (`kube-proxy` L4 load balancing). When Service B scales out from 2 pods to 10 pods during a spike, why do the 8 brand-new pods sit at 0% CPU while the original 2 pods burn at 100%?</summary>

Because HTTP/2 and gRPC establish **one long-lived persistent TCP connection** and multiplex thousands of concurrent request streams inside that single TCP socket! An L4 load balancer (`kube-proxy` iptables/IPVS or AWS NLB) only makes a routing decision **once—during the initial TCP `SYN` handshake**. Every subsequent gRPC call rides down the already-open TCP pipes pinned to the original 2 pods! Fixing HTTP/2 and gRPC hot-spotting requires an **L7 frame-aware proxy** (Envoy, NGINX `grpc_pass`, Linkerd) or gRPC client-side `round_robin`/`pick_first` subchannel balancing paired with server `max_connection_age` recycling.

</details>

::request-flow{notes="Send one request to the public address.|NGINX selects one available upstream for this request.|Reserve a worker until its response completes.|Return through the proxy and measure total waiting time." actions="Send,Route,Return,Route,Return" fork="2" branch="Second instance" reason="Choose another healthy host" steps="Client/Load balancer/Healthy instance/Response"}
::

::scale-bars{title="Round-Robin CPU skew during the tax export burst" bars="Server 2 round robin,100,13 s of queued tax exports|Servers 1 3 4 idle,18,picked by pure chance|Cluster average,38,healthy average hides one hot host|Heavy request share,5,5 percent of traffic is 2.2 s exports"}
::

## Production Topology & Component Wiring

High-scale production traffic traverses a **two-tier load balancing architecture** (Edge L4 ECMP/VIP → Regional Stateless L7 Proxy Pool → Segregated Upstream Pools):

1. **Client → Anycast DNS / Edge L4 Load Balancer (Cloudflare / AWS NLB / Linux IPVS + Maglev)**
   - Multiple edge L4 routers advertise the same Anycast Virtual IP (VIP) via BGP Equal-Cost Multi-Path (ECMP) and use consistent 5-tuple connection hashing (such as Google Maglev) to forward TCP/QUIC packets at millions of packets/sec without buffering HTTP bodies.
2. **Edge L4 → Stateless L7 Reverse Proxy Tier (Envoy / NGINX / HAProxy / AWS ALB)**
   - The L7 proxy terminates TLS 1.3 (using ECDSA P-256 certificates + session tickets), parses HTTP/1.1, HTTP/2, HTTP/3, and gRPC frames, strips untrusted client `X-Forwarded-*` headers, enforces request timeouts, and maintains a **warm upstream TCP keepalive pool** to backend application pods—eliminating per-request TCP + TLS handshakes inside your private VPC.
3. **L7 Proxy → Workload-Segregated Upstream Pools (Fast Interactive Pool vs Bulk Export Pool)**
   - Using L7 path and header rules, `/api/v1/checkout` and `/api/v1/lookup` route via **P2C Least-Outstanding-Requests** to an interactive low-latency pod pool (`proxy_read_timeout = 2s`), while `/api/v1/reports/export` routes to an isolated bulk-compute pool (or async job queue) so slow multi-second exports can never cause head-of-line blocking for interactive buyers.
4. **Active + Passive Outlier Ejection & Zero-Drop `SIGTERM` Draining**
   - L7 proxies probe backend `/readyz` endpoints out-of-band (active health checks) *and* monitor live `502/503/504` streaks in-band (passive outlier ejection with a **50% panic threshold** so shared blips cannot eject the whole fleet!).
   - On pod shutdown, a `5–10s` readiness-fail window (`preStop` delay) allows load balancers to remove the endpoint before the app stops accepting sockets and drains in-flight requests cleanly.

## Trace the deployment

In this example NGINX sits between the client and two application servers. It chooses one healthy server per request. The application chooses the database shard by order ID. Only the database replication process sends a second copy to a replica. Write two orders, copy one and check which order is missing on the read path.

::network-lab
::

## Technology Choices & Critical Parameters

Selecting the right balancing algorithm and proxy parameters determines both tail latency and maximum socket capacity:

| Algorithm / Proxy Tier | How It Routes & Best Fit | Critical Tuning Parameters | Failure Boundary & Gotcha |
|---|---|---|---|
| **NGINX / OpenResty (L7)** | High-speed L7 HTTP/gRPC reverse proxy & edge cache | `worker_processes auto`, `worker_connections 16384`, `least_conn` in `upstream`, **`keepalive 256`**, `keepalive_requests 10000`, `proxy_http_version 1.1`, **`proxy_set_header Connection ""`**, `proxy_read_timeout 5s` | Omitting `keepalive` + `Connection ""` forces NGINX to open and close a **new TCP socket on every backend request**, exhausting all 28,232 ephemeral `TIME_WAIT` ports around `~470 RPS` per backend! |
| **Envoy Proxy (`LEAST_REQUEST` / P2C)** | Cloud-native L7 proxy, gRPC mesh & AI gateway | `lb_policy: LEAST_REQUEST` (`choice_count: 2` — Power of Two Random Choices), `outlier_detection` (`consecutive_5xx: 5`, `base_ejection_time: 30s`, **`max_ejection_percent: 50`**), **`healthy_panic_threshold: 50`**, `slow_start_config: 30s` | Setting `max_ejection_percent: 100` without a panic threshold lets a brief 3-second database hiccup eject **100% of app pods simultaneously**, turning a blip into a total blackout! |
| **HAProxy / AWS NLB (L4 vs L7)** | Ultra-low-latency L4 TCP passthrough or `100k+ RPS` L7 HTTP | `maxconn 100000`, `balance leastconn` (L7 mode!), `http-reuse safe`, `timeout connect 1s`, `timeout server 5s` | L4 TCP `leastconn` counts open TCP sockets, **not** multiplexed HTTP/2 or gRPC active streams. Always balance HTTP/2 and gRPC at L7! |
| **Bounded-Load Consistent Hashing** | Sharded L1 caches, WebSocket rooms, LLM KV-cache prefix affinity | `RING_HASH` / `MAGLEV` (`100–200` virtual nodes/host), **`hash_balance_factor: 125`–`150`** (caps any hot key shard at `1.25×` mean cluster load before spilling to next ring host) | Pure consistent hashing without a **bounded-load cap** routes 100% of a viral celebrity key or mega-tenant onto 1 single pod, melting it while 19 sibling pods sit idle! |

## Capacity & Sizing Math

Let us calculate the exact bimodal queueing penalty, kernel ephemeral-port wall, and proxy fleet sizing for **40,000 peak RPS**:

| Engineering Dimension | Formula / Mechanism | Concrete Production Numbers |
|---|---|---|
| **Bimodal Queue Skew (Round-Robin vs P2C)** | `95%` fast (`5 ms`) + `5%` heavy (`1,000 ms`) across 8-core hosts | Round-Robin occasionally stacks 8 heavy jobs on Host A (`1,000 ms` queue wait for a `5 ms` lookup!); **P2C (`choice_count = 2`)** avoids queued hosts with `0` global coordination, cutting p99 wait **60–85%**! |
| **Ephemeral Port (`TIME_WAIT`) Ceiling** | `28,232` Linux local ports (`32768–60999`) / `60s` `TIME_WAIT` duration | Without upstream `keepalive`: hard ceiling of **`470.5 RPS`** per `(Proxy_IP, Backend_IP, Backend_Port)` tuple! With `keepalive 256`: **`50,000+ RPS`** over 256 reused sockets. |
| **L7 Proxy Network Bandwidth** | `40,000 RPS × (2 KB req + 18 KB compressed resp)` = `800 MB/s` | **`6.4 Gbps` ingress + `6.4 Gbps` upstream = `12.8 Gbps` total duplex NIC traffic**. |
| **Concurrent Client TLS Socket RAM** | `150,000` persistent mobile/browser HTTP/2 TLS connections × `~35 KB` kernel + SSL buffers | **`~5.25 GB` total socket buffer RAM** across the L7 proxy fleet. |
| **3-AZ Fault-Tolerant Proxy Fleet** | `18,000 TLS L7 RPS` safe at `60%` CPU per `8-vCPU / 16 GB` Envoy/NGINX VM (`12.5 Gbps` NIC) | `ceil(40,000 / 18,000) = 3` active needed → deploy **`6` proxy VMs (`2 per AZ`)** so losing 1 AZ leaves `4 VMs = 72,000 RPS` headroom! |

### L4 vs L7 Load Balancing & Algorithm Selection Guide

Understanding exactly which OSI layer makes the routing decision—and which state it inspects—prevents subtle production mismatches:

| Routing Need | Layer & Algorithm | What the Load Balancer Inspects | Why Other Choices Fail Here |
|---|---|---|---|
| **Edge DDoS absorption & multi-proxy VIP distribution** | **L4 BGP ECMP + Maglev Consistent 5-Tuple Hash** | Raw IP + TCP/UDP `(src_ip, src_port, dst_ip, dst_port, proto)` packet headers | Terminating TLS at one single host bottlenecks at ~50–100k connections/s; Maglev hashes packets across `N` L7 proxies statelessly at line rate (`10–100 Gbps`) while preserving TCP flows during L7 node additions. |
| **General stateless HTTP/1.1 & REST JSON APIs** | **L7 `LEAST_REQUEST` (`P2C`, `choice_count = 2`)** | Active uncompleted HTTP request count on 2 randomly sampled healthy pods | Round-Robin ignores slow queries, GC pauses, and bimodal payload sizes, letting fast requests stack up behind slow ones. |
| **Internal gRPC & HTTP/2 microservice calls** | **L7 Envoy / Linkerd Proxy (`LEAST_REQUEST`) or gRPC Client-Side Subchannels** | Individual HTTP/2 `HEADERS` / `DATA` stream frames inside multiplexed TCP pipes | L4 `kube-proxy` / AWS NLB pins **all** multiplexed HTTP/2 streams onto the initial TCP connection pods, leaving newly autoscaled pods at `0%` traffic! |
| **LLM Inference KV-Cache Prefix Affinity / Sharded L1 Caches** | **L7 Bounded-Load Consistent Hash (`MAGLEV` / `RING_HASH`, `balance_factor = 125`)** | Hashed `X-Tenant-Id`, `conversation_id`, or system-prompt prefix key | Random/P2C routing scatters the same conversation across 16 GPU nodes, destroying prefix KV-cache hit rates (`0%` → recomputing prefill tokens every turn); unbounded hashing melts 1 node on hot keys. |

### Exact Zero-Downtime Pod Drain Sequence (`SIGTERM` Choreography)

To guarantee **zero `502 Bad Gateway` errors** across 50 daily deployments under `40,000 RPS`, trace the exact millisecond timeline between Kubernetes, Envoy/NGINX, and your application server:

1. **`t = 0.0s` (Pod Marked `Terminating`)**: Kubernetes API removes the pod from `Service` EndpointSlices *and simultaneously* triggers container `preStop` (or sends `SIGTERM` if no `preStop` exists).
2. **`t = 0.0s – 5.0s` (Propagation Window)**: Endpoint removal propagates asynchronously across `etcd` → Envoy `EDS` control plane / AWS ALB target deregistration / `kube-proxy` IPVS rules (`typically 1–4 seconds`). During these 5 seconds, your app **must keep its listening port open and continue serving arriving HTTP requests normally** while returning `503` on `/readyz`!
3. **`t = 5.0s` (Graceful Drain Start)**: Now that zero load balancers have the pod in their active upstream pools, the application stops accepting *new* TCP connections, sends HTTP/2 `GOAWAY` frames (or `Connection: close` headers on HTTP/1.1 keepalive responses) telling Envoy/NGINX to close pooled idle sockets cleanly after their current request completes, and waits up to `25 seconds` for in-flight requests to finish.
4. **`t = 6.2s` (Clean Exit `0`)**: In-flight count reaches `0`; database and Redis pools close cleanly (`terminationGracePeriodSeconds: 45` provides ample safety margin before any hard `SIGKILL`).

## Failure Modes: What Happens When You Skip This

1. **Non-Idempotent `POST` Proxy Retry Causes Double Credit-Card Charges**
   - **Trigger**: NGINX or Envoy is configured with automatic upstream retry on timeout (`proxy_read_timeout 3s; proxy_next_upstream error timeout;`) across all routes. A shopper clicks "Pay $240" (`POST /api/checkout`). Backend Pod 1 finishes charging Stripe and committing PostgreSQL at `t = 3.08s`—`80 ms` after NGINX timed out at `3.00s`!
   - **Exact Cascade**: Seeing a read timeout on Pod 1, NGINX automatically replays the raw `POST /api/checkout` body to Backend Pod 2! If the route lacks a mandatory `Idempotency-Key`, Pod 2 charges the customer's card a **second time ($480 billed for one click)**.
   - **Architectural Fix**: Restrict L7 proxy auto-retries strictly to **idempotent HTTP methods (`GET`, `HEAD`, `OPTIONS`)** or pre-write TCP `connect-failure` events (before 1 byte of the request left the proxy), and require end-to-end client [Idempotency and retries](/architecture/39-idempotency-and-retries) keys on all state mutations.

2. **Deep Health-Check Cascade Blackout ("The All-Ejected Death Spiral")**
   - **Trigger**: Engineers code the load balancer's `/healthz` endpoint to ping Redis and a third-party tax API on every probe (`interval = 2s, unhealthy_threshold = 2`). Redis blips for `4.5 seconds` during a primary failover.
   - **Exact Cascade**: Every single app pod fails `/healthz` twice within 4 seconds! Without a panic threshold, the load balancer marks **0 of 20 backends healthy** and returns `503` for the entire site—even routes that never touch Redis! Worse, as pods pass `/healthz` again one by one, **the very first pod to turn green receives 100% of the entire `40,000 RPS` cluster traffic alone**, instantly crashing before pod #2 turns green, repeating in a domino crash loop!
   - **Architectural Fix**: Never put non-fatal or shared external dependencies inside liveness checks ([Failover and health checks](/architecture/42-failover-and-health-checks)); configure **fail-open panic thresholds** (`healthy_panic_threshold = 50%`, routing to all hosts if `>50%` fail probes simultaneously); and enable **`slow_start` (`30s` ramp)** so newly healthy hosts ramp load smoothly from `5%` to `100%`.

3. **Keepalive Close Race Causes Sporadic `502 Bad Gateway` Under Normal Load**
   - **Trigger**: Your AWS ALB or NGINX proxy sets upstream idle `keepalive_timeout = 60s`, while your Node.js (`server.keepAliveTimeout = 5000ms` default!) or Gunicorn/Go backend closes idle sockets after `5s` or `60s`.
   - **Exact Cascade**: At `t = 5.000s`, the Node.js backend initiates a TCP `FIN` to close an idle pooled socket at the **exact same millisecond** NGINX writes a brand-new customer `POST` request into that socket! The backend kernel replies with `TCP RST`, and NGINX returns sporadic, maddeningly hard-to-reproduce **`502 Bad Gateway`** errors on 0.3% of production traffic!
   - **Architectural Fix**: Always set backend application `keepAliveTimeout` **strictly longer** (`e.g., 65–75 seconds`) than the upstream load balancer's idle keepalive timeout (`60 seconds`) so the proxy—never the backend—initiates idle socket teardown.

4. **Rolling Deployment `SIGTERM` Race Drops Live Traffic Every Release**
   - **Trigger**: During a Kubernetes deploy, `kubelet` sends `SIGTERM` to your app container **in parallel** with updating EndpointSlices for Envoy / ALB / `kube-proxy` (which takes `1.5–4 seconds` to propagate across control planes).
   - **Exact Cascade**: Your app catches `SIGTERM` and closes its listening socket in `20 ms`. For the next `3 seconds`, load balancers keep routing hundreds of live customer requests to the dead pod IP (`Connection refused` / `502`) on every deploy!
   - **Architectural Fix**: Upon `SIGTERM` (or via a `preStop: sleep 5` hook), immediately flip `/readyz` to `503` while **continuing to accept and serve normal requests on the main port for `8–10 seconds`** until load balancers finish draining the endpoint, then gracefully close idle and completing sockets.

5. **The "Fast-Failing Blackhole" Host Eats 90% of `least_conn` Traffic**
   - **Trigger**: Disk fills or a local TLS credential expires on App Pod 4, causing Pod 4 to fail every incoming request with an immediate **`0.2 ms` HTTP `500`** while healthy Pods 1, 2, and 3 take a normal **`25 ms`** to query PostgreSQL and return `200 OK`. Active `/readyz` only checks `200 OK` on an in-memory ping, and passive outlier detection is disabled.
   - **Exact Cascade**: Because Pod 4 finishes ("fails") requests **`125×` faster** than healthy pods, Pod 4 almost *always* has `0` active in-flight connections! A `least_conn` / `LEAST_REQUEST` load balancer sees `0` connections on Pod 4 and funnels **up to 85–95% of your entire company's traffic straight into the broken blackhole pod**!
   - **Architectural Fix**: Never deploy `least_conn` or `LEAST_REQUEST` without **in-band passive outlier ejection** (`consecutive_5xx: 5` in Envoy / `max_fails=3 fail_timeout=15s` in NGINX) so fast-failing `5xx` hosts are quarantined within milliseconds!

### Multi-Region Global Load Balancing (GSLB) vs Regional L7

When expanding beyond a single cloud region ([Active-passive vs active-active regions](/architecture/43-active-passive-vs-active-active-regions)), traffic traverses an outer global routing tier before hitting regional L7 proxies:

- **Geo-Proximity / Latency-Based DNS (Route 53 / NS1)**: Resolves `api.example.com` to the nearest healthy regional VIP (`us-east-1` vs `eu-central-1`) with a `30–60s` DNS TTL. Cheap and zero added hop latency, but failover takes `60–180 seconds` due to recursive resolver and client DNS caching.
- **Global Anycast Edge Proxy (Cloudflare / AWS Global Accelerator / GCP Global Load Balancer)**: Announces the **exact same static IPv4/IPv6 address globally from 300+ PoPs via BGP Anycast**. User TCP/TLS terminates `5 ms` from their ISP and rides private fiber backbones to your nearest healthy region—failing over regional outages in **`<2 seconds` with zero DNS TTL cache delay**!

## 💡 Tips & Tricks

- **Latency**: Prefer **Power of Two Random Choices (`P2C Least-Request`)** over global exact `least_conn` across multi-proxy fleets. When 8 independent load-balancer nodes all inspect global exact connection counts simultaneously, all 8 spot a newly idle backend at the exact same instant and **herd-stampede** that single backend together; picking the lighter of 2 random backends per request completely eliminates herd synchronization!
- **Cost**: Turn on **Topology / Zone-Aware Routing** in Envoy and Kubernetes (`service.kubernetes.io/topology-mode: Auto`) so L7 proxies in `us-east-1a` route to healthy app pods in `us-east-1a` first—shaving `0.8–1.5 ms` cross-AZ network RTT and eliminating thousands of dollars per month in `$0.01–$0.02/GB` AWS cross-AZ data transfer charges!
- **Performance**: Use **ECDSA P-256** TLS certificates + TLS 1.3 session resumption at your L7 proxy tier instead of legacy RSA-4096 certificates; ECDSA handshake signing uses **6–10× less proxy CPU**, preventing TLS handshake floods after brief network reconnects.
- **Operations**: Emit upstream timing breakdowns separately in Envoy/NGINX access logs (`request_time` total vs `upstream_connect_time` vs `upstream_header_time`) so on-call engineers immediately see in 10 seconds whether latency came from slow client mobile uploads, TCP pool exhaustion, or slow backend SQL queries.
- **Sizing**: Enable HTTP/3 (QUIC over UDP) + Brotli/Zstd compression at the outermost edge proxy while speaking uncompressed (or fast LZ4) persistent HTTP/2 or HTTP/1.1 keepalive inside your private high-bandwidth VPC—saving backend app CPUs from burning 20% of their cycles on gzip compression!
- **Safety**: Configure `X-Forwarded-For` trust depth (`xff_num_trusted_hops` in Envoy / `real_ip_header` + `set_real_ip_from` in NGINX) strictly to your known edge CDN/L4 CIDR ranges so external attackers cannot forge `X-Forwarded-For: 127.0.0.1` to bypass IP rate limits or internal admin checks.

### Active Health Checks vs Passive Outlier Detection: Why You Need Both

Relying on only one health-detection mechanism leaves blind spots during partial hardware or software faults:

| Failure Scenario | Active `/readyz` Probe (`every 3s`) | Passive Outlier Ejection (`5 consecutive 5xx`) | Combined Result |
|---|---|---|---|
| **Pod crashes hard (`SIGKILL` / kernel panic)** | Takes `3–6 seconds` (`2` missed intervals) to notice | Instant ejection after `5` failed requests (`<20 ms` at `500 RPS`!) | **Sub-25ms ejection** + clean recovery check via active probe! |
| **Pod enters gray failure (returns instant `500` due to broken local config/disk full while `/readyz` returns `200`)** | **Completely blind!** Keeps routing traffic forever (`blackhole` host returns faster than healthy hosts, attracting *more* `least_conn` traffic!) | Spots `5` consecutive `500`s in milliseconds and ejects the poison pod for `30s` (`base_ejection_time × streak`) | Neutralizes **"fast-failing blackhole"** hosts that eat `least_conn` pools! |
| **Ejected host finishes recovering after 30s** | Verifies `/readyz == 200` cleanly before re-admitting | Monitors first live requests under `slow_start` ramp | Safe, zero-guesswork re-entry into rotation. |

## ⚠️ Edge Cases & Gotchas

- **Corporate NAT & Mobile Carrier CGNAT Break `ip_hash`**: Never use client-IP sticky balancing (`ip_hash`): 5,000 hospital employees behind one corporate firewall NAT IP—or 40,000 mobile commuters behind one carrier CGNAT gateway—hash to **one single pod**, overloading it while leaving the rest of the cluster empty! Use [Stateless sessions](/architecture/18-stateless-sessions) or bounded-load consistent hashing on authenticated `tenant_id` / `session_id`.
- **Long-Lived WebSocket Imbalance After Scale-Out**: When 50,000 persistent [WebSockets vs server-sent events](/architecture/32-websockets-vs-server-sent-events) clients are connected across 5 pods (`10,000/pod`) and HPA adds Pod 6 and Pod 7, existing TCP sockets do **not** move! Pair `least_conn` (so new sockets favor Pods 6–7) with a jittered server-side maximum connection lifetime (`30–60 minutes` graceful reconnect signal) to rebalance long-lived fleets smoothly.
- **Client-Side Permanent DNS Caching**: Legacy JVM configs and custom Python/Go HTTP transports without connection max-age sometimes cache a resolved load-balancer `A` record IP forever, continuing to hammer a decommissioned cloud load balancer IP hours after DNS rotated. Enforce `networkaddress.cache.ttl=30` on JVMs and static Anycast VIPs at the public edge.
- **Direct Server Return (DSR) & Path MTU Traps**: Advanced L4 DSR setups (where L4 rewrites MAC addresses and backends reply directly to clients bypassing the load balancer on high-bandwidth video egress) break instantly if firewall security groups drop ICMP `Packet Too Big` Path-MTU discovery packets over GRE/Geneve encapsulation—causing small `64-byte` health checks to pass `100%` while `16 KB` payloads silently hang!
- **TLS 1.3 `0-RTT` Early-Data Replay Hazard**: Enabling TLS 1.3 `0-RTT` (`ssl_early_data on` in NGINX) shaves 1 network RTT off mobile reconnects, but an attacker sniffing encrypted packets on public Wi-Fi can **replay the encrypted `0-RTT` packet verbatim** to another load-balancer node! Reject `0-RTT` early data (`425 Too Early`) on any non-idempotent route or state mutation.
- **Weighted Routing Blindness Across Heterogeneous Instance Types**: Mixing `4-vCPU` (`c7g.xlarge`) and `16-vCPU` (`c7g.4xlarge`) instances in the same unweighted `round_robin` pool starves the `16-vCPU` machines at `18%` CPU while crushing the `4-vCPU` machines at `100%`! Either keep instance SKUs homogeneous within an upstream pool or pair explicit static capacity weights with `LEAST_REQUEST`.

### Quick Troubleshooting Matrix: Diagnosing Proxy HTTP `502 / 503 / 504`

| Status Code | Exact Wire Meaning at Envoy / NGINX | Top Production Root Cause to Check First |
|---|---|---|
| **`502 Bad Gateway`** | Proxy connected (or reused keepalive), sent bytes, got `TCP RST` or malformed response | Backend `keepAliveTimeout` (`5s`) shorter than proxy idle timeout (`60s`), container `OOMKilled` mid-request, or ephemeral `TIME_WAIT` port exhaustion (`errno 99`). |
| **`503 Service Unavailable`** | Zero healthy upstreams available, or circuit breaker `max_pending_requests` tripped | All pods failed `/readyz` without `healthy_panic_threshold`, pod `SIGTERM` closed socket before endpoint removal propagated, or overload admission shedding fired. |
| **`504 Gateway Timeout`** | Upstream accepted the request but failed to send response headers within `proxy_read_timeout` | Downstream DB lock wait, unindexed query, or deadlock exceeding `proxy_read_timeout`—check `upstream_header_time`! |

## 🧠 Spot the Architecture Flaw

A high-frequency checkout API runs behind **2 NGINX reverse proxies** (`r6i.xlarge`, stock Linux sysctls) forwarding requests to **4 Go backend servers** (`1,500 RPS` capacity per Go host = **`6,000 RPS` cluster capacity**):

- NGINX `upstream` uses `least_conn;` and `proxy_read_timeout 2s;`, **with no `keepalive` directive configured in the `upstream` block**.
- During a `2,400 RPS` load test, Go responses average `4 ms`, NGINX CPU is `14%`, and Go backend CPU is `22%`.
- On Black Friday morning, traffic climbs smoothly past `3,770 RPS`—and abruptly **both NGINX servers flood logs with `connect() failed (99: Cannot assign requested address) while connecting to upstream`**, failing **35% of customer checkouts with HTTP `502`** even though all 4 Go servers sit below **`35%` CPU**!

Prove mathematically why failures began at **`~3,764 RPS`** across this `2 NGINX × 4 Backend` topology, and specify the exact three NGINX configuration directives that raise the ceiling past `100,000+ RPS`.

<details>
<summary>Check your reasoning</summary>

**The Flaw: Ephemeral TCP Source-Port (`TIME_WAIT`) Exhaustion from Missing Upstream Keepalive Pooling**.

1. **The Exact Port Math**:
   - Without `keepalive` in NGINX's `upstream` block, NGINX defaults to `HTTP/1.0` with `Connection: close` on every backend call—allocating a **brand-new ephemeral source port** on every single request and placing it into `TIME_WAIT` for **`60 seconds`** on close.
   - Default Linux `net.ipv4.ip_local_port_range` (`32768` to `60999`) gives **`28,232` ephemeral ports** per unique `(NGINX_IP, Go_Backend_IP, Go_Port)` 4-tuple.
   - Maximum sustainable request rate per `(1 NGINX → 1 Backend)` pair = `28,232 ports / 60 seconds = 470.5 RPS`.
   - Across **`2 NGINX proxies × 4 Go backends = 8 unique 4-tuples`**, the hard kernel port ceiling of the entire cluster is `8 × 470.5 RPS =` **`3,764 RPS`**! The exact second traffic crossed `3,764 RPS`, `connect()` ran out of free local ports (`EADDRNOTAVAIL / errno 99`) despite `65%+` idle CPU!
2. **The Three Required NGINX Directives**:
   - **`keepalive 256;`** inside the `upstream` block (maintains a warm pool of 256 reusable backend sockets per NGINX worker).
   - **`proxy_http_version 1.1;`** inside the `location` block (enables HTTP/1.1 persistent connections).
   - **`proxy_set_header Connection "";`** inside the `location` block (clears NGINX's default `"close"` header so sockets reuse across `10,000+` requests each).

</details>
