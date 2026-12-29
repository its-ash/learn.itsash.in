---
title: "GitHub Spokes and repository resilience"
description: "Keep repository replicas usable during repair."
section: "Case studies"
tags: ["case studies", "git push", "repository owner", "replica set", "read routing"]
---

# GitHub Spokes and repository resilience

Hosting hundreds of millions of Git repositories looks deceptively like blob storage until you examine what `git push` and `git clone` actually execute on disk. A repository like the Linux kernel, Chromium, or an enterprise monorepo is not one opaque file—it is a content-addressed Directed Acyclic Graph (DAG) of millions of compressed commits, trees, and blobs packed into multi-gigabyte `.pack` and `.idx` files paired with tiny mutable branch and tag pointers (`refs/heads/main`, `refs/tags/v4.2`).

Every `git fetch` or `git clone` spawns CPU- and memory-intensive `git-upload-pack` processes that memory-map local packfiles, walk commit reachability graphs, and compute delta streams on the fly. Meanwhile, every `git push` demands strict linearizable Compare-And-Swap semantics on branch references: if `refs/heads/main` moved from `a1b2c3` to `d4e5f6` half a second ago, a competing non-fast-forward push expecting `a1b2c3` **must** be rejected deterministically.

Early Git hosting setups placed repositories on shared NFS/SAN storage appliances or active-passive block-replicated pairs (`DRBD`). At hyperscale, both architectures collapse:
- **NFS Metadata Lock Contention**: Millions of POSIX `stat()`, `open()`, and `flock()` `.lock` calls across deep `.git/` directory trees saturate remote NFS metadata controllers, turning 2-second CI fetches into 90-second stalls.
- **Single-Host Failover & Half-Written Pack Corruption**: If a primary server crashes mid-push or replicates asynchronously via `rsync` without Git object-graph awareness, `refs/heads/main` can replicate *before* its underlying packfile objects finish flushing—causing every CI runner across the company to fail immediately with `fatal: bad object`!

A Principal Architect designs distributed Git storage—pioneered by **GitHub Spokes (formerly DGit)**—around **application-level quorum replication across bare-metal local-NVMe servers, strict objects-before-references visibility invariants, epoch-fenced write coordinators, checksum-gated read routing, and bandwidth-capped background healing**.

