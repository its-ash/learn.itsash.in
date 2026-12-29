---
title: "Failover and health checks"
description: "Remove failed instances without triggering a cascade."
section: "High availability"
tags: ["high availability", "probe", "routing pool", "ready host", "dependency"]
---

# Failover and health checks

💡 **In plain English**: Two health checks live in every production system: a *liveness probe* (would killing this container fix its current state?) and a *readiness probe* (can this pod actually serve its next request?). Mix them up and Kubernetes kills perfectly healthy pods during a downstream slowdown, cascading until nothing survives. Failover needs consensus fencing, not just a monitoring script and a promotion command.

At 2:14 PM on a Tuesday, a primary PostgreSQL database pauses for 4 seconds during an aggressive checkpoint write. Nobody touched application code, and every stateless API pod has 70% free CPU and plenty of memory. Yet within 15 seconds, the entire Kubernetes cluster enters a rolling crash loop, returning 502 and 503 errors to 100% of users for the next 18 minutes—long after the database checkpoint finished.

Why did a 4-second database stall kill the stateless tier? Because a well-meaning engineer wired the container **liveness probe** to execute a simple database ping query. When PostgreSQL stalled, every API pod missed two consecutive probes. Kubernetes dutifully killed and restarted all 40 pods at once. When those 40 cold pods booted simultaneously, they hammered PostgreSQL with TLS handshakes, authentication checks, connection pool warmups, and cold-cache queries—knocking the recovering database right back down.

A Principal Architect treats health checks as **actuators with blast radius**, not passive status lights. Every probe answers one specific control-plane question—*"Should I kill this process?"* versus *"Should I send the next request here?"*—and getting those two questions tangled turns minor blips into total fleet blackouts.

::request-flow{notes="Test whether a process can serve traffic.|Remove unready hosts without restarting healthy processes.|Drain existing requests before replacement.|Protect a failing shared service from additional connection churn." actions="Check,Select,Call,Exclude" fork="2" branch="Draining host" reason="Stop new assignments" steps="Probe/Routing pool/Ready host/Dependency"}
::

::scale-bars{title="Staged failover RTO budget utilization (RTO budget 30 minutes)" bars="Edge DNS Anycast region shift uses RTO budget 50s vs 30m,3,T + 50s on the staged timeline|Load balancer pool exclusion uses RTO budget 15s vs 30m,1,Crash loop contained after 15s of 502 and 503|Warm standby database promotion uses RTO budget 8m vs 30m,27,RTO 1 to 8 min in the strategy table|Full region loss recovery via cold PITR uses RTO budget 8m vs 30m,27,RTO 2 to 8m on 3.2 TB restore stopwatch"}
::

**Quick thought experiment** · Suppose an Envoy load balancer marks any backend host unhealthy if its health endpoint takes longer than 500 ms, and 9 out of 10 API hosts temporarily cross 600 ms because of a noisy garbage collection wave. Should Envoy eject all 9 slow hosts and route 100% of cluster traffic to the single remaining healthy host?

<details>
<summary>Check your reasoning</summary>

No—ejecting 90% of the fleet guarantees instant collapse of the lone survivor, which will immediately fail its next probe and leave zero hosts in the pool. Production load balancers configure a **panic threshold** (such as Envoy `healthy_panic_threshold` at 50%): once more than half of the upstream hosts fail health checks, the proxy stops trusting health status and spreads traffic across all registered hosts so the fleet degrades gracefully instead of concentrating fatal load on a handful of survivors.

</details>

## Production Topology & Component Wiring

In a resilient production architecture, health checking and failover operate across four independent control loops, each managing different state and taking different corrective actions at distinct timescales:

### 1. Edge DNS & Anycast Traffic Director (Cloudflare / AWS Route 53)
Probes regional ingress VIPs every 10–30 seconds from at least 3 geographic vantage points (requiring quorum agreement, e.g., 2 of 3 regions reporting failure before declaring an endpoint down).
- **State held**: Regional routing weights and DNS/Anycast announcements.
- **Guarantee**: Shifts traffic away only when an entire Availability Zone or region loses ingress capacity, never for single-host hiccups.

