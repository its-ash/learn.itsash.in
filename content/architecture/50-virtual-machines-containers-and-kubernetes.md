---
title: "Virtual machines, containers and Kubernetes"
description: "Choose the operational boundary your team can support."
section: "Infrastructure"
tags: ["infrastructure", "vm host", "container runtime", "application", "health probe"]
---

# Virtual machines, containers and Kubernetes

A five-engineer startup running three steady services—a stateless REST API, a background queue worker, and a managed PostgreSQL database—spends six weeks migrating from simple autoscaled virtual machines to a self-managed multi-cluster Kubernetes setup complete with a service mesh, custom operators, and distributed block storage. Three months later, feature velocity has dropped in half, nobody on the team knows how to debug `etcd` Raft quorum stalls or rotate expired control-plane PKI certificates, and a missing container memory limit allowed one runaway background report to trigger Linux kernel OOM kills that took down the customer API anyway.

At the opposite extreme, a 90-engineer B2B platform running 75 microservices across 140 hand-scripted VMs suffers 45-minute deployment freezes and 28% average server CPU utilization because dependency conflicts prevent co-locating services on the same host, while node failures require manual Bash intervention to shift traffic.

A Principal Architect treats virtual machines, containers, and orchestrators not as mandatory resume badges, but as **distinct isolation boundaries with sharp operational tax curves**. You select the boundary based on kernel security isolation, bin-packing density, cold-start latency, and—above all—the control-plane failure modes your team can confidently repair at 3:00 AM.

::request-flow{notes="Reserve resources for the operating system and node services.|Package dependencies with the application process.|Set resource requests from measured demand.|Check readiness before sending traffic to a new instance." actions="Host,Start,Probe,Start,Probe" fork="2" branch="Second process" reason="Share host resources" steps="VM host/Container runtime/Application/Health probe"}
::

::scale-bars{title="Per-node vCPU budget on one m6i.xlarge node" bars="Reservations + DaemonSets,15,0.60 of 4.00 vCPU|Steady state - 4 pods,58.8,2.0 of 3.40 vCPU|Rolling surge - 5 pods,73.5,2.5 of 3.40 vCPU|AZ outage survivors,88.2,3.0 of 3.40 vCPU"}
::

> **Quick Prediction**: If you package a stateful single-process web application into an immutable Docker container image and run it inside a Kubernetes cluster (`replicas: 1`), is the application now highly available?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No.** A container image only standardizes **packaging and process isolation**—it provides zero high availability on its own. True availability requires **multiple active replicas spread across distinct Availability Zones (`topologySpreadConstraints`)**, accurate **readiness probes** that gate load-balancer routing before startup finishes and during graceful drain, and **externalized or replicated durable state** so losing a host VM causes zero user-facing disruption.
>
> </details>

## Production Topology & Component Wiring

Understanding how incoming network packets and OS processes map onto physical hardware clarifies exactly what each infrastructure layer protects—and what it shares:

1. **Physical Host & Hardware Hypervisor (KVM / AWS Nitro) → Virtual Machine Guest OS**:
   - The hypervisor partitions physical CPU cores, RAM pages (via EPT/NPT hardware page tables), and NVMe/EBS devices across guest VMs using hardware virtualization extensions (`Intel VT-x` / `AMD-V`).
   - Every VM boots its **own isolated guest Linux kernel**, virtual NIC, and init tree. A kernel panic or kernel privilege-escalation vulnerability inside VM A cannot read memory inside VM B—making VMs (or microVMs like **AWS Firecracker** and **Kata Containers**) the non-negotiable boundary for untrusted multi-tenant code execution.

2. **Host Node Reservations (`system-reserved` + `kube-reserved` + Eviction Thresholds)**:
   - Inside each Kubernetes worker VM, the host Linux OS and cluster node agents (`kubelet`, `containerd`, `systemd-journald`, eBPF CNI dataplane) require guaranteed CPU and unswappable RAM *before* any workload pod lands on the machine.
   - Without explicit `kube-reserved` and `system-reserved` cgroup slices, bursting application pods starve `kubelet` of memory, causing the node's heartbeat to `kube-apiserver` to stall, flipping the entire VM to `NotReady`, and triggering a thundering herd of pod rescheduling across surviving nodes.

