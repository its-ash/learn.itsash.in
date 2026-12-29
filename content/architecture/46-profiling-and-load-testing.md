---
title: "Profiling and load testing"
description: "Identify the limiting resource using measurements."
section: "Performance"
tags: ["performance", "load model", "instrumented service", "profile", "experiment"]
---

# Profiling and load testing

On Tuesday afternoon in staging, your brand-new search microservice breezed through a *"10,000 RPS load test"* at 42% average CPU and a crisp `18 ms` p95 latency. Two hours after Wednesday's production launch, real user traffic reaches just **4,200 RPS**—average CPU still sits calmly at 48%—yet **p99 latency explodes from `25 ms` to `3,400 ms`**, checkout conversions crater, and pods begin timing out.

How did a service that "passed 10,000 RPS" melt down at 4,200 RPS while half its CPU cores sat completely idle? Two classic measurement traps fooled the team:
1. **Closed-loop load generators hiding tail stalls (Coordinated Omission)** combined with **100% RAM-cached synthetic requests** (fetching the exact same `product_id=42` 10,000 times per second against a tiny 200 MB staging table instead of a realistic skewed distribution across a 240 GB working set).
2. **Aggregate CPU averages masking off-CPU blocking**: A worker thread parked on a contested PostgreSQL row lock, an exhausted [connection pool](/architecture/47-connection-pools), a global mutex around an in-memory map, Linux CFS container quota throttling, or disk `fsync` burns **0% CPU while blocked**—so CPU dashboards stay green while wait queues march toward infinity!

A Principal Architect treats performance engineering as an experimental science: reproduce realistic **open-loop arrival rates and data cardinality**, decompose request wall-clock time into **on-CPU execution versus off-CPU waiting**, verify with Amdahl's Law before writing optimization code, and change strictly one variable per measured run.

::request-flow{notes="Replay the observed mix of cheap and expensive requests.|Measure waiting, execution and error outcomes together.|Identify the dominant bottleneck in slow requests.|Change one constraint and compare equivalent runs." actions="Drive,Sample,Compare,Trace" fork="2" branch="Latency trace" reason="Inspect waiting time" steps="Load model/Instrumented service/Profile/Experiment"}
::

::mask-matrix{title="Symptom to profiler playbook" columns="On-CPU flame graph, Off-CPU / mutex profile, Allocation rate profile, Postgres buffer stats" rows="CPU 95% p50 + p99 climb,good;widest leaf towers,bad;wrong plane for hot loops,warn;check GC churn second,idle|CPU 35% p99 explodes 30x,bad;blind to blocked threads,good;lock and pool waits,warn;possible GC tax,warn;pool wait ms|p99.9 spikes 800ms every 15s,warn;wide GC towers,warn;pause hides in wall time,good;hot loop churn,idle|Throughput drops past 16 cores,warn;spinlock churn,good;global mutex futexes,idle,idle|Same SQL 10 ms vs 2500 ms,bad;hides disk misses,warn;IO wait clue,bad;unrelated,good;shared hit vs read"}
::

**Quick thought experiment** · You run a closed-loop benchmark configured with **50 virtual users** firing requests back-to-back (each virtual user waits for the previous response before sending its next request). For 59 seconds, every request takes **10 ms** (`5,000 RPS`). Then at second 60, the server freezes completely for **1 full second** (e.g., a 1,000 ms stop-the-world GC pause). In real production at 5,000 arrivals/second, **5,000 humans** suffer 100–1,000 ms delays during that second. What p99 latency does your 50-user closed-loop benchmark report?

<details>
<summary>Check your reasoning</summary>

Your benchmark reports **`p99 = 10 ms` and `p99.9 = 10 ms`**—completely erasing a 1-full-second outage! Why? During the 1-second freeze, all 50 virtual users got stuck waiting on their single in-flight call, so the load generator **politely stopped sending the other 4,950 requests** that real users would have fired (**Coordinated Omission**). Out of $59 \times 5,000 + 50 = \mathbf{295,050\text{ total recorded requests}}$, only **50 requests (`0.017%`)** experienced the stall—hiding above `p99.98`! Valid capacity tests must use **open-loop arrival-rate executors** that dispatch requests on wall-clock schedule regardless of whether prior calls returned.