### 2. L7 Reverse Proxy & Service Mesh Ingress (Envoy / HAProxy / NGINX)
Maintains persistent HTTP/2 multiplexed streams or warm keepalive TCP pools to every stateless application instance.
- **Active health checking**: Periodic synthetic HTTP GET calls to `/health/ready` on each upstream IP to verify reachability even during idle traffic windows.
- **Passive outlier detection**: Real-time inspection of live user responses watching for consecutive `502`/`503`/timeout errors or statistical success-rate anomalies (e.g., one host succeeding on 82% of calls while peers succeed on 99.9%).
- **State held**: In-memory active upstream endpoint ring and slow-start traffic ramp weights.

### 3. Container Orchestrator Supervisor (Kubernetes Kubelet / systemd)
Executes local loopback checks on each host, split strictly into three endpoints with non-overlapping responsibilities:
- **Startup probe (`/health/startup`)**: Gates all other checks while a slow runtime (JVM JIT warmup, local ML model weight loading, schema metadata hydration) initializes. Prevents slow-booting containers from getting killed before serving their first request.
- **Liveness probe (`/health/live`)**: Verifies **only internal process viability**—event loop responsiveness, local worker-thread deadlock freedom, and local filesystem/memory sanity. It **never** calls PostgreSQL, Redis, Kafka, or third-party APIs. Failure triggers `SIGTERM` followed by process restart.
- **Readiness probe (`/health/ready`)**: Verifies whether this specific instance can accept new requests right now—checking whether local worker queues have spare capacity, required warm caches are hydrated, and graceful shutdown draining has not started. Failure removes the pod IP from the [load balancer](/architecture/17-load-balancing) endpoint slice while keeping the process alive to finish in-flight work.

### 4. Shared Stateful Dependencies (PgBouncer → PostgreSQL / Redis Cluster / Kafka)
Protected from probe amplification by dedicated local [connection pools](/architecture/47-connection-pools) and [circuit breakers](/architecture/45-circuit-breakers-and-graceful-degradation).
- If an application needs awareness of downstream database availability, a **single background heartbeat coroutine per pod** checks once every 5 seconds and caches the boolean in atomic memory—never executing a fresh network query per incoming health probe.
- Database primary failover itself runs on a completely separate consensus lease loop (Patroni + 3-node `etcd` or Raft quorum) with storage-level write fencing so two database primaries never accept writes concurrently.

### Probe Classification Matrix (Startup vs Liveness vs Readiness)

Confusing probe semantics is the #1 root cause of self-inflicted fleet blackouts. Use this strict boundary matrix when designing health endpoints across every service in your cluster:

| Probe Type | Exact Question Answered | Allowed Dependencies Inside Handler | Action Taken on Failure | Typical Cadence & Threshold |
|---|---|---|---|---|
| **Startup (`/health/startup`)** | *"Has cold initialization finished once?"* | Local schema cache load, JIT warmup, ML weight mmap | Kill & restart container if boot exceeds max budget | `period: 2s`, `failures: 30` (`60s` max boot) |
| **Liveness (`/health/live`)** | *"Is this OS process hopelessly wedged?"* | **Zero external hops!** Event loop tick & internal watchdog only | `SIGTERM` → `SIGKILL` & container restart | `period: 10s`, `timeout: 2s`, `failures: 3` |
| **Readiness (`/health/ready`)** | *"Should proxies send new user requests here right now?"* | Local worker queue headroom, warm cache flag, non-draining state | Remove pod IP from LB `EndpointSlice` (process stays alive!) | `period: 3s`, `timeout: 1s`, `failures: 2` |
| **Synthetic Canary (`/health/deep`)** | *"Can a real user transaction succeed end-to-end?"* | Full path: Ingress → App → PgBouncer → DB + Redis | Page on-call SRE / trigger regional traffic shift (never kills pods!) | External canary every `15–30s` |