[Read the published GitHub engineering account](https://github.blog/engineering/infrastructure/building-resilience-in-spokes/)

### Quick Thought Experiment

Suppose every repository in your Spokes cluster is replicated synchronously across **3 independent NVMe storage servers** in 3 separate racks (`R = 3`), with cryptographic ref-checksum verification after every push. Does maintaining 3 synchronous healthy copies protect an organization if a leaked CI token runs `git push --force` overwriting `main` or calls `DELETE /repos/org/monorepo`?

<details>
<summary>Check your reasoning</summary>

**Not at all.** Synchronous quorum replication provides **hardware and network fault tolerance (High Availability)**, not **logical data recovery**. An authenticated `git push --force` or repository deletion is a valid protocol command that Spokes faithfully replicates across all 3 servers in under 80 milliseconds! Surviving logical destruction or compromised tokens requires **append-only server-side ref audit logs (`old_oid → new_oid` with actor context)**, a **delayed object-pruning grace window (`14–30 days` before `git prune` physically unlinks unreachable pack objects)**, and **immutable air-gapped snapshot backups (`WORM` Object Lock)** in a separate security boundary.

</details>

::request-flow{notes="Identify the repository and expected prior reference.|Serialize competing updates through the current authority.|Transfer the objects before publishing references to them.|Exclude incomplete copies until their references resolve." actions="Submit,Replicate,Route,Repair" fork="2" branch="Repair queue" reason="Replace missing copies" steps="Git push/Repository owner/Replica set/Read routing"}
::

::mask-matrix{title="Ch80 replica states against quorum and readers" columns="Write quorum, Clone reads, Repair load" rows="All 3 checksums match,good;full headroom|One node flips to REPAIRING,good;readers hit A and B|Quorum still needs 2 of 3,good;repairs run in background"}
::

## Production Topology & Component Wiring

### 1. Git Protocol Edge Router
**Path**: Developer SSH / CI HTTPS Client → `babeld` Git Edge Proxy → Spokes Routing Table (Vitess/MySQL + Redis Cache).

- Developers running `git push` over SSH and CI fleets running `git fetch` over HTTPS terminate at stateless `babeld` protocol proxies.
- `babeld` authenticates credentials and queries the Spokes routing table for the repository's `network_id` (a root repository plus all its forks, which share one common `network.git` object pool via Git `alternates` so 40,000 public forks of a 5 GB repository do not consume 200 TB of duplicate packfiles!).
- Read requests (`git-upload-pack`) load-balance evenly across any of the **3 assigned bare-metal storage replicas** currently marked `ONLINE_READABLE`. Write requests (`git-receive-pack`) route to a **Write Coordinator** holding an active epoch lease for that repository.

### 2. Quarantined Three-Phase Quorum Push
**Path**: Write Coordinator → 3 Bare-Metal Local-NVMe Storage Hosts Across Independent Racks / AZs.

- Spokes replicates at the **Git semantic transaction boundary** (`R = 3` replicas, synchronous write quorum `W >= 2`, with immediate incremental repair for a degraded third host):
  - **Phase 1 — Isolated Object Quarantine & Integrity Check**: Incoming packfile bytes stream into a temporary quarantine directory (`objects/incoming-XXXXXX`) on all participating replicas. Each replica executes `git index-pack --strict` (verifying every SHA-1/SHA-256 digest and delta chain) while pre-receive hooks run against the isolated quarantine view—guaranteeing rejected pushes **never** pollute the live repository object store.
  - **Phase 2 — Durable Object Promotion & Fenced Ref Lock**: The coordinator acquires an epoch-fenced Compare-And-Swap reservation on `(repo_id, ref_name, expected_old_oid)` in Spokes metadata. Replicas `fsync()` the validated `.pack` and `.idx` files and hard-link/rename them into live `objects/pack/` **before** any reference pointer is touched.
  - **Phase 3 — Atomic Reference Publication & Checksum Advance**: Only after a quorum of replicas confirm durable object presence do they atomically advance `refs/heads/main` to `new_oid` and compute a deterministic **repository ref-state checksum** (a hash over all sorted ref names and target commit OIDs).

### 3. Checksum-Gated Read Routing
**Path**: Spokes Metadata Verifier → `babeld` & Internal Web/API Read Routers.

- A storage replica remains marked `ONLINE_READABLE` **if and only if** its computed local ref-state checksum matches the authoritative repository checksum recorded in Spokes metadata.
- If Storage Node C suffers a packet drop during Phase 2, Nodes A and B commit the quorum push cleanly while Node C's mismatched checksum instantaneously flips its status to `REPAIRING`. All `git clone` and web UI readers seamlessly hit Nodes A and B—**zero `fatal: bad object` errors and zero push downtime**.

### 4. Bandwidth-Capped Background Healing & Pack Maintenance
**Path**: `spokes-repair` Control Plane + Incremental `multi-pack-index` (`MIDX`) Scheduler.

- Background daemons continuously reconcile replica checksums and server capacity:
  - **Incremental Catch-Up**: A replica lagging by two pushes executes a targeted internal `git fetch` delta transfer from an in-sync peer in `< 1 second` and re-enters read routing once checksums match.
  - **Full Host Evacuation**: When a 38 TB NVMe server suffers hardware death, the repair scheduler allocates distinct replacement peers across surviving racks (using non-overlapping scattered placement) and streams missing repository networks under strict **per-host token-bucket bandwidth and IOPS caps** so live customer CI fetches on donor hosts never stall.

### 5. Hot-Repository Load Shedding & Zero-Downtime Rebalancing
**Path**: Spokes Telemetry Collector → Dynamic Replica Evacuation & CDN Bundle Cache.

- Repositories exhibit extreme Pareto skew: 99% of personal repositories receive fewer than ten fetches per week, whereas one viral open-source release or 10,000-engineer corporate monorepo can suddenly generate 8,000 concurrent `git fetch` streams.
- Whenever a storage host's CPU utilization or disk read latency crosses its SLO watermark due to two co-located hot monorepos lighting up simultaneously, Spokes performs a **zero-downtime live replica migration**: it seeds a 4th copy on an under-utilized host in the same AZ, catches up incremental pushes via Phase 1–3 quorum participation, switches read routing to the new host once ref checksums align, and retires the overloaded replica cleanly.

## Technology Choices & Critical Parameters

| Subsystem / Role | Production Technology | Alternatives Considered | Critical Operational Parameters & Limits |
| :--- | :--- | :--- | :--- |
| **Replica Storage Engine** | **Bare-Metal Local NVMe (`ext4` / `XFS`, `noatime`) + Page Cache `mmap`** | Shared NFSv4 Filers, CephFS, SAN Block LUNs | Zero network-filesystem POSIX `.lock` latency; `git-upload-pack` memory-maps multi-GB `.pack`, `.idx`, and `.bitmap` files directly at local PCIe speeds (`> 3.5 GB/s`). |
| **Quorum & Split-Brain Guard** | **3-Way Semantic Git Quorum (`W >= 2`) + Monotonic Coordinator Epoch Leases** | Async cron `rsync`, active-passive DRBD block mirror | **Mandatory `fsync(objects)` before `rename(ref.lock)`**; storage hosts persist `min_lease_epoch` per repo and reject stale RPCs from GC-paused zombie coordinators. |
| **Clone Graph Acceleration** | **Git `multi-pack-index` (`MIDX`) + Reachability `.bitmap` Indexes** | Full `git gc --aggressive` on pushes, raw commit-graph walks | Background incremental `git multi-pack-index write --bitmap` shrinks full-clone object enumeration on a 2M-commit monorepo from `14 seconds` of 100% CPU down to `< 20 ms` of bitwise `OR` operations. |
| **Fork Network Sharing** | **Shared `network.git` Object Pool (`objects/info/alternates`)** | Full physical copy per fork | `50,000` forks of a `4 GB` repo occupy `~4.2 GB` instead of `200 TB`; object pruning must mark reachability across **every** fork's ref namespace + quarantine directories with a `14-day` grace expiry. |
| **Repair Traffic Shaping** | **Token-Bucket NIC Shaper + Linux `cgroup v2` CPU/IO Priorities** | Unthrottled parallel `rsync` / `git clone` rebuilds | Donor repair egress capped at `≤ 100–150 MB/s` (`~10–15%` of 10/25 Gbps NIC); live customer `git-upload-pack` / `git-receive-pack` runs in prioritized cgroups above repair and `git maintenance`. |

## Capacity & Sizing Math

Let's size a Spokes storage cell managing **10 million repositories** (`250 TB` logical unique Git pack data after fork-network deduplication), serving **1,500 `git push` writes/s** and **25,000 `git fetch / clone` reads/s** at peak:

| Storage / Compute Dimension | Capacity Formula | Raw / Single-Node Figure | Provisioned Cell Target & Headroom |
| :--- | :--- | :--- | :--- |
| **Replicated NVMe Disk** | `(250 TB × 3 replicas) / 0.55 max fill` | `750 TB` live → `1,364 TB` physical | **36 Bare-Metal Hosts (`38 TB NVMe` each = `1,368 TB`)** across 3 AZs |
| **600 GB Monorepo vs. Host Heal** | `600 GB / 100 MB/s` vs. `20.8 TB / (24 × 100 MB/s)` | `100 min` single stream; `57.8h` if mirrored | **~2.4 Hours full `20.8 TB` server rebuild** via 24-peer scatter (`< 4%` NIC tax) |
| **CI Fetch / Clone Egress** | `25,000 reads/s × 2.4 MB` weighted pack size | `60 GB/s` (`480 Gbps` cluster, `13.3 Gbps/host`) | **`25 Gbps` NICs per host** + S3/CDN `bundle-uri` offloading 70%+ cold bytes |
| **`.idx` & `.bitmap` Page Cache** | `20.8 TB × 3.5% index ratio × 20% active hot set` | `~146 GB` hot index working set per host | **`256 GB RAM` per host** (`0` random disk seeks during commit-graph walks) |

1. **Physical NVMe Capacity (Including Repack Scratch & Evacuation Headroom)**
   - Live replicated pack footprint: `250 TB logical × 3 replicas = 750 TB`.
   - Because `git repack` / `git maintenance` builds a consolidated multi-gigabyte `.pack` file side-by-side on disk *before* unlinking obsolete fragmented packfiles (`~30%` scratch margin) and single-server failures require `~15%` evacuation slack, steady-state disk occupancy must not exceed **`55%`**.
   - Total physical NVMe required: `750 TB / 0.55 = 1,364 TB`.
   - Deploying **36 bare-metal storage servers** (`12 hosts per AZ × 3 AZs`, each equipped with `38 TB` usable NVMe, `256 GB RAM`, and `25 Gbps` NICs = `1,368 TB` raw capacity) places `~20.8 TB` of live replica data on each host.

2. **Single-Monorepo vs. Full-Server Rebuild Duration**
   - Copying one massive `600 GB` monorepo network from a **single** donor server safely capped at `100 MB/s` (so live CI clones on that donor stay fast) takes `600,000 MB / 100 MB/s = 6,000 seconds` (**100 minutes**) before `fsck` and bitmap verification!
   - If you made the mistake of mirroring all `20.8 TB` of Server 1 onto a single buddy Server 2, re-replicating `20.8 TB` at `100 MB/s` would take **`57.8 hours`** of degraded 2-copy exposure!
   - By **scattering** Server 1's repository replicas randomly across **all 24 cross-AZ peers** (`24 donors × 100 MB/s = 2.4 GB/s` parallel cluster repair throughput), rebuilding the entire lost `20.8 TB` server finishes in `20,800,000 MB / 2,400 MB/s = 8,667 seconds` (**~2.4 hours**) while taxing each donor's 25 Gbps NIC by less than `4%`.

3. **Peak CI Fetch / Clone Network Egress**
   - Blending `300 KB` incremental CI fetches with periodic `600 MB` clean runner clones yields a weighted mean transfer of `2.4 MB/request`.
   - Peak cluster read egress: `25,000 fetches/s × 2.4 MB = 60 GB/s` (**480 Gbps** aggregate), or `13.3 Gbps` (`53%` of a `25 Gbps` NIC) per storage server—dropped by a further 70%+ when multi-gigabyte base clones offload to CDN-backed Git **Bundle URIs**.

4. **Hot `.idx` & `.bitmap` Page-Cache RAM**
   - Pack `.idx` indexes and `.bitmap` reachability files equal roughly `3.5%` of `.pack` bytes (`20.8 TB × 0.035 ≈ 728 GB` per host total, with the active 20% daily working set = `~146 GB`).
   - Provisioning **`256 GB RAM` per host** pins 100% of hot `.idx` and `.bitmap` metadata in Linux page cache so graph negotiation executes with zero random disk reads.

## Failure Modes: What Happens When You Skip This

### 1. Ref-Before-Object Replication Race (`fatal: bad object` Outage)
- **Trigger**: A custom replication script runs `rsync` alphabetically across `.git/` (copying `HEAD` and `packed-refs` *before* `objects/pack/` finishes) or updates `refs/heads/main` without `fsync()`-ing the newly written `.pack` and `.idx` files first.
- **Exact Cascade**: Readers routed to the replica during transfer—or after a kernel panic/power reset—resolve `refs/heads/main` to commit `8f92e1...` whose objects are missing on disk. Every CI job across the company fails hard with `fatal: bad object 8f92e1`, and automated peer `git fetch` repairs abort with broken reachability graphs.
- **Architectural Fix**: Strictly enforce **Quarantine → `index-pack --strict` → `fsync(.pack + .idx)` → `fsync(objects/pack dir)` → atomic `rename(ref.lock)`** ordering, and exclude any replica from read routing until its post-commit ref checksum matches the quorum record.

### 2. Unthrottled Repair Storm After Transient Top-of-Rack Switch Reboot
- **Trigger**: A 3-minute Top-of-Rack switch maintenance reboot disconnects 6 storage hosts (`125 TB` of replicas), and an eager repair controller immediately kicks off emergency 125 TB full re-replication at uncapped disk speed across the surviving 30 hosts.
- **Exact Cascade**: Unbounded repair `git-upload-pack` reads and writes consume 100% of NVMe IOPS and 25 Gbps NICs on the 30 surviving servers; live customer `git push` quorum calls time out (`> 10s`), causing health checks to mark *healthy overloaded servers* dead—queuing *even more* repair jobs until the entire cell collapses!
- **Architectural Fix**: Separate transient disconnects from permanent hardware loss via a **`10–15 minute` full-evacuation damping timer** (performing instant incremental `git fetch` delta catch-up when the rack returns), enforce a global concurrent-evacuation semaphore, and cap per-host repair egress at `100–150 MB/s` in low-priority I/O cgroups.

### 3. 2,000-Pod CI Monorepo Clone Stampede Without Fresh `.bitmap` Indexes
- **Trigger**: Merging a release commit triggers 2,000 Kubernetes CI pods simultaneously executing full `git clone` against a 15 GB monorepo whose `.bitmap` reachability file fell behind hundreds of rapid pushes.
- **Exact Cascade**: All 3 replicas hosting that monorepo spawn 600+ `git-upload-pack` processes, each burning 100% of a CPU core and `1.5 GB RAM` walking 3 million commit objects from scratch—driving host load averages past 600, triggering the Linux OOM killer, and starving 9,000 unrelated customer repositories co-located on those three servers!
- **Architectural Fix**: Enforce per-repository `git-upload-pack` concurrency semaphores + stream coalescing (`pack-objects` hook caching), serve base clones via **Git `bundle-uri`** from S3/CDN so storage servers only compute tiny incremental tops, maintain incremental `MIDX` bitmaps continuously, and isolate noisy-neighbor monorepos onto dedicated Spokes pools.

### 4. Split-Brain Coordinator Overwriting Commits After Runtime Pause
- **Trigger**: Write Coordinator Pod 1 stalls for 7 seconds right after validating pre-receive hooks on Push A (`old_oid = X → new_oid = Y`). Its lease expires; Coordinator Pod 2 acquires the lease and commits Push B (`old_oid = X → new_oid = Z`). Pod 1 wakes up and dispatches Phase 3 (`set main = Y`) to the storage replicas.
- **Exact Cascade**: Without storage-enforced fencing tokens and atomic CAS on the replica itself, Pod 1 silently clobbers Push B's committed ref `Z` with `Y`, erasing Developer B's acknowledged push!
- **Architectural Fix**: Pass both `expected_old_oid` **and** a monotonically increasing `lease_epoch` on every Phase 2/3 storage RPC; replicas persist `min_accepted_epoch` per repository and reject stale epochs unconditionally.

## 💡 Tips & Tricks

- **Scattered Placement**: **Never use fixed buddy triples (copysets = 1)** where Hosts 1, 2, and 3 share the exact same 4,000 repositories. Scatter each host's replica partnerships evenly across 24+ cross-AZ peers so healing a dead 20 TB server runs 24× faster in parallel without saturating a single donor.
- **CI Offload**: Standardize CI runners on **blobless partial clones (`git clone --filter=blob:none`)** plus server-advertised **`bundle-uri`** CDN snapshots. Blobless clones pull commit/tree history plus only current checkout files, shrinking a 20 GB monorepo CI clone under `400 MB` and cutting Git server CPU by 85%.
- **Non-Blocking Repacking**: Replace blocking nightly `git gc --aggressive` runs with **incremental geometric `git maintenance`** (`multi-pack-index write --bitmap`). Geometric repacking merges small recent packfiles without rewriting a 50 GB base packfile from scratch or evicting hot OS page caches.
- **Dark-Replica Auditing**: Continuously sample cold repositories in the background running `git fsck --connectivity-only` and ref-checksum cross-verification so silent NVMe sector bit-rot is quarantined and healed from healthy peers long before two replicas fail simultaneously.
- **Cost & Storage Tiering**: Enforce **Git LFS (Large File Storage)** guardrails rejecting raw binary blobs larger than `50–100 MB` in pre-receive hooks. Storing 500 MB game textures or ML weights directly inside Git packfiles bloats delta compression memory and permanently consumes 3× bare-metal NVMe across every replica instead of cheap object storage!

### Replica Health & Routing State Transitions

| Replica State | Checksum vs. Quorum Metadata | Read Traffic (`git fetch/clone`) | Write Quorum Participation | Automated Healing Action |
| :--- | :--- | :--- | :--- | :--- |
| **`ONLINE_READABLE`** | Exact match (`SHA-256(refs)`) | **Eligible** (`1/3` load share) | Active voter (`R = 3`) | Periodic background dark-replica `fsck` & `MIDX` maintenance |
| **`DRIFTED_INCREMENTAL`** | Behind by `1..N` recent pushes | **Excluded immediately** | Excluded or catch-up follower | Fast internal delta `git fetch` from healthy peer (`< 1s`), re-verify checksum |
| **`HOST_UNREACHABLE (< 15m)`** | Heartbeat lost | **Excluded immediately** | Surviving `2/3` replicas maintain write quorum | Damping timer runs; **no** 20 TB evacuation storm triggered yet |
| **`EVACUATING (> 15m / Disk Fault)`** | Permanently offline / corrupt | **Excluded** | New 3rd host allocated across distinct AZ/rack | Throttled `100 MB/s` scatter copy across 24 peers (`~2.4h` full rebuild) |

## ⚠️ Edge Cases & Gotchas

- **Shared-Fork (`alternates`) Premature `git prune` Corruption**: Every fork in a repository network links `objects/info/alternates` to the root `network.git` object pool. Running `git prune` on `network.git` while checking reachability *only* against the root repo's `refs/heads/*` **permanently deletes every commit and blob pushed exclusively to all 10,000 forks**! Mirror every fork's refs under `network.git/refs/remotes/<fork_id>/*` before reachability marking and enforce a 14-day minimum object age grace window.
- **800,000 CI Build Tags Stalling Ref Advertisement**: Build pipelines that push a new Git tag on every commit (`800,000` tags) force legacy Git Protocol v0/v1 servers to transmit a **`65 MB` plaintext list of all 800,000 refs** on *every single `git fetch`* before negotiating one commit! Mandate **Git Protocol v2** (`ls-refs` server-side prefix filtering transfers only requested refs) and keep refs consolidated in sorted `packed-refs` tables.
- **Quarantine Directory Cross-Mount Trap**: Promoting validated packfiles from `objects/incoming-XXXXXX` into `objects/pack/` must be an instant metadata-only POSIX `link()` / `rename()` on the **exact same filesystem mount**. Placing quarantine directories on a `/tmp` `tmpfs` RAM mount forces a multi-gigabyte byte copy during the locked Phase 2 commit window!
- **Case-Colliding Branch Names (`refs/heads/Release/v1` vs. `refs/heads/release/v1`)**: Linux `ext4` storage servers allow both loose ref files to coexist, immediately corrupting macOS and Windows developer checkouts on case-insensitive local disks and causing shadowed lookup bugs once packed into `packed-refs`. Block case-colliding ref creations in pre-receive hooks.
- **Directory/File Ref Prefix Collisions (`refs/heads/release` vs. `refs/heads/release/v2`)**: Because Git maps loose references directly to POSIX filesystem paths, a branch named `release` creates a regular file `refs/heads/release`, making it **physically impossible** to create branch `release/v2` (`ENOTDIR: Not a directory`) until `release` is deleted! Validate hierarchical ref-prefix conflicts uniformly across loose and `packed-refs` representations inside the coordinator before acquiring Phase 2 locks.
- **Slow Pre-Receive Hook Exhausting Coordinator Pools**: Enterprises frequently configure custom pre-receive hooks (secret scanning, commit-message lints) that accidentally call slow external HTTP endpoints. Hard-cap pre-receive hook execution time (`≤ 5,000 ms` inside CPU/memory-bounded namespaces) during Phase 1 *before* acquiring global ref locks so sluggish hooks cannot serialize pushes across active branches.

### Three-Phase Push Latency & Failure Isolation Breakdown

| Push Phase | Lock Scope Held | Typical Duration | Consequence If Replica #3 Drops Mid-Phase |
| :--- | :--- | :--- | :--- |
| **Phase 1 — Quarantine Stream & `index-pack`** | **Zero** live ref locks (isolated `incoming-XXXXXX` dir) | `50 ms – 15,000 ms` (WAN upload speed) | Surviving 2 replicas finish receiving; live `git clone` unaffected |
| **Phase 2 — Fenced Ref Lock & `fsync(pack)`** | Per-ref CAS lease (`lease_epoch`) | `3 ms – 18 ms` (local NVMe `fsync`) | Quorum `2/3` commits; Replica #3 marked `REPAIRING` before ref advances |
| **Phase 3 — Ref Rename & State Checksum** | Atomic POSIX `rename()` + metadata update | `< 4 ms` | Read router excludes Replica #3 instantly; background `git fetch` heals it in `< 1s` |

## 🧠 Spot the Architecture Flaw

A 5,000-developer enterprise self-hosts its **90 GB monorepo** across 3 Git servers (`R = 3`). To avoid operating an application-level replication coordinator, they mount a single shared clustered NFSv4 volume across all 3 servers and schedule a daily cron job at **18:00 UTC** (`11:00 AM Pacific Time`—peak engineering push and CI hour) that executes `git gc --prune=now` directly against the live shared `.git` directory.

Every morning between `11:00 AM` and `11:06 AM PT`, dozens of engineers hit `fatal: unable to create 'refs/heads/main.lock': File exists`, and worse, two newly pushed feature branches permanently corrupt with `fatal: loose object 4b825dc... is missing or corrupt`. Explain the **two exact low-level mechanisms** causing both failures.

<details>
<summary>Check your reasoning</summary>

**Two Classic Git Storage Anti-Patterns**:
1. **`git gc --prune=now` Deletes Unreferenced Objects of In-Flight Pushes**: During a live `git push`, `git-receive-pack` writes newly uploaded commit, tree, and blob objects into `objects/` *first* (taking 1–4 seconds), runs hooks, and updates `refs/heads/feature-x` *last*. When `git gc --prune=now` runs concurrently without a grace expiry window (`--prune=2.weeks.ago`) and without isolated push quarantine directories, its mark phase sees those 2-second-old objects as unreachable from any existing ref and **unlinks them milliseconds before `feature-x` updates**—leaving the branch pointing at permanently deleted objects!
2. **Clustered NFS POSIX `.lock` Contention & Orphaned Lockfiles**: Git serializes `refs/` and `packed-refs` updates via exclusive `O_CREAT | O_EXCL` lockfiles (`main.lock`, `packed-refs.lock`). Running `git pack-refs` inside `git gc` holds `packed-refs.lock` across high-latency remote NFS metadata RPCs while hundreds of developer pushes contend for ref locks—causing immediate `File exists` lock failures and leaving permanently wedged `.lock` files whenever an NFS worker times out mid-operation.

**The Principal Fix**: Move repositories onto **shared-nothing local NVMe disks** replicated via a semantic Git transaction coordinator (GitHub Spokes or GitLab Gitaly Cluster/Raft), isolate incoming pushes in temporary Git **quarantine directories**, abolish `--prune=now` on live repositories in favor of incremental `multi-pack-index` maintenance + a 14-day unreachable-object grace window, and coordinate ref mutations via fenced leases with automatic TTL expiry.

</details>

**Related lesson** · [Failover and health checks](/architecture/42-failover-and-health-checks)