3. **Container Runtime (`containerd` → `runc` + Linux Namespaces & cgroups v2)**:
   - A standard container has **no guest kernel**: to the host VM's Linux kernel, your containerized Go or Java server is just a normal host PID wrapped in **namespaces** (`pid`, `net`, `mnt`, `ipc`, `uts`, `user`—restricting *visibility*) and **cgroups v2** (`cpu.max`, `memory.max`, `io.max`—restricting *resource consumption*) layered atop a copy-on-write union filesystem (`overlayfs`).
   - Booting a container takes `50–300 milliseconds` (forking a process) vs `15–60 seconds` to boot a full VM OS, enabling tight multi-service bin-packing on shared hosts.

4. **Kubernetes Control Plane (`kube-apiserver` → `etcd` Raft Quorum → `kube-scheduler` / Controllers)**:
   - Desired cluster state lives in a 3- or 5-node **`etcd`** Raft cluster deployed across Availability Zones on low-latency SSDs.
   - Crucially, the Kubernetes control plane sits **completely off the live user data path**: if `kube-apiserver` undergoes a 30-second upgrade restart, existing Envoy proxies, Cilium eBPF routing tables, and running application pods continue serving 100% of live user traffic; only *new* pod scheduling, autoscaling, and `EndpointSlice` mutations wait.

5. **Data-Plane Ingress & Lifecycle Probes (`ALB/NLB` → `Envoy / Ingress` → `Pod IP` + `kubelet` Probes)**:
   - Container-native load balancers (AWS ALB IP-mode, GKE NEG, or Cilium/Envoy) route traffic directly to **Pod IPs**, bypassing double-NAT `iptables` hops.
   - `kubelet` continuously executes three distinct lifecycle gates against each container:
     - **`startupProbe`**: Shields slow-booting legacy/JVM apps from premature termination during initialization.
     - **`readinessProbe`**: Controls whether the Pod IP appears in active `EndpointSlice` routing lists—removing an overloaded or shutting-down pod from live traffic **without** killing the process.
     - **`livenessProbe`**: Detects unrecoverable internal process deadlocks and restarts the container as a last resort.

## Technology Choices & Critical Parameters

Most Kubernetes production outages are not bugs in Kubernetes—they are self-inflicted misconfigurations of CPU limits, memory overcommitment, health probes, and `SIGTERM` drain races.

| Infrastructure Choice / Layer | Best Operational Fit | Critical Parameter | Recommended Setting & Behavior at Limit |
|---|---|---|---|
| **Managed Container PaaS** (Cloud Run, ECS Fargate, Fly.io) | 1–12 services, team `< 15` devs, no dedicated platform SREs | `min_instances` & Drain Timeout | Keep `min_instances >= 2` across AZs to eliminate cold starts; zero `etcd`, CNI, or node-patching burden at a `~15–25%` vCPU cloud markup. |
| **Managed Kubernetes** (EKS, GKE, AKS + Karpenter) | `15+` microservices, custom DaemonSets, GPU/spot bin-packing | `kube-reserved` + `system-reserved` + `evictionHard` | On a `16 GiB` VM, reserve `~250m` CPU, `1.5 GiB` RAM, and `memory.available < 250Mi` hard eviction so node daemons never get OOM-killed by pods. |
| **CPU Cgroup Quota** | Latency-critical web & gRPC services | `requests.cpu` vs `limits.cpu` | Set `requests.cpu` accurately from p95 load; **do NOT set tight `limits.cpu`**! Linux CFS enforces `limits.cpu` in `100ms` slices across all threads—8 threads burning `5ms` each exhaust a `400m` (`40ms`) quota in `5ms` and get **frozen for `95ms`** even on an idle host! |
| **Memory Cgroup Policy** | All production pods | `requests.memory == limits.memory` | Equal request and limit eliminates memory overcommitment. Setting `request: 256Mi, limit: 2Gi` lets the scheduler pack 30 pods onto a `16 GiB` node that violently OOM-thrash under peak traffic. |
| **Probe Separation** | `readinessProbe` vs `livenessProbe` | External Dependency Checks (`DB` / `Redis`) | **Never query Postgres, Redis, or downstream APIs inside `livenessProbe`!** Downstream blips must never trigger mass container restarts; `livenessProbe` checks local event-loop liveness only. |
| **Zero-Downtime Shutdown** | Rolling deploys & Karpenter scale-down | `lifecycle.preStop` (`sleep 5–10s`) + `terminationGracePeriodSeconds` | Pod deletion notifies `kubelet` (`SIGTERM`) and Ingress (`EndpointSlice` removal) **asynchronously in parallel**. Without a `5–10s` `preStop` delay before closing the listening socket, Envoy sends live requests to a dead port (`502 Bad Gateway`). |