### Connection Draining Choreography During Removal

When a pod receives a deployment termination signal or loses readiness, clean removal requires an ordered handshake across asynchronous control planes:
1. Orchestrator begins pod termination and updates `EndpointSlices` asynchronously (propagation to every Envoy proxy and `kube-proxy` node takes **1.5 to 5 seconds** across large clusters).
2. Pod immediately flips `/health/ready` to `503 Service Unavailable` while keeping its HTTP listener socket **open** inside a `preStop` sleep window (`5–10 seconds`), cleanly serving straggler requests routed by proxies whose routing tables have not yet converged.
3. After the propagation window elapses, the server stops accepting new TCP connections, sends HTTP/2 `GOAWAY` frames on persistent multiplexed streams, and waits up to `terminationGracePeriodSeconds` (`30–60 seconds`) for active transactions to commit before exiting.

## Technology Choices & Critical Parameters

Different layers detect different failure modes at vastly different speeds. Active polling catches dead silent hosts before users hit them; passive outlier ejection catches grey failures within milliseconds.

| Layer & Tool | Critical Parameter | Recommended Production Setting | What Happens at the Limit / Misconfiguration |
|---|---|---|---|
| **Kubernetes Kubelet** | `startupProbe` (`periodSeconds` × `failureThreshold`) | `periodSeconds: 2`, `failureThreshold: 30` (60s boot budget) | Omitting `startupProbe` forces engineers to weaken `livenessProbe` delays to 60s+, blinding crash detection during normal operation. |
| **Kubernetes Kubelet** | `livenessProbe` (`timeoutSeconds` / `failureThreshold`) | `periodSeconds: 10`, `timeoutSeconds: 2`, `failureThreshold: 3` (local loop check only) | Setting `timeoutSeconds: 1` or calling external DBs causes mass pod restarts during GC pauses or brief downstream jitter. |
| **Kubernetes Kubelet** | `readinessProbe` + `preStop` hook | `periodSeconds: 3`, `failureThreshold: 2`, `preStop` sleep `5s–10s`, `terminationGracePeriodSeconds: 30` | Without `preStop` delay, the app closes its listening socket before kube-proxy/Envoy removes the pod IP, causing `Connection reset by peer` 502s on every deploy. |
| **Envoy Proxy** | `healthy_panic_threshold` | `50%` of upstream cluster hosts | At `0%` (disabled), if 80% of hosts fail readiness during a brownout, Envoy sends 5× normal load to the remaining 20%, crushing them immediately. |
| **Envoy Proxy** | Outlier detection (`consecutive_5xx`, `max_ejection_percent`) | `consecutive_5xx: 5`, `base_ejection_time: 30s`, `max_ejection_percent: 30%` | Without `max_ejection_percent`, a shared downstream database error causes Envoy to eject 100% of app pods because all of them return 500s. |
| **Envoy / HAProxy** | `slow_start` window | `30s–60s` linear traffic ramp on newly healthy hosts | Newly booted or un-ejected hosts with cold JIT compilers and empty local L1 caches get slammed with full equal-share RPS instantly and time out again. |
| **NGINX Upstream** | `max_fails` & `fail_timeout` | `max_fails=3 fail_timeout=10s` + `proxy_next_upstream error timeout` (idempotent verbs only) | Retrying non-idempotent `POST` requests across another upstream after a read timeout risks duplicate writes unless protected by [idempotency keys](/architecture/39-idempotency-and-retries). |
| **Patroni / etcd (DB HA)** | `ttl`, `loop_wait`, `retry_timeout` | `ttl: 30s`, `loop_wait: 10s`, `retry_timeout: 10s` | Setting `ttl` below `10s` triggers false PostgreSQL primary failovers during Linux kernel I/O stalls or cloud hypervisor live migrations. |

