---
title: "Vertical vs horizontal scaling"
description: "Choose bigger hosts or more copies."
section: "Scaling strategies"
tags: ["scaling strategies", "traffic", "router", "app replicas", "shared state"]
---

# Vertical vs horizontal scaling

At 2:15 PM during a supplier catalog sync, your primary product-search and pricing service starts getting terminated by the Linux Out-Of-Memory (OOM) killer every eleven minutes.

Your on-call engineer faces two immediate options: reboot the instance from an `8-vCPU / 32 GB` VM up to a `64-vCPU / 256 GB` VM (**vertical scaling / scale-up**), or bump the Kubernetes deployment `replicas` count from `2` to `16` small `8 GB` pods (**horizontal scaling / scale-out**). Junior engineers often assume horizontal scaling is always the "modern cloud-native answer"—and then watch in horror as **all 16 newly launched `8 GB` pods simultaneously crash with `OOMKilled`**, because every single pod tries to load the same unpartitioned `14 GB` in-memory product catalog graph on boot!

### The Mental Model: Scale-Up vs Scale-Out

A Principal Architect treats vertical and horizontal scaling as **complementary tools governed by working-set physics, failure blast radius, and Gunther's Universal Scalability Law (USL)**:

- **Scale vertically first** when state cannot be cheaply partitioned, or when cross-node network serialization dwarfs single-machine memory-bus speeds (`100+ GB/s` DDR5 RAM bandwidth vs `1–3 GB/s` network RPC with millisecond latency).
- **Scale horizontally** the moment you require **zero-downtime N+1 fault tolerance across Availability Zones** (even a `4 TB` machine has one kernel and one reboot window), or when aggregate CPU, RAM, or IOPS demand approaches single-host hardware and NUMA contention ceilings.

The OOM crash loop above is the first case in disguise: the working set (a `14 GB` unpartitionable catalog graph) cannot shrink, so only a bigger host—or a partitioned cache—fixes it.

<details>
<summary>Quick thought experiment: One 16-vCPU server handles 4,000 checkout requests/sec. If you horizontally scale to 10 identical 16-vCPU servers in front of the same hot database inventory row, why might total throughput peak at 9,500 RPS on 4 servers and actually DROP to 6,200 RPS when all 10 servers are active?</summary>

This is **retrograde throughput under the Universal Scalability Law**: `C(N) = N / (1 + α(N - 1) + βN(N - 1))`. Here `α` is serial queuing contention (waiting in line for a lock), while `β` is **coherency and crosstalk overhead**—lock-manager spin-waits, OS context switches, connection-pool thrashing, and MVCC dead-tuple scanning across 10× more concurrent transactions fighting over the exact same row lock. Past the contention knee (`N = 4`), adding horizontal app replicas injects more coordination tax than useful throughput!

</details>

::request-flow{notes="Measure peak traffic with one host missing.|Distribute independent requests to available workers.|Keep only disposable state in each application process.|Budget connections across every copy of the application." actions="Receive,Route,Access,Scale,Access" fork="2" branch="More replicas" reason="Share the same state" steps="Traffic/Router/App replicas/Shared state"}
::

::scale-bars{title="Per-replica checkout throughput under the USL curve" bars="1 replica,100,4000 RPS each,single-server baseline|4 replicas,59,2375 RPS each,approaching the knee|10 replicas,15.5,620 RPS each,coherency crosstalk tax"}
::

## Production Topology & Component Wiring

A battle-tested production architecture pairs **stateless horizontal compute across 3 AZs** with **right-sized vertical database nodes** protected by a connection multiplexer:

1. **Client → L4/L7 Load Balancer (AWS ALB / Envoy) → Stateless Horizontal App Pool**
   - Incoming HTTP/gRPC requests distribute across `N` identical application pods spread evenly across **3 Availability Zones (AZs)**.
   - Each replica stores zero unique durable state—only bounded, disposable local L1 caches (such as a `256 MB` hot feature-flag cache)—so losing any replica or an entire AZ drops zero committed customer data.
2. **Isolated Background Batch Pool (Workload Bulkhead)**
   - Memory-intensive supplier catalog imports or report builders are **strictly separated out of customer-facing web pods** into a dedicated worker deployment.
   - Workers stream records in bounded batches (`1,000` rows per chunk) rather than buffering multi-gigabyte datasets into web-tier heap RAM.
