---
title: "Autoscaling and warm capacity"
description: "Scale before slow startup becomes an outage."
section: "Scaling strategies"
tags: ["scaling strategies", "metrics", "controller", "new replicas", "readiness"]
---

# Autoscaling and warm capacity

💡 **In plain English**: Reactive autoscaling is a lagging indicator. By the time your HPA sees a CPU spike and launches new pods, 15–120 seconds have already passed and traffic was already lost. Instead, pair (a) leading signals (RPS per pod, queue lag), (b) warm pool buffers, (c) scheduled floors around known events, and (d) true JIT-warmup readiness gates. Each one shaves 20–60 seconds off your blind spot.

At 10:00:00 AM sharp, marketing sends a push notification to 1.5 million sneaker buyers announcing a limited product drop. Traffic leaps from `800 RPS` to `28,000 RPS` in **nine seconds**.

Your team proudly configured a Kubernetes Horizontal Pod Autoscaler (HPA) targeting `65% CPU` backed by Karpenter / Cluster Autoscaler for cloud VMs. Here is the brutal timeline of what actually unfolds: metrics take `15 seconds` to scrape, HPA evaluates `15 seconds` later (`t = 30s`), cloud VM boot + CNI attach + container image pull takes `75 seconds` (`t = 105s`), and your application—which loads a `1.8 GB` pricing model and warms JVM/V8 JIT caches—needs another `45 seconds` before serving requests at full speed (`t = 150s`).

By the time a single autoscaled pod joins the load balancer **two and a half minutes after 10:00 AM**, your initial 4 pods have already crashed three times over, drop inventory failed amid `503` errors, and social media declared your site dead.

A Principal Architect designs around an unforgiving physical law: **reactive autoscaling cannot catch a traffic spike whose rise time is shorter than your end-to-end VM boot + image pull + application warmup latency**. Autoscaling succeeds in production only when engineered with **warm overprovisioned headroom, scheduled pre-scaling floors for known events, leading demand signals (RPS and queue age instead of lagging CPU), and warmup-verified readiness gates**.

<details>
<summary>Quick thought experiment: Your API pods suddenly drop from 65% CPU down to 12% CPU during peak lunch hour, while p99 latency spikes from 40 ms to 9,000 ms. What does a naive CPU-only autoscaler do right in the middle of this outage?</summary>

**It scales your fleet DOWN during an active incident!** When a downstream dependency (like PostgreSQL lock waits or a stalled payment gateway) slows down, worker threads spend 98% of their wall-clock time *blocked waiting on network sockets* burning **almost zero CPU**. Observing `12% CPU` against a `65% target`, a CPU-only HPA terminates "idle" pods—destroying surviving thread pools, connection pools, and warm L1 caches right while thousands of user requests are backed up! Always pair CPU metrics with **in-flight concurrency, RPS per pod, or queue backlog age**, and inhibit scale-down when latency or error SLOs are burning.

</details>

::request-flow{notes="Measure arrival rate and age of the oldest pending job.|Estimate the backlog that will accumulate during startup.|Load dependencies before counting the new capacity.|Admit traffic only after a real request can succeed." actions="Sample,Scale,Probe,Drain" fork="2" branch="Scale down" reason="Drain excess replicas" steps="Metrics/Controller/New replicas/Readiness"}
::

::mask-matrix{title="Scale-out lag stages: cold reactive vs warm buffered" columns="Cold reactive cluster, Warm buffered cluster" rows="Metric scrape + controller eval,bad;30-45 s,good;10-15 s|Cloud VM provision + kubelet boot,bad;45-75 s,good;0 s on critical path|Container image pull + unpack,bad;20-60 s,good;1-3 s|App boot + pool init + JIT warmup,bad;15-45 s,good;5-15 s|Total T_ready blind spot,bad;110-225 s,good;16-33 s"}
::

## Production Topology & Component Wiring

A production autoscaling architecture coordinates **fast container scheduling over pre-warmed spare nodes** with **asymmetric stabilization and true warmup readiness**:

1. **Leading Telemetry Pipeline (Envoy / SQS / Kafka Metrics) → Autoscaling Controller (HPA + KEDA)**
   - Instead of waiting on 60-second trailing CPU averages, KEDA samples **leading demand indicators** every `5–15 seconds`: L7 incoming RPS per pod (`envoy_http_downstream_rq_total`), active in-flight request concurrency, or **age of the oldest unacknowledged message** (`ApproximateAgeOfOldestMessage`) for async queues.
2. **Pod Scheduler → Warm Overprovisioned Node Buffer (Karpenter + Low-Priority Pause Pods)**
   - Booting a cold cloud VM + pulling a 1 GB container image takes `60–120 seconds`. To bypass cold VM wait on the critical path, the cluster runs **low-priority (`priority: -10`) "balloon / pause pods"** pre-holding `15–20%` spare warm VM capacity with runtime container images pre-cached on disk.
   - The instant HPA requests 12 new API pods, the Kubernetes scheduler **preempts the zero-work pause pods**—starting real API pods on *already-running warm VMs in `<4 seconds`* while Karpenter asynchronously provisions new VMs in the background to replenish the balloon buffer!
3. **Three-Stage Container Lifecycle (`startupProbe` → Synthetic Warmup → `readinessProbe`)**
   - A fresh container does **not** enter the load balancer when its socket binds `:8080`.
   - First, an internal initializer opens warm PgBouncer/Redis sockets, loads reference caches/ML weights, and runs `50–100` loopback synthetic requests to force Tier-2 JIT compilation (JVM C2 / V8) *before* flipping `/readyz` to `200 OK`.
4. **Load-Balancer Slow-Start & Asymmetric Scale-Down Cooldown**
   - Envoy's `slow_start_config` (`30s` linear ramp) eases live production RPS onto the newly ready pod smoothly.
   - Scale-down uses a strict **`300–600 second` stabilization window** (`max 10%` pod removal per minute) so brief 60-second traffic valleys never destroy warm capacity needed two minutes later.

### Decomposing the End-to-End Scale-Out Lag (`T_ready`)

| Scale-Out Stage | Cold Reactive Cluster | Warm-Buffered Cluster (Pro Target) | How You Cut the Delay |
|---|---|---|---|
| **1. Metric Scrape & Controller Eval** | `30–45 seconds` | **`10–15 seconds`** | KEDA `pollingInterval: 5–10s` on live L7 RPS / queue lag instead of 1m CPU windows. |
| **2. Cloud VM Provision & Kubelet Boot** | `45–75 seconds` | **`0 seconds` (on critical path!)** | Preemptible low-priority pause pods or ASG Warm Pools keep warm VMs waiting. |
| **3. Container Image Pull & Unpack** | `20–60 seconds` | **`1–3 seconds`** | Pre-baked AMI base layers, slim `<50 MB` images, or lazy SOCI/eStargz snapshotters. |
| **4. App Boot, Pool Init & JIT Warmup** | `15–45 seconds` (or crashes cold!) | **`5–15 seconds`** | Go/Rust native binaries, JVM SnapStart/CRaC, pre-ready synthetic JIT warmup loop. |
| **Total `T_ready` Blind Spot** | **`110–225 seconds` (2–4 min!)** | **`16–33 seconds`** | **7× smaller backlog debt during unexpected traffic surges!** |

## Technology Choices & Critical Parameters

Choosing the wrong scaling metric, target threshold, or stabilization symmetry causes either startup starvation or violent thrashing:

| Mechanism / Controller | Ideal Signal & Workload | Critical Operational Parameters | Failure Mode at Bad Thresholds |
|---|---|---|---|
| **Synchronous API Autoscaler (HPA + Custom Metrics)** | Stateless HTTP/gRPC pools | Signal: **RPS per pod** + **CPU (`55–65%` target)**; `scaleUp.stabilizationWindowSeconds: 0` (`+100% / 15s`); `scaleDown.stabilizationWindowSeconds: 300` (`-10% / 60s`) | Setting target CPU to `85%` leaves zero headroom to absorb traffic growth during the `T_ready` startup window—pushing utilization to `100%` and exploding p99 queueing delay before new pods boot! |
| **Queue-Driven Worker Scaler (KEDA)** | Kafka, SQS, RabbitMQ, Temporal workers | Signal: **Drain-time backlog** (`QueueDepth / RatePerWorker <= MaxLagSeconds`) or **Oldest Message Age**, `cooldownPeriod: 300s`, `maxReplicaCount` clamped to DB capacity | Scaling purely on raw queue length (`10,000 items`) without factoring worker speed wildly over-scales `2-ms` jobs and starves `3-second` jobs! |
| **Scheduled Floor + ASG Warm Pools** | Flash sales, 9:30 AM market open, live TV events, push blasts | Cron KEDA trigger raising `minReplicaCount` **20 minutes early**; AWS ASG Warm Pool (`Running` or `Stopped` pre-initialized EBS/OS state) | Reactive autoscaling **always loses** against vertical step-function spikes (`1k → 30k RPS` in `5s`); scheduled floors eliminate the cold-boot window completely. |
| **Readiness + Envoy Slow-Start** | JVM, .NET, Python ML, L1-cached services | `startupProbe` (`failureThreshold: 30, periodSeconds: 5`), `/readyz` gated on synthetic JIT warmup, Envoy `slow_start_config.window: 30s` | Passing `/readyz` before JIT warmup causes `least_conn` load balancers to dump massive traffic onto `0-connection` cold pods running at `1/10th` warm speed! |

## Capacity & Sizing Math

Never pick HPA target percentages or worker counts by folklore—derive them directly from **ramp rate, `T_ready` lag, and backlog drain deadlines**:

- **1. Synchronous Headroom Ceiling from Traffic Ramp Velocity**:
  - Suppose organic morning traffic can surge at **`+25% per minute`**, and your end-to-end pod readiness time is **`T_ready = 75 seconds` (`1.25 minutes`)**.
  - During the `1.25-minute` blind spot before newly requested pods pass `/readyz`, live traffic on your *existing* pods climbs by `1.25 × 25% =` **`+31.25%`**.
  - Because M/M/c queueing latency shoots vertical past **`~85%` utilization**, your steady-state HPA target utilization `U` MUST obey:
    - `U × 1.3125 <= 0.85` → **`U <= 64.7%`** (set HPA target = **`60%`**!).
  - If a cost-cutting initiative raises HPA target utilization to **`80%`**, every normal `+25%/min` traffic ramp drives existing pods to `80% × 1.3125 =` **`105%` saturation** for over a minute while waiting on startups!

- **2. Asynchronous Startup Backlog Debt & Surplus Drain Math**:

| Queue Sizing Quantity | Formula | Worked Production Value |
|---|---|---|
| **Initial Worker Capacity (`μ_0`)** | `25 workers × 20 jobs/sec` each | **`500 jobs / sec`** |
| **Sudden Burst Arrival Rate (`λ`)** | Spike of `800 jobs/sec` (`+300 jobs/sec` deficit over `μ_0`) | **`800 jobs / sec`** |
| **Backlog Accumulated During `T_ready = 90s`** | `(800 - 500) jobs/sec × 90 seconds` | **`27,000` queued jobs waiting at `t = 90s`!** |
| **Naive Match-Arrival Fleet (`40` workers)** | `40 × 20/s = 800/s` (matches `λ`, **`0/s` surplus drain!**) | Backlog **stays stuck at `27,000` forever** (`33.8s` permanent lag!) |
| **Required Service Rate to Drain in `60s`** | `Live Arrival (800/s) + Drain Surplus (27,000 / 60s = 450/s)` | **`1,250 jobs / sec` total throughput required** |
| **True Peak Worker Target** | `ceil(1,250 jobs/sec / 20 jobs/sec per worker)` | **Scale to `63 workers`**, drain to 0 in `60s`, hold 5m cooldown → settle at `40`! |