## Capacity & Sizing Math

Failover only works if surviving hosts have enough headroom to absorb the dead zone's traffic *plus* the overhead of rolling deployments, *without* probe traffic itself overwhelming your fleet. Let us size an API cluster spanning **3 Availability Zones (AZs)** serving **18,000 peak RPS**.

### 1. Per-Host Safe Operating Ceiling
Load testing ([profiling and load testing](/architecture/46-profiling-and-load-testing)) demonstrates that each 4-vCPU API pod maintains p99 latency under 45 ms up to **750 RPS**, and hits nonlinear queueing collapse above **950 RPS**. We set our post-failover steady-state ceiling at **750 RPS per pod** (~79% of hard saturation).

### 2. Surviving Full AZ Loss + Concurrent Rolling Deploy ($N - Z - D$ Sizing)
- Minimum pods required to serve 18,000 RPS after losing 1 entire AZ:
  $$\frac{18,000\text{ RPS}}{750\text{ RPS/pod}} = 24\text{ surviving pods}$$
- Because 24 pods represent the **2 surviving AZs** (two-thirds of a 3-AZ fleet), each AZ must run $24 / 2 = \mathbf{12\text{ pods}}$, giving a **36-pod baseline fleet across 3 AZs**.
- During normal 3-AZ peak operation, each pod serves $18,000 / 36 = \mathbf{500\text{ RPS}}$ (**52.6% of hard saturation**).
- If an AZ fails in the middle of a rolling deployment taking `maxUnavailable: 10%` (~3 pods in the surviving zones) offline, active pods briefly dip to $24 - 3 = 21\text{ pods}$, pushing load to $18,000 / 21 = \mathbf{857\text{ RPS/pod}}$—elevated p99, yet safely below the 950 RPS collapse cliff while replacement pods finish draining/booting.

| Operating Scenario | Active Pods | RPS per Pod | Utilization vs 950 RPS Cliff | Expected p99 Behavior |
|---|---|---|---|---|
| **Normal 3-AZ Peak** | `36` (12 per AZ) | `500 RPS` | `52.6%` | Crisp `< 25 ms` |
| **1 Full AZ Outage** | `24` (12 × 2 AZs) | `750 RPS` | `78.9%` | Within SLA (`< 45 ms`) |
| **1 AZ Outage + Rolling Deploy (`-3`)** | `21` | `857 RPS` | `90.2%` | Degraded (`~85 ms`), zero crash cascade |
| **Under-sized 2-AZ Fleet (`24` total, 1 AZ lost)** | `12` | `1,500 RPS` | `157.9%` | **Immediate total queueing collapse** |

### 3. Health Check Amplification Math (The Hidden $M \times N$ Tax)
- Suppose **12 Envoy ingress proxies** each run active HTTP health checks every **2 seconds** against all **36 API pods**: $12 \times 36 / 2\text{ s} = \mathbf{216\text{ probe RPS}}$ across the API tier (a harmless 6 RPS per pod).
- **Now watch what breaks when `/health/ready` runs `SELECT 1` on PostgreSQL**: scale the microservices mesh to **60 Envoy proxies** and **250 backend pods**, and active mesh probes generate:
  $$\frac{60\text{ proxies} \times 250\text{ pods}}{2\text{ seconds}} = \mathbf{7,500\text{ database queries per second}}$$
- Those 7,500 QPS perform zero business work while burning **35%+ of PgBouncer capacity** just asking *"are you alive?"* Keeping ingress probes strictly in-memory on the pod—backed at most by 1 local background check per pod every 5 seconds ($250 / 5 = \mathbf{50\text{ QPS}}$)—delivers a **150× reduction** in dependency noise.

## Failure Modes: What Happens When You Skip This