3. **Stateless App Pool → HA PgBouncer Tier → Vertically Scaled Primary DB + Horizontal Read Replicas**
   - Stateless web pods scale horizontally (`3 → 60` pods in seconds), funneling SQL traffic through PgBouncer (`pool_mode = transaction`) so raw database backend processes stay bounded below `80–120`.
   - Relational storage scales **vertically first** (for example, `64 vCPUs`, `512 GB RAM`, `64,000` provisioned NVMe IOPS so hot B-tree indexes fit entirely in `shared_buffers` with zero distributed network joins), augmented by **horizontal async read replicas** for read fan-out and [Sharding vs partitioning](/architecture/24-sharding-vs-partitioning) only after single-writer vertical limits are truly exhausted.

### Vertical vs Horizontal Decision Matrix

| System Layer | Primary Scaling Path | When to Switch / Combine | Why |
|---|---|---|---|
| **Web / API Compute** | Horizontal (`4–8 vCPU` pods × `N`) | Keep individual pods medium-sized; scale count `N` across 3 AZs | Embarrassingly parallel per request; requires rolling deploys and AZ fault survival. |
| **OLTP Relational Primary (Postgres / MySQL)** | Vertical (`16 → 64 → 128 vCPU`, `128 GB → 1 TB RAM`) + 1 Sync Standby | Add Horizontal Read Replicas for `80%+` read load; Shard past `~25k–40k` writes/sec or `4+ TB` hot working set | Preserves single-node ACID joins, foreign keys, and microsecond shared-memory locks without 2PC tax. |
| **In-Memory Cache / Graph Working Set** | Vertical up to `32–64 GB`, then Horizontal Hash Slots (Redis Cluster) | Partition across `M` shards once `fork()` CoW memory or single-core Redis (`~120k ops/s`) saturates | Unpartitioned 20 GB datasets cannot fit inside small horizontal app pods without `N×` RAM waste. |
| **ML Inference / GPU Serving** | Vertical within node NVLink (`1 → 8 GPUs` tensor parallel) | Horizontal data-parallel replicas across nodes as RPS grows | A 70B FP16 model (`140 GB` weights) physically cannot fit on 1× 24 GB GPU without model partitioning or bigger VRAM nodes. |

## Technology Choices & Critical Parameters

Understanding hardware boundaries and per-replica multiplication effects prevents turning a routine resize into a cascading outage:

| Scaling Dimension | Real Cloud Hardware Envelope | Critical Operational Parameters | Hard Ceilings & Operational Gotchas |
|---|---|---|---|
| **Vertical Scale (Single Host)** | AWS `r8g.16xlarge` (`64 vCPU`, `512 GB RAM`, `25 Gbps`) up to `192 vCPUs` & `4 TB RAM`, `io2 Block Express` (`256k IOPS`) | JVM `-Xmx` / Go `GOMEMLIMIT` = `80–85%` of container RAM, Postgres `shared_buffers = 25% RAM`, `effective_cache_size = 75% RAM`, `vm.swappiness = 1` | Instance resize requires failover or reboot (`30–180s` maintenance window); past `64 vCPUs`, dual-socket **NUMA cross-socket memory latency** degrades p99 unless processes are NUMA-pinned. |
| **Horizontal Scale (Stateless Pods)** | `3` to `500+` pods (`2–8 vCPU`, `4–16 GB RAM`) across 3 AZs | K8s `requests.memory == limits.memory` (Guaranteed memory QoS), `topologySpreadConstraints` (`maxSkew: 1` across AZs), `PodDisruptionBudget` (`minAvailable: 67%`) | Every added pod multiplies downstream DB connections, background polling loops, metric scrape targets, and L1 cache cold-miss storms! |
| **Database Connection Multiplexer** | PgBouncer / ProxySQL / RDS Proxy in front of Primary DB | PgBouncer `pool_mode = transaction`, `default_pool_size = 60`, `max_client_conn = 5000`, `reserve_pool_size = 10` | Scaling horizontally from `10` pods to `60` pods (`15` pool connections each = `900` sockets) without PgBouncer blows past Postgres `max_connections = 300`! |
| **Block Storage IOPS Vector** | AWS EBS `gp3` / `io2` / GCP Hyperdisk | Provisioned `IOPS` (`3,000` → `64,000+`) and `Throughput` (`125 MB/s` → `2,000 MB/s`) tuned *independently* of VM vCPUs | Doubling VM vCPUs/RAM vertically while leaving EBS stuck at baseline `3,000 IOPS / 125 MB/s` yields **0% database speedup** on I/O-bound workloads! |