## Capacity & Sizing Math

Beginners routinely calculate *"12 replicas × 0.5 vCPU and 1.0 GiB RAM = 6 vCPU and 12 GiB total, so two 4-vCPU / 8-GiB VMs are plenty."* In real production, that cluster cannot even complete a rolling deployment and collapses completely if one Availability Zone blinks! Let us run the exact **Principal Architect Node & AZ Failure Sizing Math** for **12 API replicas** (`0.5 vCPU`, `1.0 GiB RAM` each) across **3 Availability Zones**:

| Sizing Step | Calculation & Engineering Rationale | CPU Budget | RAM Budget |
|---|---|---|---|
| **1. Raw Workload Pod Demand** | `12 replicas × (0.5 vCPU, 1.0 GiB RAM)` (`requests == limits` for RAM) | `6.00 vCPU` | `12.00 GiB` |
| **2. Candidate Worker VM (`m6i.xlarge`)** | Raw cloud instance hardware per node | `4.00 vCPU / node` | `16.00 GiB / node` |
| **3. Host & Kubelet Reservations** | `system-reserved` + `kube-reserved` + `evictionHard (250Mi)` | `-0.25 vCPU / node` | `-1.60 GiB / node` |
| **4. Mandatory Node DaemonSets** | Cilium eBPF CNI + Vector Log Shipper + OTel Agent + Node Exporter | `-0.35 vCPU / node` | `-0.90 GiB / node` |
| **Net Pod-Schedulable per `m6i.xlarge`** | `4.00 - 0.60 vCPU` and `16.00 - 2.50 GiB` usable for business pods | **`3.40 vCPU / node`** | **`13.50 GiB / node`** |
| **Max API Pods Packed per Node** | `min(floor(3.40 / 0.5), floor(13.50 / 1.0)) = min(6, 13)` | **`6 pods / node` (`3.0 vCPU`)** | **`6.0 GiB` used** |

**Evaluating Fleet Resilience Across 3 AZs (`3 × m6i.xlarge` = `12 raw vCPU`, `48 GiB raw RAM`)**:
1. **Steady-State Distribution (`topologySpreadConstraints` across `az-a`, `az-b`, `az-c`)**:
   - `4 pods` per node × `3 nodes` = **12 active replicas** (`2.0 / 3.40 = 58.8%` net schedulable CPU used per node).
2. **Rolling Deployment (`maxSurge: 25%` = `+3` canary/new pods = `15 pods` live simultaneously)**:
   - `5 pods` per node × `3 nodes` = **15 pods** (`2.5 / 3.40 = 73.5%` net schedulable CPU) → all 3 surge pods schedule **instantaneously in `0 seconds`** without waiting for slow cloud VM boot!
3. **Full Availability Zone Outage (`az-a` dies, losing 1 entire `m6i.xlarge` VM and 4 pods)**:
   - Kubernetes immediately schedules the 4 lost pods onto surviving `az-b` and `az-c` (`6 pods + 6 pods =` **12 full replicas**, consuming `3.0 / 3.40 vCPU` per surviving node) in **`<3 seconds`**—zero drop in serving capacity while Karpenter/Cluster Autoscaler provisions a fresh `m6i.xlarge` in `az-c` over the next `55 seconds`!