### 1. Deep Dependency Health Checks Triggering Synchronization Collapse
- **Trigger**: Every microservice `/health/live` or `/health/ready` synchronously pings Redis and PostgreSQL. Redis experiences a 1.5-second latency pause during a BGSAVE memory fork.
- **Exact Cascade**: All 36 API pods fail probes simultaneously. If wired to liveness, all 36 restart at once and DDoS PostgreSQL on boot. Even if wired only to readiness without a panic threshold, the load balancer marks `0 of 36` pods healthy and serves instant `503 No Healthy Upstream` across the entire company for 10–15 seconds until consecutive `successThreshold` probes pass.
- **Architectural Fix**: Strip all external dependencies out of liveness probes. Keep readiness probes local to process startup, local queue saturation, and shutdown draining, and enforce a `50%` load-balancer `healthy_panic_threshold`.

### 2. Grey Failures & Least-Connection Black-Hole Magnets
- **Trigger**: Pod #7 suffers a corrupted local TLS credential cache or broken outbound route to the payment gateway, causing 100% of checkout `POST /orders` requests on Pod #7 to fail in **2 ms** with `500 Internal Server Error`, while `/health/ready` returns `200 OK` in `0.3 ms`.
- **Exact Cascade**: Active probes declare Pod #7 healthy. Worse, because the load balancer uses **Least Connections** (or **Least Latency**) routing, Pod #7 finishes requests in 2 ms (by failing!) compared to 80 ms on healthy pods—turning Pod #7 into a **black-hole magnet** that attracts 40–60% of cluster traffic and fails all of it!
- **Architectural Fix**: Pair active probes with **passive outlier detection** (`consecutive_5xx` and statistical success-rate ejection in Envoy) so any host returning abnormal real-traffic 5xx rates gets quarantined regardless of `/health/ready`.

### 3. Cold-Host Thundering Herd After Recovery
- **Trigger**: An evicted host recovers after 30 seconds and re-enters a load-balanced pool running at 80% utilization under Least-Request routing.
- **Exact Cascade**: Because the newly admitted host currently has `0` active in-flight requests while peers hold `40` each, Least-Request load balancers dump hundreds of concurrent requests onto the cold host within its first 200 milliseconds. Un-warmed JIT code paths and cold thread/connection pools stall immediately, tripping outlier ejection again in an endless **flapping loop**.
- **Architectural Fix**: Enable load-balancer **slow start** (linear weight ramp over 30–60 seconds) and execute synthetic local code-path warmups inside `startupProbe` before returning `200` on `/health/ready`.

### 4. Zero-Downtime Deployments Dropping In-Flight Sockets
- **Trigger**: Kubernetes deletes an old pod during a routine deploy. Kubelet sends `SIGTERM` to the container at the exact same instant it tells the API server to update `EndpointSlices`.
- **Exact Cascade**: Endpoint removal propagation through `etcd` → endpoint controller → Envoy xDS / `kube-proxy` iptables takes 1.5 to 4 seconds. Because the application calls `server.close()` immediately on `SIGTERM`, every live user request routed during that 4-second propagation window hits a closed socket (`502 Bad Gateway`).
- **Architectural Fix**: Upon `SIGTERM` (or inside `preStop`), flip `/health/ready` to `503` immediately, keep accepting and serving HTTP requests for 5–10 seconds while load balancers drain the IP, then stop listening and flush open transactions.

## 💡 Tips & Tricks