## Capacity & Sizing Math

Let us work through the complete sizing math for an e-commerce catalog API serving **12,000 peak RPS** across **3 Availability Zones** with a **12 GB active catalog dataset**:

| Engineering Question | Naive Setup (Fails) | Principal Architecture Math (Production Ready) |
|---|---|---|
| **1. Where does the 12 GB catalog live?** | Loaded into every app pod's heap: four `8 GB` nodes (`32 GB` sum) **100% OOM-crash**! Twelve `16 GB` nodes waste **`144 GB` RAM** storing 12 duplicate copies. | Externalized into **HA Redis (`32 GB` primary + 2 replicas)** (`12 GB × 1.3` overhead = `15.6 GB`, `<50%` RAM for safe `BGSAVE` CoW); app pods hold only a `512 MB` hot L1 LRU (`2.5 GB` total pod RSS → **`4 vCPU / 8 GB` pods**). |
| **2. Single-Pod Safe Throughput** | Benchmarked to `1,400 RPS` at `98%` CPU (`0%` GC or burst margin → p99 explodes). | Capped at `70%` target CPU utilization = **`1,000 RPS / pod`** (`30%` headroom for GC & micro-bursts). |
| **3. Active Pods Needed for 12,000 RPS** | `12,000 / 1,000` = `12 pods` (`4 per AZ` across 3 AZs). | If 1 AZ fails, `12 pods` drops to **`8 pods` (`8,000 RPS` capacity < `12,000 RPS` load → 100% meltdown!)**. |
| **4. True `N + AZ` Fault-Tolerant Fleet** | Under-provisioned for AZ failure. | `12 required pods / (2/3 surviving AZs)` = **`18 pods total` (`6 pods per AZ`)**. Losing any full AZ leaves **`12 pods` = `12,000 RPS`** clean capacity! |
| **5. Rolling Deploy Connection Peak** | `18 pods × 15 DB sockets = 270` directly into Postgres (`max_connections = 300`). With `25%` deploy surge (`23 pods × 15 = 345`), **Postgres rejects 45 sockets!** | `23 surging pods × 10 pod pool = 230 client sockets` → **2 HA PgBouncers (`default_pool_size = 40`)** → **`80` clean Postgres server backends** (`<30%` of `300` limit). |

### Step-by-Step Scaling Playbook: How a System Evolves from 100 RPS to 100,000 RPS

Newcomers often jump straight to microservices and database sharding on Day 1. In real production engineering, you climb the scaling ladder in strict order of **highest throughput gain per unit of operational complexity**:

1. **Stage 1 — `100 to 2,500 RPS` (Vertical First + Minimal HA)**:
   - Run **3 stateless app containers** (`2 vCPU / 4 GB` across 3 AZs) in front of **1 vertically scaled PostgreSQL Primary + 1 Multi-AZ Standby** (`8 vCPU / 32 GB RAM`, NVMe SSD) + PgBouncer.
   - Zero distributed transactions, zero cache invalidation bugs, survives any single host or AZ failure, costs `<$600/month`.
2. **Stage 2 — `2,500 to 15,000 RPS` (Vertical DB Ceiling + Read Replicas + Shared Cache)**:
   - Scale stateless app pods horizontally (`3 → 18` pods of `4 vCPU / 8 GB`).
   - Scale PostgreSQL Primary vertically (`32 vCPU / 256 GB RAM`, `30,000` provisioned IOPS) so the entire hot B-tree index set fits in `shared_buffers`.
   - Offload `85%` read queries to **2–4 Horizontal Async Read Replicas** ([Replication vs clustering](/architecture/23-replication-vs-clustering)) and hot catalog/session lookups to **HA Redis** ([Cache-aside and invalidation](/architecture/27-cache-aside-and-invalidation)).