4. **Unit-Economics Lesson**:
   - On a tiny 3-node cluster, `6.0 vCPU` of app workload requires `12.0 vCPU` of raw EC2 instances (**`50%` fleet ratio**) once OS reservations, DaemonSets, and `N+1` AZ failover headroom are priced honestly. On a 30-node cluster (`120 raw vCPU`), `N+1` spare headroom shrinks from `33%` to `<7%`, raising effective bin-packing efficiency past **`76%`**—explaining why Kubernetes saves money at medium/large scale and wastes money on 2-service hobby deployments!

## Failure Modes: What Happens When You Skip This

1. **The Liveness Probe Death Spiral (Self-Inflicted Total Outage)**:
   - *Trigger*: An engineer wires `/health` to run `SELECT 1` on PostgreSQL and attaches `/health` to **both** `readinessProbe` and `livenessProbe` (`periodSeconds: 5, failureThreshold: 3`).

   - *Exact Cascade*: Primary Postgres takes a routine 17-second multi-AZ failover pause. At second 15, **all 40 API pods fail `livenessProbe` at the exact same instant**, causing `kubelet` to `SIGKILL` and restart all 40 containers simultaneously! When Postgres recovers 2 seconds later, 40 cold processes simultaneously boot runtimes, compile JIT bytecode, saturate CPU at 100%, open 600 fresh TLS database handshakes, time out `/health` during boot because `startupProbe` wasn't configured, and get killed by `livenessProbe` *again*—turning a 17-second DB blip into a 50-minute total blackout!

   - *Architectural Fix*: Keep `livenessProbe` (`/livez`) strictly local (verifies HTTP loop is responsive, zero external network calls!), configure `startupProbe` generously (`failureThreshold: 30, periodSeconds: 2`), and reserve downstream dependency gating for `readinessProbe` (`/readyz`) with circuit-breaker hysteresis.

2. **Linux CFS Multi-Threaded CPU Throttling (`100ms` Latency Spikes on Idle Hosts)**:
   - *Trigger*: A 16-core node runs a Go or Java service averaging `150m` CPU, so the team sets `requests.cpu: 200m, limits.cpu: 400m`.

   - *Exact Cascade*: Linux's Completely Fair Scheduler translates `limits.cpu: 400m` into `40 ms` of wall-clock CPU quota across **all container threads combined** every `100 ms` window (`cpu.max = 40000 100000`). When 8 concurrent requests arrive together and run across 8 worker threads for just `5 ms` each (`8 × 5 ms = 40 ms`), the container exhausts its entire quota at millisecond `5`—and the Linux kernel **halts every thread in the container for the remaining `95 ms`** while 14 physical cores on the VM sit completely idle! `p99` latency jumps from `8 ms` to `103 ms`.

   - *Architectural Fix*: Omit `limits.cpu` on latency-sensitive multi-threaded workloads (relying on accurate `requests.cpu` CFS weight shares so pods borrow idle host cycles freely and fall back smoothly to their guaranteed `requests.cpu` share only when the host is genuinely 100% contested).

3. **Parallel `SIGTERM` vs `EndpointSlice` Removal Race (`502` Errors on Every Deploy)**:
   - *Trigger*: Every rolling deployment drops `0.3%–1.0%` of live requests with `502 Bad Gateway` / `ECONNRESET`, even though the application handles `SIGTERM` and drains in-flight requests cleanly.

   - *Exact Cascade*: When `Deployment` terminates an old pod, `kube-apiserver` updates pod status to `Terminating`. Two distributed loops react **concurrently without coordination**: local `kubelet` immediately delivers `SIGTERM` to PID 1 (closing the TCP listening socket in `<10 ms`), while across the network the Ingress/Envoy controller watches `EndpointSlice`, recomputes upstream pools, and reloads worker threads (`400–2,000 ms` propagation delay). Throughout that 2-second window, Envoy keeps routing brand-new customer requests to a closed socket!

   - *Architectural Fix*: Add `lifecycle.preStop: { exec: { command: ["sh", "-c", "sleep 8"] } }` (or keep accepting connections for `8s` after marking `/readyz` as `503` while draining active requests for `25s` inside `terminationGracePeriodSeconds: 40`).