- **Operations**: Add **±20% random probe jitter** across proxies (`interval_jitter` in Envoy) so dozens of load balancers do not fire health checks on synchronized wall-clock second boundaries.
- **Latency**: Serve `/health/live` and `/health/ready` from a lightweight dedicated handler or admin port that bypasses authentication middleware, verbose access logs, and distributed trace sampling—otherwise synthetic probes skew p50 latency histograms downward and inflate observability bills.
- **Sizing**: Always calculate capacity for **AZ loss during a rolling deploy**, never fair-weather peak. In a 2-AZ setup (instead of 3-AZ), normal peak utilization must stay below **40–45%** because losing 1 AZ instantly doubles load on the lone survivor.
- **Resilience**: Enable **HTTP/2 `PING` / gRPC keepalive frames** on long-lived internal connections; cloud NAT gateways and stateful firewalls silently drop idle TCP flows after 300–350 seconds without sending `RST` packets, leaving pools full of dead zombie sockets.
- **Safety**: Cap maximum simultaneous outlier ejections (`max_ejection_percent: 30%`) so correlated application bugs (such as one malformed user payload crashing any host that parses it) cannot trick the load balancer into ejecting the entire fleet.
- **Observability**: Track **Pod Restart Count alongside Downstream Latency** on the same incident dashboard—any time stateless restarts spike simultaneously with database latency, you have an illegal external dependency hidden inside a liveness probe.

## ⚠️ Edge Cases & Gotchas

- **Single-Thread Event Loop Starvation**: In Node.js, Python `asyncio`, or single-threaded event loops, a 3-second CPU-bound JSON parse or regex blocks `/health/live` on the exact same thread. With `timeoutSeconds: 1` and `failureThreshold: 2`, heavy legitimate traffic causes kubelet to kill healthy pods mid-response, dropping dozens of concurrent requests per pod.
- **DNS TTL Caching Ignoring Failover**: Switching DNS health checks (Route 53 failover records with `60s` TTL) never moves stuck clients instantly—corporate resolvers, legacy JVMs with infinite default DNS caching, and persistent HTTP/2 mobile connections stay pinned to dead IPs unless edge proxies actively close connections (`max_connection_age`) or Anycast BGP shifts packets beneath a static IP.
- **Split-Brain Database Promotion**: If a database HA watcher loses network visibility to the primary for 12 seconds and promotes a standby **without fencing** the old primary (via STONITH, storage lease revocation, or synchronous quorum), two primaries briefly accept writes simultaneously, permanently corrupting transaction histories ([consensus and leader election](/architecture/37-consensus-and-leader-election)).
- **Retry Storms Multiplying Failover Load**: Configuring NGINX/Envoy to retry timeouts across 2 backup hosts (`3` total attempts) right as one AZ dies triples incoming request volume onto surviving AZs at the exact second fleet capacity dropped by 33%. Bound all proxy retries with a strict **retry budget** (e.g., max `10%` of active requests may be retries).
- **Sticky Sessions Defeating Readiness Draining**: Cookie-pinned or WebSocket clients continue hitting a draining pod long after `/health/ready` turns `503` unless the proxy explicitly re-hashes unready sticky targets or the server transmits a clean reconnect signal (`GOAWAY`).
- **PodDisruptionBudget (`PDB`) Deadlocking Emergency Node Drains**: Setting `minAvailable: 100%` (or `maxUnavailable: 0`) on a deployment blocks Kubernetes node upgrades and spot-eviction drains completely, forcing hard VM termination after cloud grace timers expire. Always leave at least `1` pod or `10%` disruption budget alongside multi-replica anti-affinity across AZs.

### Pre-Production Failover Readiness Checklist

Before certifying a service for Tier-0 production traffic, verify every link in the failover chain under live synthetic load:
1. Pause primary PostgreSQL via `SIGSTOP` or Toxiproxy `5s` latency injection and confirm **zero stateless pods restart** (`RESTARTS` counter stays `0`).
2. Trigger a rolling deployment under peak open-loop RPS (`k6`) and confirm **`0` HTTP 502/503 responses** across the entire rollout window.
3. Inject `500 Internal Server Error` on 1 single canary pod while leaving `/health/ready` returning `200 OK`, and confirm Envoy passive outlier detection ejects that pod within **5 seconds**.
4. Blackhole 90% of upstream pods simultaneously and confirm Envoy `healthy_panic_threshold` engages fail-open load distribution rather than routing 10× load to a single survivor.

### Real-World Failover Timing Budget (End-to-End Detection to Recovery)