3. **Stage 3 — `15,000 to 50,000 RPS` (Workload Decomposition & Async Write Buffering)**:
   - Split heavy batch imports, PDF generation, and search indexing out of web pods into dedicated horizontally scaled worker pools fed by Kafka/SQS.
   - Partition large PostgreSQL append tables (like orders or events) locally on the vertical primary (`PARTITION BY HASH` / `RANGE`) to keep per-partition B-tree indexes compact in RAM.
4. **Stage 4 — `50,000+ Write RPS` (True Horizontal Sharding / Cell-Based Architecture)**:
   - Only when a single `64–128 vCPU` vertical primary saturates WAL `fsync` IOPS or write lock contention (`>65%` sustained write CPU) do you partition **writes horizontally across `K` independent database shards or shared-nothing cells** (keyed by `tenant_id` or `account_id`).
   - Each cell itself remains a clean Stage-2 unit (horizontal stateless pods + PgBouncer + right-sized vertical DB pair), bounding blast radius to `1/K` of customers!

### Why AZ Geometry Matters (`2 AZs` vs `3 AZs` Cost Proof)

Many teams deploy across only **2 Availability Zones** thinking it is "simpler." Look at the standby capacity tax required to survive losing 1 full AZ at **`12,000 RPS`** (`1,000 RPS/pod` safe ceiling):

- **2-AZ Deployment**: Losing 1 AZ destroys **`50%`** of your fleet. To keep `12` pods alive after losing half your fleet, you must run **`24` pods 24/7** (`12` in AZ-A + `12` in AZ-B → **`100%` standby overhead tax**!).
- **3-AZ Deployment**: Losing 1 AZ destroys only **`33.3%`** of your fleet. To keep `12` pods alive after losing one-third of your fleet, you only need **`18` pods 24/7** (`6` in AZ-A + `6` in AZ-B + `6` in AZ-C → **`50%` standby overhead tax**!).
- Moving from 2 AZs to 3 AZs **cuts required N+AZ compute spend by `25%` (`6` fewer pods 24/7)** while also unlocking proper 3-node Raft/etcd/Sentinel quorum majority ([Consensus and leader election](/architecture/37-consensus-and-leader-election))!

## Failure Modes: What Happens When You Skip This

1. **The Single-Host Vertical "God Box" Blackout (`N = 1` Trap)**
   - **Trigger**: A team scales a monolithic application + database vertically onto one massive `128-vCPU / 512 GB` VM (`N = 1`) with no warm standby replica because "one giant server handles 30,000 RPS effortlessly without distributed complexity."
   - **Exact Cascade**: Cloud host hardware suffers an uncorrectable ECC DIMM memory error (or requires an urgent kernel security reboot). Stopping/starting a 512 GB host, re-attaching network volumes, replaying filesystem journals, and re-warming 250 GB of cold OS/DB page caches causes **14 minutes of 100% downtime**—wiping out an entire quarter's `99.95%` availability budget ([Availability budgets](/architecture/05-availability-budgets)) in one event.
   - **Architectural Fix**: Vertical size never replaces `N >= 2` redundancy! Always run at least **3 stateless app pods across 3 AZs** and **Primary + Multi-AZ Synchronous/Fast-Failover Standby** on vertically scaled databases.

2. **Horizontal Scale-Out Crushes Primary DB During Rolling Deployments**
   - **Trigger**: Twenty horizontal app pods each open an eager JDBC pool of `15` connections directly to PostgreSQL (`max_connections = 350`; steady `300` connections looks safe!). A developer pushes a release (`maxSurge: 25%`) at the exact moment HPA scales pods from `20` to `26`.
   - **Exact Cascade**: During rollout overlap (`26 + 7 surge = 33 pods × 15 = 495 connections`), Postgres hits `350` and rejects `145` connection attempts. New pods fail readiness checks because they cannot connect to Postgres; Kubernetes halts terminating old pods while endlessly restarting crashing new pods—wedging the release in a broken state under peak traffic!
   - **Architectural Fix**: Mandate transaction-mode connection pooling (PgBouncer / ProxySQL) between horizontal compute and vertical databases, and always budget connection ceilings for **`maxReplicas × (1 + maxSurge)`**.