4. **Shared-Kernel Container Escape / Noisy-Neighbor I/O Starvation**:
   - *Trigger*: A platform runs untrusted customer webhook plugins (or an unthrottled heavy disk-sorting batch container) as `root` inside standard `runc` containers sharing worker nodes with core checkout APIs.

   - *Exact Cascade*: Either a Linux kernel netfilter/io_uring CVE grants root container escape to host node secrets (`kubelet` credentials), or the batch job saturates the VM's shared `3,000 IOPS` EBS root volume writeback queue, stalling page faults and TLS cert reads for every sibling container on the host.

   - *Architectural Fix*: Isolate untrusted workloads inside hardware-virtualized sandboxes (**Firecracker microVMs / gVisor / Kata**) on dedicated node pools (`taints` + `tolerations`), drop all Linux capabilities (`runAsNonRoot: true`, `readOnlyRootFilesystem: true`), and enforce cgroup v2 `io.max` / `ephemeral-storage` limits.

## Operational Readiness Checklist & Related Chapters

Before running production customer traffic on any container or Kubernetes cluster, validate four operational invariants:
- **Zero-Drop Rolling Deploy Under Load**:
  - Run a `2,000 RPS` load test (`hey` / `k6`) across a full rolling restart; HTTP `502`/`503` count must equal **exact `0`** (`preStop` + `readinessProbe` + `SIGTERM` drain verified).
- **Single-AZ Node Kill Drill**:
  - Terminate an entire worker VM abruptly in staging/gameday; surviving AZ nodes must absorb 100% of rescheduled pods without triggering `SystemOOM` or `Pending` CPU starvation.
- **No CFS Throttling on Idle Nodes**:
  - Verify `rate(container_cpu_cfs_throttled_periods_total[5m]) / rate(container_cpu_cfs_periods_total[5m]) < 0.02` across all latency-sensitive APIs.
- **Related Architecture Guides**:
  - Connect runtime boundaries with [Autoscaling and warm capacity](/architecture/19-autoscaling-and-warm-capacity), [Failover and health checks](/architecture/42-failover-and-health-checks), [Canary and blue-green releases](/architecture/52-canary-and-blue-green-releases), and [Tenant isolation](/architecture/61-tenant-isolation).

### Isolation & Operational Trade-off Matrix

Before defaulting to a full Kubernetes platform, evaluate the concrete isolation, startup, density, and staffing trade-offs across the four primary compute models:

| Compute Boundary | Kernel Isolation | Cold-Start Time | Bin-Packing Efficiency | Operational Staffing Floor |
|---|---|---|---|---|
| **Dedicated Cloud VMs (`ASG + systemd`)** | Hardware Hypervisor (Dedicated Kernel) | `25–60 seconds` | Low (`20–35%` avg CPU) | `0` platform specialists (standard DevOps) |
| **MicroVM Serverless (`Cloud Run / Fargate / Firecracker`)** | Hardware MicroVM per Task/Pod | `150 ms – 4 seconds` | Managed by Cloud Provider | `0` platform specialists (pay-per-vCPU-sec) |
| **Managed K8s (`EKS / GKE + containerd`)** | Shared Host Kernel (`runc` namespaces) | `100–500 ms` (cached image) | High (`60–75%` fleet CPU) | `1–2` dedicated Platform/Infra Engineers |
| **Managed K8s + Sandboxed Pods (`Kata / gVisor`)** | Lightweight Guest Kernel / Syscall Proxy | `300 ms – 1.2 seconds` | Medium-High (`50–65%` CPU) | `2+` dedicated Platform/Security Engineers |