### Cost vs Reliability Trade-Off of Warm Capacity Buffers

How much warm buffer should you actually pay for? Compare the three production postures for a **`10,000 RPS` baseline / `35,000 RPS` burst** API fleet (`4-vCPU / 8 GB` pods handling `500 RPS/pod` safe steady load):

| Capacity Posture | Steady Baseline Cost | Reaction Time to `+10,000 RPS` Surge | What Users Experience During Surge |
|---|---|---|---|
| **1. Zero-Buffer Pure Reactive (`85%` CPU target, `0` warm nodes)** | `17 pods` on exact-sized VMs (`~$1,600/mo` — lowest raw bill) | **`120–180 seconds`** (waits for cold VM boot + image pull + app JIT) | **2–3 minutes of HTTP `503/504` outage** every time an unscheduled surge exceeds `+15%`! |
| **2. Warm Pause-Pod Balloon (`60%` target + `20%` preemptible warm VM buffer)** | `25 active pods` + `5 pause-pod slots` (`~$2,650/mo`) | **`15–25 seconds`** (instant pause-pod preemption on warm VMs + pre-pulled image) | **Zero errors** on organic surges up to `+40%/minute`; Karpenter refills warm VM slots asynchronously in background. |
| **3. Scheduled Pre-Scale Floor + Warm Pool (Known Event Mode)** | Raised to `75 warm pods` for `2 hours` around product drop (`+$45` total for the 2-hour event!) | **`0.000 seconds`** (`37,500 RPS` already booted, JIT-warmed & pooled before `t = 0`) | **Flat `18 ms` p99 latency** straight through a `35×` vertical step-function launch! |

Notice the arithmetic on Posture 3: pre-scaling 55 extra `4-vCPU / 8 GB` pods (`~$0.40/hr` per pod equivalent) for **two hours** around a major product launch costs roughly **`$44` total**—whereas trying to save `$44` with pure reactive autoscaling routinely loses **$250,000+ in abandoned carts and SLA penalties** during the first 150 seconds of the launch!

### What Belongs Inside `/livez` vs `/readyz` vs `startupProbe`

Getting Kubernetes probes wrong destroys autoscaling during high load. Enforce strict separation of duties across all three endpoints:

- **`startupProbe` (`/startupz`)**: Runs *only* once during container boot (disabling liveness/readiness until it passes). Allows slow cold boots (e.g., loading a `2 GB` ML model over `60s`: `periodSeconds: 2, failureThreshold: 45`) without forcing you to set a sluggish `90-second` `livenessProbe` during normal runtime.
- **`readinessProbe` (`/readyz`)**: Controls whether Envoy / `kube-proxy` sends **new requests** to this pod. Must verify: (1) local connection pool to PgBouncer/Redis initialized, (2) **synthetic loopback JIT & L1 cache warmup completed**, and (3) pod has not yet received `SIGTERM`. Must *never* query slow non-critical third-party APIs.
- **`livenessProbe` (`/livez`)**: Answers one and only one question: *"Will restarting this container from scratch fix its current state?"* Serve it from an isolated lightweight thread/port (`:9090`). Never fail `/livez` because Postgres is slow or worker queues are full—restarting a healthy pod throws it back into a cold-start penalty when your cluster needs capacity most!

## Failure Modes: What Happens When You Skip This

1. **The Cold-Pod "Sacrificial Lamb" Crash Loop**
   - **Trigger**: Under `18,000 RPS` load, HPA launches 4 new JVM/Python pods whose `/readyz` returns `200 OK` immediately on port bind (before JIT compilation or L1 cache warmup), behind a `least_conn` load balancer with no `slow_start`.
   - **Exact Cascade**: Because existing pods hold `70` active requests while the 4 brand-new pods hold **`0`**, `least_conn` routes a disproportionate flood straight onto the 4 un-JITted pods! Running `8–10×` slower per request during classloading/JIT and suffering `100%` local cache misses, all 4 cold pods hit `100%` CPU + GC stalls, fail liveness probes, get `SIGKILL`ed by Kubernetes, and spawn 4 replacements that die the exact same way!
   - **Architectural Fix**: Run synthetic loopback warmup requests *before* `/readyz` returns `200`, separate liveness from latency-sensitive readiness probes, and enable `30–60s` load-balancer **`slow_start`**.