3. **NUMA Cross-Socket Thrashing on Ultra-Wide Vertical VMs**
   - **Trigger**: You resize a memory-bandwidth-heavy service vertically from `32 vCPUs` (single CPU socket / 1 NUMA node) to `128 vCPUs / 1 TB RAM` (multi-socket NUMA topology) expecting `4×` throughput.
   - **Exact Cascade**: Worker threads scheduled on Socket 0 constantly dereference heap objects allocated on Socket 1's memory controller across the inter-socket interconnect, nearly doubling RAM access latency (`~80 ns → ~155 ns`) and thrashing CPU L3 cache coherency buses. Throughput rises barely `1.6×` while p99 tail latency degrades by `40%`!
   - **Architectural Fix**: Once a process exceeds **1 NUMA socket (`32–64 vCPUs`)**, either run **one NUMA-pinned worker process per socket** (`numactl --cpunodebind --membind`) or scale **horizontally across multiple single-socket (`32–64 vCPU`) VMs**.

4. **Trying to Cure a Memory Leak by Adding Horizontal Replicas**
   - **Trigger**: Unclosed event listeners or growing map caches leak `400 MB/hour` per pod. Instead of fixing retained heap references, the team adds 8 horizontal replicas and relies on daily deploys to reset memory.
   - **Exact Cascade**: A `3×` afternoon traffic surge triples request-driven leak velocity (`1.2 GB/hour`). Because the load balancer feeds equal request counts to every replica, **all 8 pods cross their `8 GB` cgroup limit within 90 seconds of each other**, triggering a synchronized fleet-wide `OOMKilled` blackout!
   - **Architectural Fix**: Horizontal scaling distributes load, never memory leaks. Bound every in-memory cache with strict entry/byte caps, set `GOMEMLIMIT` / `-Xmx` to `80–85%` of container RAM so GC runs hard before Linux OOM kills, and verify flat heap RSS across 24-hour soak benchmarks.

5. **Write-Lock Serialization Wall Defeats 50 Horizontal App Pods**
   - **Trigger**: Every checkout transaction executes `UPDATE flash_sale_campaigns SET sold_count = sold_count + 1 WHERE campaign_id = 99` on one single summary counter row. Anticipating huge flash-sale traffic, the team scales horizontal checkout pods from `5` to `50` and vertically upgrades PostgreSQL to `64 vCPUs`.
   - **Exact Cascade**: Despite 64 idle database cores and 50 app servers, row-level exclusive locks (`FOR NO KEY UPDATE`) serialize all 50 pods behind **one single database row lock**! If each transaction holds that lock for `4 ms` while doing downstream steps inside the transaction, maximum theoretical throughput across **50 servers or 5,000 servers is strictly `1,000 ms / 4 ms = 250 checkouts/sec`**, while the remaining `4,750` waiting transactions exhaust lock timeouts and deadlock!
   - **Architectural Fix**: Keep transactions ultra-short (never run external HTTP calls inside an open SQL transaction!), move hot counters to slotted sub-rows (`campaign_id = 99, slot_id = random(0..63)` summed on read → `64×` instant write concurrency!) or atomic Redis `DECR` inventory gates.

## 💡 Tips & Tricks

- **Cost**: Exhaust vertical scaling + indexing + read replicas on your relational database *before* writing custom horizontal sharding! A single modern `64-vCPU / 512 GB` NVMe PostgreSQL instance (`~$3,500/mo`) routinely sustains **25,000+ ACID writes/sec and 100,000+ indexed reads/sec on multi-terabyte datasets**—costing 10× less than six months of engineering salaries spent building and debugging premature cross-shard transactions.
- **Sizing**: Keep horizontal stateless containers in the **"Goldilocks zone" (`2–8 vCPUs`, `4–16 GB RAM`)**. Fractional `0.25 vCPU` pods suffer severe Linux CFS quota throttling (`100 ms` pauses during GC), while mammoth `64 vCPU` app pods create lumpy autoscaling steps and wide single-container crash blast radii.
- **Operations**: Conduct regular **AZ-drain game days**: cordon one entire AZ (`33%` of horizontal pods) under peak load-test traffic and verify surviving AZs stay below `75%` CPU with zero PgBouncer queue wait.
- **Performance**: Switch vertical instances to modern ARM64 server processors (such as AWS Graviton4 / Ampere) before scaling out horizontally; eliminating x86 hyperthreading sibling contention often delivers `25–35%` smoother p99 tail latency per dollar at the exact same core count.
- **Latency**: Use vertical memory headroom on databases specifically to hold **100% of active B-tree indexes + hot heap pages inside RAM**; dropping buffer cache hit ratio from `99.8%` even down to `96%` forces `20×` more physical disk reads and destroys p99 query latency.