Understanding how individual probe timers stack up explains why "fast failover" still leaves multi-second error windows unless passive ejection is enabled alongside active checks:

| Failure Scenario | Primary Detector | Detection Delay | Routing Convergence Delay | Total User Exposure Window |
|---|---|---|---|---|
| **Single pod crashes with TCP `RST`** | Envoy Passive Outlier (`consecutive_5xx` / connect fail) | `< 50 ms` (after 3–5 failed tries) | `0 ms` (local to Envoy worker) | **`< 100 ms`** (retries mask completely on GETs) |
| **Single pod deadlocks event loop (no `RST`)** | Kubelet `readinessProbe` (`period: 3s × 2`) | `3.0–6.0 s` | `1.5–4.0 s` (`EndpointSlice` xDS push) | **`4.5–10.0 s`** unless passive timeout ejects first |
| **Clean rolling deploy pod termination** | `preStop` flips `/health/ready` → `503` before `close()` | `0 s` (proactive) | Absorbed inside `8s` `preStop` drain sleep | **`0.0 s` (`0` dropped requests!)** |
| **PostgreSQL Primary hardware VM death** | Patroni + `etcd` lease expiry (`ttl: 30s`) | `20–30 s` | `2–5 s` PgBouncer reconnect + `pg_is_in_recovery` check | **`22–35 s`** write pause (reads continue on replicas) |
| **Full Availability Zone power loss** | Envoy local zone outlier + AWS ALB/NLB zone shift | `5–15 s` (L7 proxy) / `30–60 s` (DNS/NLB) | `1–5 s` | **`6–20 s`** if cross-AZ Envoy mesh; `45s+` if DNS-only |

## 🧠 Spot the Architecture Flaw

A payments team runs **24 stateless checkout pods** split evenly across **2 Availability Zones** (12 pods in `us-east-1a`, 12 pods in `us-east-1b`). Peak traffic is **9,600 RPS**, and load tests prove each pod saturates and drops requests at **550 RPS**. Their Kubernetes manifest defines:
- `livenessProbe`: HTTP GET `/healthz` every `5s`, `timeoutSeconds: 1`, `failureThreshold: 2`
- `/healthz` executes `SELECT 1` against primary PostgreSQL (hosted in `us-east-1a`) and `PING` against Redis.
- Application `SIGTERM` handler immediately calls `server.close()` to stop accepting new connections.

At peak hour, `us-east-1a` suffers a 6-second network brownout between `us-east-1b` and `us-east-1a`, followed 20 minutes later by a complete outage of `us-east-1a`. **Identify the three distinct outages baked into this setup.**

<details>
<summary>Check your reasoning</summary>

1. **The 6-second cross-AZ brownout triggers a full-zone mass suicide**: All 12 pods in `us-east-1b` time out reaching PostgreSQL in `us-east-1a` twice within 10 seconds (`5s × 2`), causing kubelet to kill and restart the entire `us-east-1b` fleet even though those pods were completely healthy and the network blip lasted only 6 seconds.
2. **Under-provisioned 2-AZ failover math collapses `us-east-1b` during the real AZ outage**: Losing `us-east-1a` leaves **12 pods** in `us-east-1b` to absorb **9,600 RPS**—equaling **800 RPS per pod**, far past their **550 RPS saturation cliff**! Surviving a 1-AZ outage at 9,600 RPS requires $\lceil 9,600 / 550 \rceil = \mathbf{18\text{ surviving pods}}$—meaning **36 pods total across 2 AZs** (18 per AZ), or **27 pods across 3 AZs** (9 per AZ, saving 25% compute cost!).
3. **Immediate `server.close()` drops connections on every restart and deploy**: Without failing a separate `/health/ready` probe and waiting 5–10 seconds in a `preStop` drain window before closing the listening socket, Envoy and `kube-proxy` continue routing live checkout requests to terminating pods for several seconds, returning `502 Bad Gateway` to paying buyers.

</details>