2. **Autoscaling Multiplies Downstream Database Collapse**
   - **Trigger**: Lock contention or a bad query plan slows PostgreSQL queries from `5 ms` to `850 ms`. In-flight requests back up across your 20 API pods, causing concurrency/RPS autoscalers to scale the stateless tier out to **`maxReplicas = 150` pods**.
   - **Exact Cascade**: Those 150 pods open 7.5× more connection pools and bombard the already-drowning PostgreSQL primary with **7.5× more concurrent slow queries**, pinning DB I/O wait at `100%` and locking out recovery even after user traffic subsides!
   - **Architectural Fix**: Clamp **`maxReplicas`** strictly to what your **un-autoscalable stateful bottleneck (Primary DB + PgBouncer)** can survive, and couple autoscaling with adaptive concurrency shedding ([Backpressure and admission control](/architecture/20-backpressure-and-admission-control)) so downstream latency inflation sheds load instead of adding callers!

3. **Container Registry Pull Storm & VPC Subnet IP Exhaustion**
   - **Trigger**: Karpenter boots 45 new nodes during a regional traffic failover. Every node simultaneously pulls a `2.6 GB` container image over one NAT Gateway inside a `/24` VPC subnet (`251` total IPs).
   - **Exact Cascade**: `117 GB` of concurrent pulls saturates NAT bandwidth (turning a 10s pull into a 4-minute stall), and around pod #180 AWS VPC CNI runs completely out of subnet IPv4 addresses—leaving emergency pods permanently stuck in `Pending / FailedCreatePodSandBox`!
   - **Architectural Fix**: Allocate **`/18` or `/19` (`8,192–16,384` IPs)** dedicated pod subnets, pull from private regional registries over **VPC Endpoints** (zero NAT bottlenecks), pre-bake base layers into node AMIs, and keep runtime images lean (`<100 MB`).

4. **Violent Flapping from Symmetric Scale-Up / Scale-Down Windows**
   - **Trigger**: An engineer configures `stabilizationWindowSeconds: 30` on both scale-up (`>60%`) and scale-down (`<50%`).
   - **Exact Cascade**: At `62%` CPU, HPA doubles pods from `10 → 20`; per-pod CPU instantly drops to `31%`; 30 seconds later HPA kills 10 warm pods (dropping keepalive pools and L1 caches); CPU jumps back to `64%`; HPA launches 10 cold pods again—oscillating every 60 seconds all afternoon!
   - **Architectural Fix**: Enforce **asymmetric hysteresis**: scale up immediately (`0–15s` window), scale down conservatively (`300–600s` stabilization window, max `10%` pod reduction per minute).

5. **Kafka Consumer Autoscaling Past Partition Count Wastes 100% of Extra Pods**
   - **Trigger**: A Kafka topic `orders.created` was created with **`12` partitions**. During a Black Friday backlog, KEDA's lag scaler obediently scales the consumer deployment from `12` pods up to **`48` pods**.
   - **Exact Cascade**: Because Kafka enforces an exclusive **1-consumer-per-partition within a consumer group** rule, **36 of the 48 pods sit completely idle at `0%` CPU** assigned zero partitions—while the rebalance triggered by adding 36 pods actually *paused* consumption across all 12 active partitions for several seconds, making lag even worse!
   - **Architectural Fix**: Always set KEDA **`maxReplicaCount <= topic_partition_count`** on Kafka consumers, over-partition high-throughput topics upfront (e.g., `32` or `64` partitions), or decouple partition polling from an internal bounded worker pool if individual message processing takes multiple seconds.