## 💡 Tips & Tricks

- **Operations**: Climb the complexity ladder deliberately! Run **Managed Containers (Cloud Run / ECS Fargate)** when your company has `<15` engineers and `<10` services; graduate to **Managed Kubernetes (EKS/GKE + Karpenter)** when heterogeneous compute, multi-service density, sidecars, or stateful operators justify a dedicated platform owner; reserve **Self-Hosted Bare-Metal Kubernetes** exclusively for massive steady-state scale where cloud compute savings exceed **$500k+/year** in 24/7 SRE staffing.

- **Sizing**: Keep production container images under **`30–80 MB`** (distroless / static binaries, multi-stage builds without compilers or shells) and pin deployments by `@sha256:...` digest. Pulling a `1.4 GB` Python/Ubuntu image across 25 autoscaled nodes during a flash traffic surge pulls `35 GB` through your NAT Gateway, stalling pod readiness by `45+ seconds` right when capacity is critical!

- **Reliability**: Always launch your server binary using exec-form entrypoints (making your application PID 1—or wrapped in `tini` / `dumb-init`), **never** via `/bin/sh -c`. Standard `/bin/sh` running as PID 1 does **not** forward `SIGTERM` to child processes, causing every pod shutdown to ignore graceful drain and get violently terminated by `SIGKILL` 30 seconds later!

- **Availability**: Pair `topologySpreadConstraints` (`maxSkew: 1`, `topologyKey: topology.kubernetes.io/zone`) with a **`PodDisruptionBudget` (`maxUnavailable: 1` or `minAvailable: 80%`)**. Without a PDB, node drains or automated cluster upgrades can evict all replicas simultaneously during peak business hours.

- **Cost**: Mix `70%` **Spot / Preemptible worker VMs** with `30%` On-Demand baseline nodes for stateless microservices using **Karpenter** multi-instance-family diversification (`m6i`, `m6a`, `m7i`, `c6i`). Because Karpenter intercepts AWS 2-minute Spot interruption notices and cordons/replaces nodes proactively while your `preStop` hook drains traffic cleanly, you cut compute bills by `55–65%` with zero user-visible errors.

## ⚠️ Edge Cases & Gotchas

- **Memory Overhead**: Linux cgroups v2 charge **both anonymous process heap AND buffered file page cache** against `limits.memory`! While clean page-cache pages reclaim under pressure, heavy local disk writes generating dirty writeback pages faster than EBS flushes them can push cgroup memory to `100%` and trigger an unexpected **`OOMKilled` (`exit 137`)** on an app whose heap profiler shows only `300 MiB` used.

- **Disk Eviction Trap**: Writing unrotated debug files or temporary uploads to `/tmp` inside a container consumes the host VM's root filesystem (`overlayfs`). Always mount temporary scratch space as `emptyDir: { sizeLimit: 512Mi }` and declare `resources.limits.ephemeral-storage`, or one runaway pod will trigger `kubelet` `DiskPressure` eviction of innocent neighbor pods on the same VM!

- **DNS Amplification (`ndots:5`)**: Default pod `/etc/resolv.conf` sets `options ndots:5`. Resolving `api.stripe.com` (only 2 dots `< 5`) forces `libc` to query **`api.stripe.com.<ns>.svc.cluster.local`**, **`api.stripe.com.svc.cluster.local`**, etc. (**8 wasted UDP queries across A + AAAA records!**) before resolving external DNS—hammering `CoreDNS` and overflowing Linux `nf_conntrack` tables under high outbound RPS. Set `ndots: "2"` in `dnsConfig` or deploy **NodeLocal DNSCache**!

- **Failover Trap**: Standard cloud block volumes (`AWS EBS gp3`, `GCP PD-Standard`) are **strictly zonal**. If a single-replica Postgres or Redis StatefulSet pod running in `us-east-1a` loses its AZ, a replacement pod **cannot mount that EBS volume in `us-east-1b`**—it hangs forever in `ContainerCreating (VolumeNodeAffinity conflict)`! True HA state requires application-level multi-AZ replication (Patroni/RDS Multi-AZ, Redis Cluster, or regional storage).