### Zero-Downtime Vertical Scaling Pattern (Switchover Instead of In-Place Reboot)

A common myth says vertical database scaling *always* requires a 10-minute offline outage window. Production DBAs scale relational primaries vertically with **`<3 seconds` of write pause** using **Replica-First Switchover**:

1. **Resize Standby First**: Provision or vertically resize an asynchronous/synchronous Standby Replica in AZ-B from `16 vCPU / 128 GB` up to `64 vCPU / 512 GB` (plus higher provisioned NVMe IOPS) while the Primary in AZ-A continues serving 100% of live writes uninterrupted.
2. **Pre-Warm Buffer Cache**: Replay read queries (or use `pg_prewarm` on critical B-tree index relations) on the newly enlarged 512 GB Standby for 15 minutes so its RAM buffer cache reaches `99%+` hit rate *before* taking live traffic!
3. **Controlled Switchover (`<3s` pause)**: Pause PgBouncer transactions (`PAUSE;`), wait `200 ms` for the Standby to catch up `0 bytes` of WAL lag, promote the 512 GB Standby to Primary, repoint PgBouncer (`RESUME;`), and then resize the old AZ-A node up to 512 GB as your new Standby!
4. **Result**: Full `4×` vertical hardware upgrade completed mid-week with zero dropped client connections and zero cold-cache post-failover latency slump.

## ⚠️ Edge Cases & Gotchas

- **Per-Replica Background Cron Multiplication**: If you embed an in-process `setInterval` or `@Scheduled` cron job inside your web binary (e.g., "every 60s reconcile expired orders or refresh S3 config"), scaling horizontally from `1` host to `40` pods causes **all 40 pods to fire the exact same heavy batch SQL query simultaneously at `:00` every minute**! Extract scheduled jobs to an external single-runner orchestrator or acquire an expiring distributed lease/advisory lock (`pg_try_advisory_lock`).
- **L1 Cache Duplication & Cold-Deploy Stampede**: When 30 horizontal pods each maintain a `2 GB` in-process L1 cache, every rolling deploy replaces warm pods with 30 cold pods at `0%` hit rate, briefly hitting Redis/Postgres with `10×` origin traffic. Stagger rolling updates (`maxSurge: 10–15%`) and pre-warm hot keys before returning `200` on `/readyz`.
- **Per-Core Commercial Software Licensing Cliffs**: Enterprise databases (Oracle, SQL Server Enterprise) and several commercial observability/security agents charge per host vCPU (`$2,000–$4,000+/vCPU/year`). Scaling a DB VM vertically from `32` to `64 vCPUs` purely to double RAM can trigger an unexpected `$100,000` license bill; select high-memory instance families (`32:1` RAM:vCPU ratios like AWS `x2iedn`) when RAM—not CPU—is your bottleneck.
- **Container CPU Request vs Limit Throttling Trap**: Setting Kubernetes `resources.limits.cpu: "2"` on a multi-threaded Go or Java pod with `8` worker threads means all 8 threads running in parallel for `12.5 ms` exhaust the entire `100 ms` (`200 ms` CPU time) Linux CFS period in `25 ms`—and the kernel **freezes the pod completely for the remaining `75 ms`** even when the underlying VM is `80%` idle! Set accurate `requests.cpu` and omit hard CPU `limits` (while *always* enforcing hard `memory` requests == limits!).
- **Ephemeral Disk & Log I/O Contention on Dense Horizontal Nodes**: Packing 35 small horizontal pods onto one 64-vCPU Kubernetes worker node where every pod logs verbose JSON to `stdout` at `1,000 RPS` easily saturates the host node's root EBS volume `3,000 IOPS` ceiling—causing containerd/kubelet PLEG health checks to stall and mark the entire node `NotReady`! Sample debug logs (`1%`) and size node root volumes with dedicated IOPS headroom.
- **Cross-AZ Data Transfer Shock After Horizontal Split**: Splitting a single-node vertical monolith into 12 horizontally scaled chatty services making `8` internal `50 KB` RPC calls per user request across 3 random AZs (`66%` cross-AZ probability) adds `12,000 RPS × 8 × 50 KB × 0.66 ≈ 3.17 GB/s` (`~8,200 TB/month` = **`$82,000+/month` in pure AWS cross-AZ network charges**)! Keep co-located data in vertical memory or enable AZ-local topology routing.