## 💡 Tips & Tricks

- **Operations**: Never rely on reactive autoscaling for **known calendar events**! Automate scheduled KEDA/cron floors (`minReplicas = expected_peak_pods`) **20 minutes ahead** of 9:30 AM market open, top-of-the-hour tenant cron waves, push-notification blasts, and scheduled sales drops.
- **Sizing**: Inject **deterministic per-tenant cron jitter** (`hash(tenant_id) % 900 seconds`) whenever customers configure "hourly" or "midnight" scheduled jobs/webhooks; spreading a `00:00:00 UTC` spike across a 15-minute ramp cuts required warm peak capacity by `10–20×`!
- **Latency**: Drive async worker autoscaling from **`estimated_drain_seconds = queue_depth / throughput_per_pod`** or **`oldest_message_age_seconds`** rather than raw queue depth so SLO wait budgets map 1-to-1 to replica counts.
- **Safety**: Freeze automatic scale-down (`scaleDown: Disabled` via alert webhook or SLO burn gate) whenever cluster `5xx` error rate exceeds `2%` or p99 latency breaches `3×` baseline; an unhealthy service often exhibits *low* CPU while stuck on locks or timeouts, and scaling down makes recovery harder.
- **Cost**: Cover your 24/7 `minReplicas` baseline with 1–3 year Compute Savings Plans / Reserved Instances, run `15%` warm pause-pod buffers on diversified Spot nodes, and burst unexpected elastic peaks onto mixed Spot + On-Demand pools.

### Multi-Signal Autoscaling Formula: Combining Leading & Lagging Indicators

In Kubernetes HPA / KEDA, when you specify **multiple metrics simultaneously** on one Deployment, the controller evaluates every metric independently and picks the **maximum recommended replica count**—giving you an automatic safety net across workload shifts:

1. **Metric 1 — L7 RPS per Pod (Fast Leading Signal)**: Scales pods out within `15 seconds` the moment incoming HTTP/gRPC arrival volume rises, *before* CPU averages lag behind.
2. **Metric 2 — In-Flight Concurrency / Active Worker Threads (Downstream Slowdown Signal)**: Catches cases where RPS stays flat (`1,000 RPS`) while average response time triples (`30 ms → 90 ms`), scaling worker threads safely up to your clamped `maxReplicas` ceiling without mistaking `15%` I/O-wait CPU for "idle capacity."
3. **Metric 3 — Container CPU Utilization (`60%` Backstop Signal)**: Protects against sudden payload-complexity shifts (such as an enterprise customer sending `500-item` JSON batches instead of `5-item` batches at low RPS, spiking CPU despite low request counts).

## ⚠️ Edge Cases & Gotchas

- **Metrics Server Failure Freezes Fleet Size**: If Prometheus Adapter or Kubernetes `metrics-server` crashes or times out during cluster turbulence, HPA **freezes at its last replica count**! If it broke at 4:00 AM (`replicas = 3`), you stay stuck at 3 pods straight into the 9:00 AM rush. Page immediately on `HPAUnableToReadMetrics` / stale metric timestamps (`>60s`).
- **Overly Strict `PodDisruptionBudget` Blocks Node Scale-Down**: Setting `PodDisruptionBudget` with `maxUnavailable: 0` (or singleton pods lacking eviction tolerance) prevents Karpenter / Cluster Autoscaler from *ever* draining underutilized VMs at night—leaving 50 large EC2 instances pinned alive at `4%` CPU running 1 un-evictable pod each! Always allow `maxUnavailable: 10%` (or `>= 1`).
- **Cloud Quota & Deployment Overlap Ceiling**: If `maxReplicas = 120` with RollingUpdate `maxSurge = 25%`, an afternoon deploy during peak scale requires **`150` simultaneous pods** (`600 vCPUs` across `4-vCPU` pods). Verify regional cloud vCPU quotas, subnet IPs, and PgBouncer `max_client_conn` accommodate `1.25 × maxReplicas` *before* peak season!
- **GPU / Large Model Weight Download Bottleneck**: Autoscaling LLM/ML GPU pods that download `40 GB` safetensors weights from S3 over standard HTTPS on boot takes `2–5 minutes`. Stream model weights from regional NVMe hostPath caches, S3 Express One Zone with multi-part parallel `CRT` transfers, or pre-snapshot volume clones (`EBS fast snapshot restore`) to cut cold GPU warmup under `25 seconds`.