- **IP Exhaustion in Cloud VPCs**: In AWS EKS (`aws-vpc-cni`), every pod gets a real VPC subnet IP address by default—a `/24` subnet (`251` usable IPs) runs dry after just 8 medium worker nodes! Size dedicated pod subnets as **`/18` or `/19` CIDRs** (`8,192–16,384` IPs) per AZ or run Cilium ENI/Overlay routing before scaling past 50 nodes.

## 🧠 Spot the Architecture Flaw

An e-commerce team runs **18 stateless checkout pods** on a 3-node Kubernetes cluster (one **`c6i.2xlarge`: 8 vCPU, 16 GiB RAM** per AZ in `us-east-1a`, `1b`, and `1c`).
- Each node has **`7.2 vCPU` and `13.8 GiB` net pod-schedulable capacity** after `kube-reserved` and DaemonSets.
- To *"keep scheduling flexible while allowing flash-sale bursts,"* the team configures every checkout pod with:
  - `requests.cpu: 250m` (no CPU limit)
  - **`requests.memory: 256Mi`**, **`limits.memory: 2Gi`**
- Under normal afternoon load, 6 pods run on each node using `300m` CPU and `950 MiB` RAM each (`6 × 950 MiB = 5.7 GiB` per node; monitoring shows a comfortable `41%` node memory utilization).
- During a prime-time flash sale, `us-east-1a` suffers a power event and drops offline, while flash-sale concurrency raises per-pod resident memory from `950 MiB` to **`1.55 GiB`**.

Prove with exact numbers what happens across the two surviving nodes over the next 20 seconds, and state the two architectural fixes.

<details>
<summary>Check your reasoning</summary>

**The Exact Math & OOM Death Spiral**:
1. **Scheduler Blindness to Actual RAM**: `kube-scheduler` places pods strictly by **`requests.memory` (`256 MiB`)**, completely ignoring actual runtime RSS (`1.55 GiB`) and `limits.memory` (`2 GiB`)!
2. When `us-east-1a` fails, its 6 lost pods reschedule onto surviving nodes `1b` and `1c` (`9 pods` per surviving node). To the scheduler, `9 pods × 256 MiB = 2.30 GiB requested <= 13.8 GiB schedulable`, so all 18 pods schedule instantly (`9` on `1b`, `9` on `1c`).
3. **Physical Hardware Reality**: Under the flash sale, actual physical memory demand on Node `1b` hits **`9 pods × 1.55 GiB = 13.95 GiB`**, breaching the node's **`13.8 GiB`** net schedulable ceiling (and `16 GiB` physical RAM once OS + DaemonSets are included)!
4. Because every pod sits in the overcommitted **`Burstable` QoS class** (`1.55 GiB` used vs `256 MiB` requested = `+1.3 GiB` over-request score), the Linux kernel OOM killer and `kubelet` hard-eviction loop violently `SIGKILL` 2–3 checkout pods mid-payment on **both** surviving nodes—and immediately attempt to reschedule replacements right back onto the same two overloaded nodes in an endless crash-loop blackout!

**The Two Fixes**:
1. **Eliminate Memory Overcommitment (`requests.memory == limits.memory: 1.8Gi`)**: Set memory requests equal to measured flash-sale peak (`1.55 GiB` + `~15%` GC headroom = `1.8 GiB`) so `kube-scheduler` mathematically prevents over-packing any host VM.
2. **Provision True `N+1` AZ Failover RAM**: `18 pods × 1.8 GiB = 32.4 GiB` workload RAM must fit onto **2 surviving AZs** (`>= 16.2 GiB` net schedulable RAM per AZ). Replace `3 × c6i.2xlarge (16 GiB)` with **`3 × m6i.2xlarge (8 vCPU, 32 GiB RAM)`** (`~28.5 GiB` net schedulable per node → `57 GiB` surviving capacity across 2 AZs) paired with Karpenter auto-replacement!

</details>