### Pre-Scale Measurement Checklist: What to Profile Before Spending Money

1. **Check Buffer Cache & Working Set First**: Query `pg_statio_user_tables` / `pg_statio_user_indexes` (or Linux `sar -B` major page faults). If cache hit ratio is `<99%`, vertical RAM or a missing composite index fixes the bottleneck `10×` cheaper than horizontal nodes.
2. **Check Lock Wait vs Pure CPU**: Inspect `pg_stat_activity` `wait_event_type`. If threads wait on `Lock` or `LWLock`, adding horizontal app pods will **reduce** throughput via USL crosstalk `β`—fix lock granularity first!
3. **Check Per-Replica Memory Slope**: Run 10,000 synthetic requests against `1` isolated pod and verify RSS plateaus flat after GC before multiplying replicas.

## 🧠 Spot the Architecture Flaw

A B2B analytics company runs an API cluster in Kubernetes across **2 Availability Zones** (`us-east-1a` and `us-east-1b`):

- Peak traffic is **`9,000 RPS`**. Each pod (`4 vCPU / 8 GB RAM`) safely serves **`1,000 RPS`** at `72%` CPU.
- Every pod initializes a default HikariCP JDBC pool with **`maximumPoolSize = 25`** (note: HikariCP defaults `minimumIdle = maximumPoolSize = 25` eager sockets on startup!) connected **directly** to a vertically scaled PostgreSQL primary (`32 vCPU / 128 GB RAM`, `max_connections = 300`, with `20` slots reserved for replication/superusers → **`280` usable client connections**).
- To survive an AZ outage, the architect deploys **`18` pods total** (`9` in AZ-A, `9` in AZ-B) with Kubernetes RollingUpdate **`maxSurge: 25%`, `maxUnavailable: 0`**.

Prove mathematically why **(1) this deployment cannot even boot all 18 pods cleanly**, **(2) rolling deploys deadlock even if pools were lazy**, and **(3) a 2-AZ layout with 18 pods still fails an AZ outage during a small 15% traffic bump**—then give the exact cheaper, resilient 3-AZ design.

<details>
<summary>Check your reasoning</summary>

**Three Quantitative Architecture Failures**:

1. **Immediate Boot Failure (`450 > 280` Connections)**:
   - Because HikariCP eagerly opens `minimumIdle = maximumPoolSize = 25` sockets per pod on startup, `18 pods × 25 = 450` direct TCP connections against Postgres's **`280` usable connection limit**!
   - Pod #12 hits `300` sockets (`11 × 25 = 275`), and **Pods #12 through #18 (`7 pods!`) crash-loop permanently on startup** with `FATAL: remaining connection slots are reserved for superuser`!
2. **Rolling Deploy Overlap Deadlock**:
   - Even if pools were lazy, a RollingUpdate with `maxSurge: 25%` (`ceil(18 × 0.25) = 5` extra pods) brings **`23` simultaneous pods** online (`23 × 25 = 575` max sockets under peak load), starving readiness checks on new pods and wedging deployments mid-rollout.
3. **2-AZ Geometry Penalty (`50%` Capacity Loss on AZ Failure)**:
   - Across only **2 AZs**, losing AZ-A wipes out **50% of your fleet (`9 pods`)**, leaving `9 × 1,000 = 9,000 RPS` exact saturation capacity—meaning a routine `+15%` bump (`10,350 RPS`) pushes surviving pods past `100%` CPU!
4. **The Cheaper, Stronger 3-AZ Fix**:
   - Spread across **3 AZs with `15` pods (`5 per AZ`)** instead of 18 pods in 2 AZs: losing 1 full AZ leaves **`10 pods = 10,000 RPS`** capacity (saving 3 pods of 24/7 compute while gaining `1,000 RPS` extra AZ-loss margin!).
   - Place **2 HA PgBouncer instances (`pool_mode = transaction`, `default_pool_size = 40`)** in front of Multi-AZ PostgreSQL (`80` total DB backends max) and shrink per-pod HikariCP pools to **`10`**.

</details>