## 🧠 Spot the Architecture Flaw

A concert-ticketing platform prepares for a stadium tour on-sale at **12:00:00 PM**:

- At 11:55 AM, baseline traffic is **`1,000 RPS`** served by **`4` Spring Boot JVM pods** (`400 RPS` max capacity per warmed pod; HPA targets `65% CPU` ≈ `260 RPS/pod`, `minReplicas = 4`, `maxReplicas = 100`).
- At **12:00:00 PM**, buyer traffic jumps from `1,000 RPS` to **`16,000 RPS`** in `5 seconds`.
- Cold EC2 node boot + image pull + Spring Boot startup takes **`110 seconds`**. `/readyz` returns `200 OK` immediately when Tomcat opens `:8080` (before JIT warmup; un-JITted throughput is only **`80 RPS/pod`** for the first `25 seconds`).
- All pods run inside an AWS EKS private subnet sized as a **`/25` CIDR (`128` total IPs; `123` usable after AWS reserved IPs)** shared with `8` existing node/endpoint IPs, where AWS VPC CNI pre-allocates `16`-IP warm ENI blocks per EC2 node.

Identify **all three quantitative failures** between `12:00:00 PM` and `12:02:30 PM`, and specify the exact fixes required to serve `16,000 RPS` cleanly at `12:00:00.000 PM`.

<details>
<summary>Check your reasoning</summary>

**Three Sequential Architecture Collapses**:

1. **`12:00:00 – 12:01:50` — 110-Second Cold-Boot Outage (`90%` Traffic Dropped)**:
   - Your 4 baseline pods top out at `4 × 400 = 1,600 RPS` (`10%` of `16,000 RPS`). For nearly **two full minutes** while HPA scrapes metrics and EC2 spins up VMs, **`14,400 RPS` (90% of ticket buyers)** time out or crash the 4 baseline pods!
2. **`12:01:20` — `/25` VPC Subnet IPv4 Exhaustion Hard Wall**:
   - To serve `16,000 RPS` at `260 RPS/pod`, HPA requests **`62 pods`**.
   - However, a `/25` subnet only contains **`115` remaining usable IPs**! Across `~8` new EC2 nodes (each pre-grabbing warm ENI IP blocks via `aws-vpc-cni`), the subnet exhausts **100% of free IPv4 addresses around ~40 pods**, stranding 20+ pods permanently in `ContainerCreating (failed to assign an IP)`!
3. **`12:01:50` — Cold Un-JITted Pods Crushed on Arrival**:
   - Even the ~40 pods that boot pass `/readyz` un-JITted at only **`80 RPS/pod`** (`40 × 80 = 3,200 RPS` cluster capacity vs `16,000 RPS` live load + retry storm!), immediately stalling in GC and liveness-probe kill loops!
4. **The Complete Architectural Fix**:
   - Expand Kubernetes pod subnets to **`/19` (`8,192` IPs)**.
   - Gate `/readyz` behind **synthetic loopback JIT warmup** + JVM SnapStart + Envoy `30s` `slow_start`.
   - Pre-scale via scheduled automation at **`11:40 AM` (`20 minutes early`)** to **`minReplicas = 65` fully warmed pods** (`65 × 260 = 16,900 RPS` steady, `26,000 RPS` burst ceiling), guarded at the edge by a virtual waiting room / token-bucket admission gate ([Backpressure and admission control](/architecture/20-backpressure-and-admission-control)).

</details>