</details>

## Production Topology & Component Wiring

Scientific bottleneck hunting wires **four complementary measurement planes** into a single repeatable diagnostic loop:

### 1. Distributed Open-Loop Load Driver Fleet (k6 `ramping-arrival-rate` / Gatling / Vegetta)
Runs on dedicated driver VMs in the same region (kept below **60% CPU** and well clear of ephemeral TCP port exhaustion so the load generator itself never throttles traffic).
- Dispatches an **open-loop Poisson arrival stream** replaying the real production endpoint mix: e.g., `74%` Zipf-skewed catalog reads across a dataset **3–5× larger than database RAM**, `18%` multi-facet search queries, `6%` cart writes, and `2%` multi-table transactional checkouts (plus `0.5%` realistic slow third-party fault latency injected via Toxiproxy/Envoy).

### 2. Critical-Path Distributed Tracing (Envoy → OpenTelemetry → Tempo / Jaeger)
Measures true **uncoordinated external latency** starting before ingress socket queueing, breaking slow `p99` traces into exact waterfall spans:
- Ingress TLS & proxy queue → App worker queue → Auth middleware → Connection pool borrow wait → SQL execution → Redis pipeline RTT → JSON serialization.
- **Role**: Answers *"Which service and which exact sequential hop owns 80% of wall-clock latency?"*

### 3. Multi-Dimensional Runtime Profilers (Linux `perf` / eBPF Pyroscope & Parca / Go `pprof` / JVM `async-profiler`)
Runs continuously at `19–99 Hz` sampling (`~1%` CPU overhead) to inspect what threads are doing inside the guilty hop across **four distinct profile views**:
- **On-CPU Flame Graph**: Samples stack frames actively executing on hardware CPU cores—pinpointing regex backtracking, accidental `bcrypt` rounds, O($N^2$) nested loops, reflection-heavy JSON serialization, or compression tax.
- **Off-CPU / Wall-Clock / Mutex Contention Profile**: Captures kernel `sched_switch` sleep stacks and runtime mutex/channel waits (`pprof/mutex`, `pprof/block`, `async-profiler -e wall/lock`)—exposing lock serialization, DNS stalls, `fsync` waits, and pool starvation that **occupy zero width on an On-CPU flame graph**!
- **Heap Allocation Rate Profile (`alloc_space` / `alloc_objects`)**: Measures short-lived megabytes allocated per second per route—the direct root cause of garbage-collector CPU tax and stop-the-world tail pauses.

### 4. Kernel & Storage Saturation Telemetry (USE Method: Utilization, Saturation, Errors)
Correlates application profiles against hardware truth: Linux run-queue wait (`r` > vCPU count), `container_cpu_cfs_throttled_periods_total`, NIC TCP retransmits, NVMe `await` & IOPS queue depth, and PostgreSQL `pg_stat_statements` (`total_exec_time`, `shared_blks_read` physical disk misses, and `wait_event_type = Lock | LWLock | IO`).

### Symptom-to-Profiler Diagnostic Playbook

When an incident or load test reveals degraded throughput or tail latency, match the observable symptom directly to the exact diagnostic signal instead of guessing blindly:

| Observed Production Symptom | Primary Suspect Bottleneck | Exact Profiler / Metric That Proves It |
|---|---|---|
| **Pod CPU `95%`, p50 & p99 both climb linearly** | Compute-bound hot loop, serialization, crypto, regex | **On-CPU Flame Graph** (`perf` / `pprof/profile` / `async-profiler -e cpu`) — look for widest leaf towers. |
| **Pod CPU `35%`, DB CPU `20%`, yet p99 explodes `30×`** | Thread/pool starvation, lock contention, or CFS quota throttling | **Off-CPU / Mutex Profile** (`pprof/mutex`, `async-profiler -e wall`) + `container_cpu_cfs_throttled_periods_total` + `db_pool_wait_ms`. |
| **p50 stays `12 ms`, but p99.9 spikes `800 ms` every ~15s** | Garbage-collector stop-the-world pause or kernel memory compaction | **Allocation Rate Flame Graph** (`pprof/allocs`, `-e alloc`) + runtime GC pause telemetry (`jvm_gc_pause_seconds_max`). |
| **Throughput climbs to 8 cores, then drops at 16–32 cores** | Global mutex / spinlock cache-line thrashing (USL coherency penalty) | **Lock Contention Profile** (`-e lock` / `mutex`) + Linux `perf c2c` false-sharing cache miss counters. |
| **Staging `10 ms`, Prod `2,500 ms` on identical SQL query** | Working set exceeds DB RAM (`shared_buffers` eviction to NVMe/EBS) | PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` comparing `Buffers: shared hit` vs `read` + `iostat` `r_await` / IOPS cap. |

## Technology Choices & Critical Parameters

Picking the wrong profiler view for an off-CPU bottleneck—or running a 90-second benchmark against an LSM/WAL database—produces dangerously misleading conclusions.

| Tool & Diagnostic Mode | Critical Operational Parameters | What It Actually Proves | Blind Spot / Misconfiguration Trap |
|---|---|---|---|
| **k6 / Gatling (Open-Loop Arrival Driver)** | `executor: 'ramping-arrival-rate'`, `preAllocatedVUs`, `maxVUs`, HTTP keepalive enabled, realistic Zipf CSV dataset | True queueing knee, achieved goodput, and uncoordinated p99/p99.9 latency at arrival rate $\lambda$ | Closed-loop `vus` + `sleep()` hides Coordinated Omission; hitting `maxVUs` cap silently drops offered RPS (`dropped_iterations`) and fakes low latency! |
| **On-CPU Sampling Profiler** (`perf`, `pprof/profile`, `async-profiler -e cpu`) | `99 Hz` sampling (avoids aliasing with `100 Hz` kernel ticks), `-fno-omit-frame-pointer` / `-XX:+PreserveFramePointer` | Exact functions burning active hardware CPU cycles | **100% blind to blocked threads!** A 3-second row-lock wait or starved DB pool uses 0 CPU cycles and never appears on an On-CPU flame graph. |
| **Off-CPU / Mutex / Wall Profiler** (`async-profiler -e wall/lock`, Go `pprof/mutex`, eBPF `offcputime`) | `SetMutexProfileFraction(5)`, wall-clock thread sampling filtered to active request spans | Mutex contention, thread-pool starvation, socket/disk I/O blocking, kernel futex queues | Raw unfiltered wall profiles include idle worker threads sleeping cleanly on empty queues—always filter by active request trace span labels! |
| **Allocation Rate Profiler** (`pprof/allocs`, `async-profiler -e alloc`, `jemalloc`) | Sample every `512 KB` allocated (`0 ms` stop-the-world pause!) | Ephemeral garbage churn (`MB/s` allocated per endpoint) driving GC pause frequency | Triggering a live **full heap dump** (`jmap -dump:live`) freezes a 16 GB JVM for **8–25 seconds**, tripping health checks in production! Use continuous allocation sampling instead. |
| **PostgreSQL `pg_stat_statements` + `EXPLAIN (ANALYZE, BUFFERS)`** | `track_io_timing = on`, `auto_explain.log_min_duration = '100ms'` | Cumulative DB load (`calls × mean_time`) and logical/physical 8 KB page touches (`shared hit` vs `read`) | Inspecting only milliseconds on warm staging hides a query touching `90,000 buffers` (`18 ms` in RAM) that explodes to `4,500 ms` when 15% of pages miss to disk in production! |

## Capacity & Sizing Math

Two foundational equations dictate where to spend optimization engineering hours and why every production tier needs headroom below its saturation knee: **Amdahl's Law** and **M/M/1 Queueing Theory**.

### 1. Amdahl's Law: Optimizing the Wrong 10% Wastes Weeks
Distributed tracing reveals a slow endpoint's **`120 ms` p95 critical path** breaks down sequentially into:
- Request validation & business rules on CPU: **`12 ms` (`10%`)**
- Three sequential PostgreSQL + Redis calls: **`96 ms` (`80%`)**
- JSON response serialization: **`12 ms` (`10%`)**

Compare two proposed engineering projects using Amdahl's Law ($\text{Speedup} = \frac{1}{(1 - p) + \frac{p}{s}}$):
- **Proposal A — Rewrite business logic in C++/Rust for a `10×` CPU speedup** ($p = 0.10, s = 10$):
  $$\text{Speedup} = \frac{1}{0.90 + \frac{0.10}{10}} = \frac{1}{0.91} = \mathbf{1.099\times\ (120\text{ ms} \rightarrow 109.2\text{ ms — barely 9\% faster!})}$$
- **Proposal B — Batch/parallelize the 3 independent DB queries for a `3×` I/O reduction** ($p = 0.80, s = 3$, see [batching and concurrency](/architecture/48-batching-and-concurrency)):
  $$\text{Speedup} = \frac{1}{0.20 + \frac{0.80}{3}} = \frac{1}{0.467} = \mathbf{2.14\times\ (120\text{ ms} \rightarrow 56.0\text{ ms — cuts latency in half!)}$$

### 2. The Queueing Knee ($R = \frac{S}{1 - \rho}$): Why p99 Explodes Above 80% Utilization
Suppose a worker pool or NVMe disk completes an operation in base service time $S = \mathbf{10\text{ ms}}$ (`100 RPS` theoretical max capacity per unit). Under bursty Poisson arrivals at utilization $\rho = \lambda / \mu$, mean latency (wait + service) follows $R = \frac{S}{1 - \rho}$ and `p99` $\approx R \times \ln(100) \approx 4.6 \times R$:

| Arrival Rate ($\lambda$) | Resource Utilization ($\rho$) | Mean Response Time ($R$) | Approximate `p99` Tail Latency | Operational Regime |
|---|---|---|---|---|
| `50 RPS` | `50%` | `20 ms` (`10ms` work + `10ms` wait) | `~92 ms` | Healthy elastic headroom |
| `75 RPS` | `75%` | `40 ms` (`10ms` work + `30ms` wait) | `~184 ms` | Practical production target ceiling |
| `90 RPS` | `90%` | `100 ms` (`10ms` work + `90ms` wait) | **`~460 ms` (`5×` jump for `+15%` RPS!)** | Nonlinear queueing knee |
| `98 RPS` | `98%` | `500 ms` (`10ms` work + `490ms` wait) | **`~2,300 ms`** | Cascading timeout collapse |

### 3. Sizing the Load-Testing Rig & Working-Set Ratio
To honestly validate an **8,000 peak RPS** service backed by a **32 GB RAM PostgreSQL** instance:
- **Dataset Size Rule ($\ge 3\text{–}4\times\text{ DB RAM}$)**: Seed **`120+ GB`** of realistic table and index rows queried via a production Zipf distribution (`80%` of reads hitting hot `15%` keys in RAM, `20%` hitting cold tail keys on NVMe) so buffer eviction and disk IOPS limits are genuinely stressed.
- **Load Generator Ephemeral Port Math**: Without HTTP keepalive reuse, a single Linux load-driver node only has `~28,000` ephemeral ports (`net.ipv4.ip_local_port_range = 32768 60999`) locked in `TIME_WAIT` for `60 seconds`—hard-capping one naive load generator at $28,000 / 60 = \mathbf{466\text{ RPS}}$ before failing locally with `EADDRNOTAVAIL`! Always enable HTTP/1.1 keepalive / HTTP/2 multiplexing (mirroring real CDN/Envoy upstream pools) across **4+ distributed driver VMs**.

## Failure Modes: What Happens When You Skip This

### 1. Sub-Millisecond `localhost` Mocks Hiding Concurrency Starvation
- **Trigger**: Staging load tests stub external payment, tax, and OAuth endpoints with an in-cluster mock returning `HTTP 200` in `0.5 ms`.
- **Exact Cascade**: In production, the real vendor endpoint averages `275 ms` with `1,100 ms` p99 spikes (**550× longer socket hold time**!). By Little's Law ($L = \lambda \times W$), production pods hold **550× more concurrent threads, sockets, and heap buffers** at the exact same RPS, exhausting worker pools and memory at `< 10%` of certified load!
- **Architectural Fix**: Program realistic latency curves (`250 ms` median, `1,200 ms` p99, `0.5%` reset/timeout faults) into every external dependency stub during load tests.

### 2. Short 2-Minute Sprints Missing Storage Compaction & Checkpoint Cliffs
- **Trigger**: Engineers run crisp 120-second write benchmarks against PostgreSQL, Cassandra, or RocksDB and sign off on `15,000 writes/sec` at `4 ms` p99.
- **Exact Cascade**: For the first 3 minutes, writes land purely in RAM (`shared_buffers` + OS dirty page cache or LSM memtables). At minute 7 in production, PostgreSQL hits `max_wal_size` forced full-page checkpoints (or Scylla/RocksDB triggers L0→L2 SSTable compaction), consuming 80% of disk write IOPS and **slashing user throughput by 65% while spiking p99 to `900 ms`**!
- **Architectural Fix**: Run sustained write soak tests for **45–90+ minutes** spanning at least **3 complete WAL checkpoint and LSM compaction cycles**, plus a multi-hour memory/connection leak soak.

### 3. Retrograde Scaling From Lock Contention (Universal Scalability Law Inversion)
- **Trigger**: A service delivering `600 RPS` smoothly on a 4-vCPU pod is vertically resized to a **32-vCPU machine** expecting $8 \times 600 = 4,800\text{ RPS}$.
- **Exact Cascade**: Throughput climbs to `1,350 RPS` at 12 cores and then **drops backward to `680 RPS` at 32 cores**! A global mutex (around a shared LRU cache, synchronous stdout logger, or metrics map) forces 32 threads to spend 85% of time invalidating CPU L1/L2 cache lines and fighting over kernel futexes.
- **Architectural Fix**: Profile mutex contention under target core counts (`pprof/mutex` / `async-profiler -e lock`) and replace global locks with sharded/striped maps, per-thread buffers, or lock-free atomics.

### 4. Celebrating Lower Latency Caused by Rising Fast-Fail Errors
- **Trigger**: A release introduces a connection-pool borrow regression causing 18% of heavy search calls to fast-fail in **`1.5 ms`** with `HTTP 503`.
- **Exact Cascade**: An automated CI benchmark assertion checks *overall response-time p95* (`48 ms → 31 ms`) without filtering or gating on error rate—reporting a "35% latency speedup" because instant `1.5 ms` failures pulled down the percentile curve!
- **Architectural Fix**: Report **goodput** (successful valid-schema `2xx` responses/sec meeting SLO) separately from failed requests, and fail any benchmark run whose error rate exceeds `0.1%`.

## 💡 Tips & Tricks

- **Experiment Hygiene**: Keep an append-only **Performance Lab Ledger** recording Git commit, arrival RPS curve, dataset seed, p50/p95/p99/p99.9, error %, max RSS memory, and links to before/after flame graphs. Never merge an "optimization" PR that adds code complexity without a measured flame-graph delta.
- **Continuous Production Profiling**: Run always-on eBPF / sampling profilers (`~1%` CPU tax via Pyroscope, Parca, or Datadog) in production. Rare 30-second tail spikes caused by noisy enterprise tenants or cron collisions disappear long before anyone can SSH into a pod to attach `perf`.
- **Allocation Diet**: In GC languages (Go, Java, C#, Node.js/V8), inspecting the **Allocation Flame Graph (`alloc_space`)** and eliminating hot-loop temporary allocations (reusing byte slices/buffers, streaming JSON parsers instead of materializing giant DOM trees) routinely cuts `p99` latency by 30–60% by silencing garbage-collector sweeps.
- **Cold-Start Shock Testing**: Do not benchmark exclusively warm fleets! Halfway through your peak-RPS load test, trigger a rolling deployment or kill 25% of pods to prove cold JIT compilation, TLS handshakes, and cold L1 caches do not tip the cluster past its queueing knee.
- **Database Buffer Awareness**: Always run `EXPLAIN (ANALYZE, BUFFERS)` rather than `EXPLAIN ANALYZE` alone. Optimizing a query from `40,000 shared buffer hits` down to `120 buffer hits` looks modest in an all-RAM staging test (`14 ms → 1 ms`), yet prevents a total disk-IOPS outage under production cache pressure.

## ⚠️ Edge Cases & Gotchas

- **Linux CFS CPU Quota Throttling With "50% Average CPU"**: A Kubernetes container configured with `limits.cpu: "1000m"` receives `100 ms` of CPU time every `100 ms` period. If the runtime spawns **8 parallel threads** (`GOMAXPROCS=8` or JVM default core detection on an 8-core host!), those 8 threads burn all `100 ms` of quota in the **first `12.5 ms`**, causing the Linux kernel scheduler to **freeze the entire pod for the remaining `87.5 ms`**! Prometheus 1-minute average CPU may read just `55%`, while `container_cpu_cfs_throttled_periods_total` exposes brutal 87 ms tail stalls! Match runtime thread counts (`uber-go/automaxprocs`, `-XX:ActiveProcessorCount`) to container requests/limits, or omit rigid CPU limits on latency-critical services.
- **Load Generator Self-Bottlenecking**: When a single `k6` or `wrk` client VM hits 95% CPU or local NIC saturation at `7,200 RPS`, server throughput plateaus cleanly at `7,200 RPS` with flat `12 ms` server latency—tricking engineers into thinking the *server* hit a wall when the *load driver* simply maxed out! Always chart load-generator CPU and `dropped_iterations`.
- **Missing Compiler Frame Pointers Breaking Flame Graphs**: Native binaries or JVMs compiled without frame pointers (`-fno-omit-frame-pointer` / `-XX:+PreserveFramePointer`) cause low-overhead kernel `perf`/eBPF stack unwinding to collapse into useless `[unknown]` frames.
- **Observer Effect From Debug / Access Logging**: Leaving synchronous stdout JSON debug logging enabled during load tests frequently makes `write(1, ...)` container pipe mutex contention the #1 bottleneck across all worker threads!
- **Cloud Burst-Credit Mirage (`gp3` burst / `t3` CPU credits)**: Short benchmarks consume full cloud burst buckets (3,000 IOPS burst or CPU credits) that run completely dry 40 minutes into real peak traffic, throttling baseline hardware performance by 60–80%. Always benchmark against sustained baseline IOPS/CPU tiers.
- **Averaging Percentiles Across Pods (`AVG(p99)` Mathematical Fallacy)**: Computing `avg(http_request_duration_p99)` across 30 pods in Prometheus/Grafana is mathematically invalid and hides severe single-pod or single-shard tail regressions! Always aggregate raw **histogram buckets** (`histogram_quantile(0.99, sum(rate(http_request_duration_bucket[1m])) by (le))`) or native exponential histograms (`HDRHistogram` / Prometheus Native Histograms) across the fleet.

### Four-Stage Load Test Campaign Protocol

Run every major architecture validation through four distinct test profiles rather than a single fixed-RPS sprint:
1. **Step-Ramp Capacity Discovery (`20% → 150%` of target peak in 5-minute plateaus)**: Finds the exact **queueing knee RPS** where `p99` breaks SLO and verifies admission control ([backpressure and admission control](/architecture/20-backpressure-and-admission-control)) sheds load past `110%` instead of crashing pods.
2. **Sustained Peak Soak (`100%` peak RPS for `60–120 minutes`)**: Exposes slow memory/connection leaks, WAL checkpoint storms, LSM compaction cliffs, and cloud IOPS burst-bucket depletion.
3. **Spike & Recovery Shock (`30% → 300% → 50%` within `15 seconds`)**: Proves queues drain cleanly back to `< 25 ms` baseline within seconds once a flash-sale burst subsides, rather than staying wedged in metastable retry loops!
4. **Chaos + Rolling-Deploy Under Peak (`100%` peak RPS while deploying + killing 1 AZ)**: Certifies real-world operational headroom where deploys and hardware failures overlap peak customer demand.

### Reading Flame Graphs Like a Principal Performance Engineer

When staring at a dense flame graph for the first time during a regression review, follow four structural rules so you never misread stack visualizations:
1. **X-Axis Is Population Share (Never Time Sequence!)**: Width across the horizontal axis represents the **percentage of total sampled stacks** containing that function, sorted alphabetically—**not** chronological execution order! Only wide plateaus at the top edge ("flat leaf towers") directly burn the sampled resource.
2. **Y-Axis Is Call-Stack Parenthood**: Bottom frames (`main` → HTTP router → handler) called the frames stacked above them. A narrow needle tower 40 frames tall consumes almost `0%` of resources; ignore tall skinny spires and hunt **wide flat-topped plateaus**.
3. **Differential (Red/Blue) Flame Graphs Beat Side-by-Side Guessing**: Generate a **diff flame graph** comparing Baseline Commit A against Regressed Commit B—frames colored deep red immediately spotlight functions whose sample share grew (`+18%` in `json.Marshal`), while blue frames shrank.
4. **Always Pair On-CPU With Off-CPU + Allocation Views**:
   - Wide `runtime.gcBgMarkWorker` / `G1YoungRemSetSampling` towers on the **On-CPU graph** mean you should switch immediately to the **Allocation (`alloc_space`) graph** to find which endpoint allocates megabytes of short-lived structs!
   - Narrow calm On-CPU usage alongside terrible `p99` latency means you must switch immediately to the **Off-CPU / Mutex / Wall-Clock graph** to expose where threads sleep on locks or I/O!

### Pre-Flight Load Test Sanity Checklist (Preventing False Benchmarks)

Verify every item below before trusting a single latency number from a load-testing run:
- **Open-Loop Schedule Confirmed**: Generator uses `constant-arrival-rate` or `ramping-arrival-rate` with `dropped_iterations == 0` and load-driver VM CPU `< 60%`.
- **Working-Set Ratio Realistic**: Seeded database rows + indexes exceed DB server RAM by **`≥ 3×`** with skewed Zipf key selection matching production cache-miss rates.
- **Keepalive & TLS Parity**: Load driver reuses HTTP/1.1 keepalive or HTTP/2 connections through the exact same TLS ingress/WAF/Envoy hop used by real traffic.
- **Container Quota Parity**: Target pods run with exact production vCPU/memory requests, limits, `GOMAXPROCS` / JVM flags, and production log-level settings (`INFO`, zero debug sampling inflation).

## 🧠 Spot the Architecture Flaw

A platform team load-tests a new Go order-pricing service deployed on Kubernetes (`limits.cpu: 2000m`, running `GOMAXPROCS=16` because the underlying EC2 node has 16 physical cores). Their staging validation setup:
- Staging PostgreSQL holds **50,000 products (180 MB total)** inside a 16 GB RAM DB instance (production holds **60 million products = 240 GB**).
- They run `k6` with **40 fixed Virtual Users (`vus: 40`)** looping `http.get('/price?sku=SKU-1001')` with zero think-time for **2 minutes**.
- Result: **4,800 RPS**, server average CPU `58%`, `p99 = 14 ms`, `0%` errors. They approve production rollout for a **4,000 RPS** flash sale!

In production at **3,200 RPS**, `p99` hits **1,900 ms**. **Identify the four specific measurement and runtime flaws that guaranteed this surprise.**

<details>
<summary>Check your reasoning</summary>

1. **`GOMAXPROCS=16` against a `2000m` K8s CPU limit inflicts severe Linux CFS throttling**: Sixteen parallel OS threads burn the `200 ms` per-period CPU quota in just **`12.5 ms`** ($16 \times 12.5 = 200\text{ ms}$) and get forcibly paused by the kernel scheduler for **`87.5 ms`** every period—even when average 1-minute CPU reads `58%`! Configure `automaxprocs` so `GOMAXPROCS` matches the container CPU budget (`2–3`) or remove rigid CPU limits.
2. **Single hot key (`SKU-1001`) + tiny 180 MB staging DB faked 100% RAM cache hits**: Querying one SKU inside a 180 MB table exercised zero disk I/O and zero B-tree page eviction. Against production's **240 GB** dataset on a 16 GB RAM DB, long-tail cache misses immediately hit physical disk read IOPS limits.
3. **Closed-loop `vus: 40` hid tail queueing (Coordinated Omission)**: Whenever pods stalled on CFS throttling or lock waits, the 40 VUs simply paused and offered less load instead of testing an honest open-loop arrival stream (`constant-arrival-rate`).
4. **2-minute sprint missed GC steady-state and DB WAL checkpoint cycles**: A 120-second burst finishes long before steady-state cache eviction, connection churn, or database checkpoints surface.

</details>
