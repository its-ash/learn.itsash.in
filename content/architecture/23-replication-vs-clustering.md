---
title: "Replication vs clustering"
description: "Distinguish data copies from coordinated membership."
section: "Database architecture"
tags: ["database architecture", "primary", "change log", "replica", "reader"]
---

# Replication vs clustering

💡 **In plain English**: Replication copies data from one node to another — that's the *data plane*. Clustering coordinates who's the leader and who's disqualified — that's the *control plane*. You can have many replicas without any real clustering, and you can have a real cluster with zero read scaling. Replicas are about reading and failover, not write throughput. Every replica still replays 100% of every write — so if your primary hits an IOPS wall, adding replicas does nothing.

Imagine an e-commerce checkout flow at 2:00 PM on Black Friday. A customer updates their shipping address from their old apartment to their new house, receives a green `200 OK` toast, and immediately reloads the checkout review page—only to see their old apartment address staring back at them! Panicked, they submit the edit twice more. Ten minutes later, the primary database node suffers a brief kernel hang on a degraded NIC; an over-eager monitoring script promotes a replica to primary while the old primary wakes back up and continues accepting writes from half your Kubernetes pods for 45 seconds. You now have two divergent timelines of orders, duplicate primary keys, and unrecoverable split-brain corruption.

Engineers routinely blur "replication" and "clustering" as if adding read replicas magically gives you seamless read scaling and high availability. A Principal Architect draws a sharp boundary: **replication** is simply the mechanism of copying an ordered stream of state changes from one node to another (which introduces *staleness* or *commit latency*), whereas **clustering** is the distributed control plane that governs membership, leader election, health consensus, and **fencing** (ensuring at most one authoritative writer exists for any range of data at any instant).

::request-flow{notes="Commit the edit and capture its log position.|Retain ordered changes until followers can consume them.|Apply changes and report the last completed position.|Wait for the required position or read the primary." actions="Append,Replay,Read,Copy" fork="2" branch="Second replica" reason="Replay the same changes" steps="Primary/Change log/Replica/Reader"}
::

::mask-matrix{title="Data-plane guarantees across replication topologies" columns="Async single-leader, Quorum sync standby, Shared-log cluster, Multi-primary group" rows="RPO on AZ loss,bad;loses ms of unshipped WAL,good;RPO = 0 on quorum commit,good;4-of-6 storage quorum,good;RPO = 0 with certification|Commit latency price,good;+0 ms async fastest,warn;+1.4 ms sync commit,good;10-20 ms page-cache stream,warn;hot-row certification collapse|Split-brain protection,warn;needs external fencing,good;etcd lease + watchdog fence,good;storage quorum arbitrates,good;certification gates writes|Write conflict behavior,good;single leader decides,good;one lease holder at a time,good;single compute writer,bad;overlap aborts at certification"}
::

<details>
<summary>Check your reasoning: Quick thought experiment before diving in</summary>

**Scenario**: Your primary database generates **8 MB/s** of write-ahead log (WAL) mutations during peak traffic. One read replica goes offline for 3 minutes during a rolling OS patch, accumulating a `1,440 MB` WAL backlog. Its single-threaded replay worker can apply at most **8 MB/s** of changes. When the replica reconnects while peak traffic continues at 8 MB/s, how long until it catches up to zero lag?

**Answer**: **Never** (infinite catch-up time) while traffic stays at 8 MB/s! New changes arrive at 8 MB/s while replay consumes 8 MB/s, so net catch-up velocity is `8 - 8 = 0 MB/s`—the replica remains permanently stuck 1.44 GB (3 minutes) behind until incoming writes drop below 8 MB/s. Every replica's maximum replay throughput *must* have substantial headroom (typically 2–3× peak write throughput) or off-peak traffic troughs to drain accumulated lag.

</details>

## Trace the deployment

In this interactive lab, NGINX sits between the client and two application servers, choosing one healthy server per request. The application routes writes to a database primary shard, while only the database replication process copies committed mutations asynchronously to its replica. Write two orders, replicate only one, and observe how the read path behaves when hitting an un-caught-up follower.

::network-lab
::

## Production Topology & Component Wiring

A production-grade replicated and clustered database topology separates **data-plane WAL streaming** from **control-plane quorum consensus**:

1. **Edge & Stateless App Tier**: Client requests terminate at L7 NGINX/Envoy and route to stateless API pods. When a pod performs a mutation (such as updating a shipping address), the response returns a short-lived HTTP cookie or JWT claim containing the committed **Log Sequence Number (`min_lsn = 0/4A81B20`)**.
2. **Read/Write Routing & Connection Pooling**:
   - Two distinct PgBouncer pools (or Envoy/ProxySQL VIPs) expose `db-writer.internal` (pointing strictly to the single current Leader) and `db-reader.internal` (load-balancing across healthy Replicas whose replication lag is below threshold).
   - **Causal Read-Your-Own-Writes Guard**: When a request arrives carrying `min_lsn`, the app checks whether the chosen replica's `pg_last_wal_replay_lsn() >= min_lsn`. If the replica hasn't replayed that byte offset yet, the router either pauses briefly (`<= 15 ms`) or transparently routes that user's confirmation read directly to `db-writer.internal`.
3. **Data Plane (WAL / Binlog Streaming)**:
   - **Primary Node**: Appends mutations to its local NVMe WAL (`pg_wal`), flushes (`fdatasync`), and streams WAL records over persistent TCP (`walreceiver`) to **1 Synchronous Standby** (in a neighboring Availability Zone, ~0.8 ms RTT) and **2 Asynchronous Read Replicas**.
4. **Control Plane (Cluster Coordinator & Fencing — Patroni + 3-Node etcd)**:
   - **Never run a 2-node cluster coordinator!** A 3-node **etcd** (or Consul/ZooKeeper) Raft cluster spread across 3 AZs holds a **TTL Leader Lease** (for example, `ttl = 30s`, renewed every `loop_wait = 10s`).
   - Every Patroni agent on every PostgreSQL node polls etcd. If the Primary loses network connectivity to the etcd majority (2 of 3 nodes) and fails to renew its lease before the TTL expires:
     1. **Self-Fencing Watchdog**: A Linux hardware/kernel watchdog (`softdog` / `/dev/watchdog`) armed on the isolated Primary triggers an immediate kernel panic/halt *before* etcd expires the lease, guaranteeing the isolated Primary stops serving writes!
     2. **Leader Election**: etcd unlocks the leader key; Patroni compares `received_lsn` across candidates, promotes the **Synchronous Standby** (guaranteed `RPO = 0` committed bytes lost), switches the `db-writer` VIP/DNS/HAProxy health check (`/primary` returns `200` only on the active lease holder), and rewires surviving async replicas to follow the new primary via `pg_rewind`.

## Technology Choices & Critical Parameters

Understanding the difference between async streaming, semi-sync quorum commit, and shared-storage cloud clusters prevents catastrophic RPO/RTO miscalculations:

| Topology Pattern | Real Production Stack | Failure Guarantees (RPO / RTO) | Critical Tuning Parameters | What Happens When Misconfigured |
| :--- | :--- | :--- | :--- | :--- |
| **Async Single-Leader + Replicas** | PostgreSQL / MySQL Async Streaming | **RPO > 0** (loses recent ms–seconds of unshipped WAL on primary disk death); **RTO: 15–45s** | `max_wal_senders = 10`, `wal_keep_size = 16GB`, `max_slot_wal_keep_size = 64GB`, `hot_standby_feedback = on` | An orphaned replication slot without `max_slot_wal_keep_size` retains WAL forever when a replica dies, filling 100% of Primary disk and crashing the whole database! |
| **Quorum Sync Standby (`ANY 1 (s1, s2)`)** | PostgreSQL Quorum Sync + Patroni + 3-AZ etcd | **RPO = 0** (zero committed data loss across single-AZ loss); **RTO: 10–25s** | `synchronous_commit = on` (or `remote_apply` for linearizable replica reads!), `synchronous_standby_names = 'ANY 1 (az2, az3)'` | Listing only **1** standby (`synchronous_standby_names = 'az2'`) instead of `ANY 1` of 2 standbys means rebooting that single standby **freezes all writes on Primary forever**! |
| **Storage-Decoupled Shared-Log Cluster** | AWS Aurora / Google AlloyDB | **RPO = 0** (4-of-6 storage quorum across 3 AZs); **RTO: 5–20s** compute promotion | Storage quorum `W = 4/6`, replica page-cache invalidation stream (~10–20 ms lag), driver failover plugin | App drivers caching stale DNS IPs for 60+ seconds keep sending writes to the demoted reader (`ReadOnlySqlTransaction` errors) after failover. |
| **Multi-Primary / Active-Active Group** | MySQL InnoDB Cluster (Group Replication) / Galera | **RPO = 0**; **RTO: < 5s**, but write conflicts abort at certification time | `group_replication_consistency`, `Single-Primary` mode strongly preferred over `Multi-Primary` | Multi-primary writes touching overlapping hot rows across nodes suffer cross-node certification rollbacks and dramatic throughput collapse compared to single-primary. |

### The Four Levels of PostgreSQL `synchronous_commit`

| `synchronous_commit` Setting | What Primary Waits For Before Replying `OK` | Commit Latency Added (Cross-AZ `0.9 ms` RTT) | Data Loss Risk (`RPO`) | Immediate Read-Your-Own-Writes on Sync Standby? |
| :--- | :--- | :--- | :--- | :--- |
| **`off`** | Async OS buffer write on Primary (`wal_writer_delay = 200ms` flushes later) | `+0.0 ms` (fastest) | Loses up to `~600 ms` of commits even on local Primary crash | **No** (lags by network + replay) |
| **`local`** | Primary local NVMe `fdatasync` only | `+0.4 ms` | **`RPO > 0`** if Primary NVMe/AZ dies before TCP send | **No** |
| **`remote_write`** | Primary NVMe flush + Standby OS kernel socket/page buffer receipt | `+1.1 ms` | `RPO = 0` on single-node crash; `RPO > 0` on multi-AZ regional power loss | **No** |
| **`on` (Default Sync)** | Primary NVMe flush + Standby NVMe WAL `fdatasync` | **`+1.4 ms`** | **`RPO = 0` durable on disk across AZ loss!** | **No!** WAL is on Standby disk, *not* replayed into shared buffers yet (`1–10 ms` visibility gap!) |
| **`remote_apply`** | Primary NVMe flush + Standby NVMe flush **+ Standby heap/index buffer replay** | **`+2.2–3.5 ms`** | **`RPO = 0` durable** | **Yes! 100% linearizable read visibility on Sync Standby!** |

### Read-Your-Own-Writes Routing Strategies Compared

When a user edits their shipping address and immediately refreshes `/checkout`, how do pros prevent stale reads without sending 100% of all read traffic back to Primary?

1. **LSN Causal Token (`min_lsn` Cookie / Header — Gold Standard)**:
   - On any mutation commit, Primary returns `pg_current_wal_lsn()` (e.g., `0/4A81B20`), which the API attaches as an encrypted `X-Min-LSN` cookie (`Max-Age=10`).
   - On subsequent GET requests carrying `X-Min-LSN`, the router checks each replica's cached/live `pg_last_wal_replay_lsn()`. Any replica at `>= 0/4A81B20` serves the read immediately; if all replicas are still at `0/4A81900`, the router either waits up to `10 ms` on `pg_wal_replay_wait('0/4A81B20', 10)` (PostgreSQL 17+!) or falls back cleanly to `db-writer`.
2. **Time-Bounded Session Pinning (`sticky_primary_until`)**:
   - Simpler fallback when LSN plumbing isn't exposed: after any `POST/PUT/PATCH/DELETE` by `user_id = 42`, set an in-memory/cookie flag routing `user_id = 42`'s reads to Primary for `3 seconds` (assuming monitored replica lag stays `< 500 ms`), while the other 98% of browsing users hit `db-reader`.
3. **Domain Endpoint Classification**:
   - Hard-wire state-critical workflows (checkout confirmation, webhook generation, payment ledger verification, background job workers triggered right after commit) **unconditionally to `db-writer`**, leaving catalog browsing, search history, and dashboard feeds on `db-reader`.

## Capacity & Sizing Math

Let us calculate WAL bandwidth, replication slot disk safety, catch-up time, and read-scaling ROI for a high-throughput order cluster.

| Resource / Bottleneck | Formula | Worked Production Value | Safe Provisioned Target |
| :--- | :--- | :--- | :--- |
| **Primary Outbound WAL Egress** | `Followers × Peak_WAL_Rate` | `4 followers × 35 MB/s` = **`140 MB/s` (`1.12 Gbps`)** | `10 Gbps` NIC + Cascading Replication past `4` followers |
| **2-Hour Dead-Slot WAL Retention** | `Avg_WAL_Rate × 7,200 s` | `18 MB/s × 7,200 s` = **`126.6 GB`** | `max_slot_wal_keep_size = 160GB` on isolated `500 GB` `pg_wal` NVMe |
| **36 GB Lag Catch-Up Duration** | `Backlog / (Apply_Speed - Live_Write_Rate)` | `36,864 MB / (55 - 18 MB/s)` = **`996 s` (`16.6 min`)** | Keep `recovery_prefetch = on`; fence from `db-reader` while `lag > 32 MB` |
| **Per-Replica QPS Capacity (`N-2` Survival)** | `Total_Read_QPS / (Replicas - 2)` | `42,000 QPS / (4 - 2)` = **`21,000 QPS` per surviving reader** | Size each node for `>= 24,000 QPS` (`< 45%` normal steady-state CPU) |

### Workload Assumptions
- **Write load**: **6,000 write transactions/s** peak, generating **18 MB/s** sustained WAL (`35 MB/s` peak during batch flashes + full-page writes after checkpoints).
- **Read load**: **45,000 read queries/s** (`42,000` cacheable/storable dashboard & catalog reads, `3,000` strict post-mutation confirmation reads).
- **Cluster layout**: 1 Primary (AZ-1) + 2 Quorum Sync Standbys (AZ-2, AZ-3, `ANY 1`) + 2 Async Read Replicas. Cross-AZ RTT = `0.9 ms`, 10 Gbps NIC (`1,250 MB/s` ceiling).

### Step-by-Step Sizing Calculation

1. **Primary Network Egress Bandwidth for Replication**:
   - Primary streams WAL independently to **4 followers** (`1 Primary → 4 walreceivers`).
   - At peak `35 MB/s` WAL generation: `4 × 35 MB/s` = **140 MB/s** (`1.12 Gbps`) of outbound replication traffic from Primary alone!
   - If you naively attached **15 read replicas** directly to Primary (`15 × 35 MB/s = 525 MB/s` = `4.2 Gbps`), WAL sender threads + application query results would saturate a 5 Gbps instance NIC! Beyond 4–5 direct replicas, configure **Cascading Replication** (Async Replicas pull WAL from Standbys instead of Primary).
2. **Replication Slot Disk Buffer & Outage Survival Window**:
   - Suppose a replica fails during a 2-hour maintenance incident at `18 MB/s` average WAL rate:
   - Accumulated unconsumed WAL = `18 MB/s × 7,200 s` = **129,600 MB (~126.6 GB)**.
   - Set `wal_keep_size = 32GB` and **`max_slot_wal_keep_size = 160GB`** on a dedicated **500 GB `pg_wal` NVMe volume** (separate from main heap data!). That gives **2.5 hours** of replica downtime tolerance before safely invalidating the dead replica's slot rather than crashing Primary with `ENOSPC` (No space left on device).
3. **Replica Catch-Up Drain Time**:
   - Single-process PostgreSQL recovery applies WAL at ~`55 MB/s` on fast NVMe (with `recovery_prefetch = on` to pre-warm random heap blocks into OS cache).
   - If a replica reconnects **36 GB (`36,864 MB`)** behind while live production writes continue at `18 MB/s`:
   - Net catch-up speed = `55 MB/s (apply capacity) - 18 MB/s (new incoming WAL)` = **37 MB/s net drain**.
   - Catch-up time = `36,864 MB / 37 MB/s` = **996 seconds (~16.6 minutes)** before the replica is fresh enough to re-enter the `db-reader` load-balancer pool!
4. **Read Capacity Headroom (Surviving N-1 Replica Loss)**:
   - 4 followers serve `42,000 reads/s`. Never size 4 replicas at 85% CPU (`10,500 QPS` each where max capacity is `12,000 QPS`)!
   - If 1 standby promotes to Primary during failover and 1 replica is rebooting, **only 2 replicas remain** (`42,000 / 2 = 21,000 QPS` each → total meltdown!). Provision each node to handle `>= 22,000 QPS` (< 50% normal CPU utilization) so losing 2 readers never triggers a cascading CPU outage.

## Failure Modes: What Happens When You Skip This

1. **Split-Brain Dual Primaries From Asymmetric Network Partition (Missing Fencing)**:
   - **Trigger**: A 2-script homegrown failover cron job checks `pg_isready` from AZ-2 to Primary in AZ-1. Cross-AZ routing blips for 12 seconds; the script promotes AZ-2 to Primary, while pods in AZ-1 still have full local connectivity to the old AZ-1 Primary!
   - **Exact Cascade**: For minutes, AZ-1 pods commit orders `#9001–#9400` on Old Primary while AZ-2 pods commit completely different orders `#9001–#9550` on New Primary. Sequences collide, inventory gets sold twice, and automated `pg_rewind` fails with divergent WAL timelines—forcing hours of manual forensic reconciliation while the site stays offline.
   - **Architectural Fix**: Use a 3-AZ Raft consensus store (etcd + Patroni), enforce **Linux kernel watchdog self-fencing** on lease loss, and place HAProxy/PgBouncer health checks (`/primary` HTTP endpoint checking live Patroni lease state every 1s) in front of every writer connection.
2. **Primary Disk Full Outage From Orphaned Replication Slots**:
   - **Trigger**: An engineer spins up a temporary analytics replica or Debezium CDC connector using a physical/logical **replication slot**, then terminates the consumer VM without calling `pg_drop_replication_slot()`.
   - **Exact Cascade**: PostgreSQL guarantees a replication slot will *never* recycle WAL segments past the slot's `restart_lsn`. Over 18 hours, `pg_wal/` balloons to 100% of disk capacity; PostgreSQL immediately **PANIC-halts the Primary** mid-transaction to prevent corruption, refusing even to restart until an SRE manually deletes files or enlarges the volume!
   - **Architectural Fix**: Always set `max_slot_wal_keep_size` (for example, 60% of dedicated WAL disk) and alert at `slot_lag_bytes > 10 GB` for > 15 minutes.
3. **Long Analytics Queries on Replicas Canceling OR Bloating Primary (`hot_standby_feedback` Trap)**:
   - **Trigger**: Data analysts run a 40-minute reporting scan on a Read Replica while Primary performs normal `UPDATE`/`DELETE` + `VACUUM` cleanup.
   - **Exact Cascade**: Without `hot_standby_feedback`, WAL replay on the replica hits a vacuumed page still needed by the 40-minute snapshot and either **pauses all replication replay** (`max_standby_streaming_delay`, making the replica 40 minutes stale for user traffic!) or kills the query (`ERROR: canceling statement due to conflict with recovery`). Conversely, enabling `hot_standby_feedback = on` tells Primary *"don't vacuum any rows older than 40 minutes!"*—causing massive **dead-tuple bloat on Primary** that degrades checkout latency!
   - **Architectural Fix**: Isolate BI/analytics onto a dedicated **delayed/analytics replica** (`hot_standby_feedback = off`, `max_standby_streaming_delay = 5min`) completely excluded from user-facing OLTP `db-reader` pools, keeping OLTP replicas strictly bound by `statement_timeout = 3s`.
4. **Post-Write Ghost Bugs From Blind Round-Robin Read Splitting**:
   - **Trigger**: An ORM middleware blindly sends every `INSERT/UPDATE` to Primary and every `SELECT` to Async Read Replicas. During a redirect (`POST /profile` → `303 See Other` → `GET /profile`), the browser completes the round trip in 12 ms while async replica lag sits at 45 ms.
   - **Exact Cascade**: Users see edits revert, newly created API keys throw `404 Not Found` when used immediately by webhooks, and background worker jobs enqueued right after `COMMIT` crash because the job queries an async replica before the row arrives!
   - **Architectural Fix**: Pin a user's reads to Primary (or compare session `min_lsn` against replica replay LSN) for 2–5 seconds after any mutation, and **always** configure async background job consumers triggered on commit to read from Primary (or wait on the event's LSN).

## 💡 Tips & Tricks

- **Scaling Truth**: Replication scales **read throughput** and **fault availability**, *never* **write throughput**! Every single replica in a single-leader cluster must still replay **100% of every write** committed on Primary—when writes saturate Primary IOPS, only write optimization or horizontal sharding helps.
- **Operations**: Configure PostgreSQL `full_page_writes = on` + `wal_compression = zstd` (or `lz4`). Compressing full-page images written after checkpoints cuts cross-AZ WAL bandwidth and disk volume by **40–60%** for less than 2% CPU cost.
- **Failover Hygiene**: Enable `recovery_prefetch = on` (PostgreSQL 15+) on all standbys so the WAL reader pre-fetches uncached 8 KB heap blocks via `posix_fadvise` ahead of the single-threaded apply process, boosting replica replay throughput **2–3×** on NVMe.
- **Client Routing**: Never hardcode database node IPs or rely on default JVM/libc infinite DNS TTLs! Enforce DNS TTL `<= 5s`, cap connection `max_lifetime = 5m`, and route through local Envoy/HAProxy/PgBouncer proxies checking `/primary` and `/replica?lag=100MB` every second.
- **Timeline Reconciliation**: Always enable `wal_log_hints = on` (or data checksums) on Primary from day one! Without `wal_log_hints = on`, `pg_rewind` cannot fast-reconcile a demoted old Primary after an unplanned failover—forcing a multi-hour full `pg_basebackup` rebuild of terabytes of data while your cluster runs degraded without a standby!
- **Safety**: Test automated failover monthly under simulated load using `patronictl switchover` and chaos network rules (`tc netem` / `iptables DROP`)—an untested failover script has a > 50% chance of failing or causing split-brain during a real 3:00 AM outage.

### High-Availability Failover Readiness Checklist

Before declaring any database cluster "Zero-Data-Loss HA," validate all four operational guarantees in a live game-day drill:

- **3-Failure-Domain Consensus**: Are the 3 (or 5) cluster coordinator voters (etcd / Consul / ZooKeeper) evenly distributed across **3 independent Availability Zones** so no single AZ outage can ever take down both Primary and consensus quorum?
- **Non-Blocking Quorum Sync (`ANY 1 (s1, s2)`)**: Do you have *at least two* synchronous standby candidates listed inside `ANY 1 (...)` so patching or rebooting one standby never blocks live `COMMIT` traffic on Primary?
- **Hardware/Watchdog Self-Fencing**: Is `/dev/watchdog` active and verified to halt an isolated Primary *strictly faster* than `etcd_lease_ttl - safety_margin` so two primaries can never overlap in time?
- **Automated Replica Circuit Breaking**: Does your `db-reader` HAProxy/Envoy health check automatically pull any async replica out of rotation when `replay_lag_bytes > 64 MB` and smoothly drain/re-add it only after lag recovers?

## ⚠️ Edge Cases & Gotchas

- **Zero-Lag Metric Illusion when Primary Is Silent**: Monitoring `NOW() - pg_last_xact_replay_timestamp()` on a quiet Sunday night reports "45 minutes of replication lag!" simply because zero writes occurred on Primary for 45 minutes! Always alert on **byte lag** (`pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)`) *or* deploy a lightweight heartbeat table updated once per second.
- **Cold Buffer Cache Cliff Immediately After Failover**: A passive standby that never serves read traffic has an empty `shared_buffers` / OS page cache for read-heavy indexes! The second it gets promoted to Primary under 40,000 QPS, every query misses RAM and slams cold NVMe disks simultaneously ("failover brownout"). Run `pg_prewarm` or route a modest fraction of read traffic through standbys to keep caches warm.
- **Unlogged Tables & Hash/Sequence Gaps Across Failover**: PostgreSQL `UNLOGGED` tables emit zero WAL and are **automatically truncated to zero rows** on crash/standby promotion! Furthermore, sequence caches (`CACHE 100`) pre-log WAL in jumps, meaning small ID gaps after failover are completely normal—never rely on contiguous gap-free `SERIAL` IDs for accounting completeness.
- **Two-Node "Cluster" Anti-Pattern**: Deploying Primary in AZ-1 and Standby + Coordinator together in AZ-2 is worse than manual failover: losing AZ-2 kills your quorum (blocking AZ-1 writes!), whereas putting the tie-breaker in AZ-1 causes instant split-brain if the AZ-1↔AZ-2 link cuts. **Consensus requires 3 independent failure domains** (even if the 3rd AZ only hosts a tiny 2-vCPU etcd witness node!).
- **MySQL Semi-Sync Fallback Trap (`rpl_semi_sync_master_timeout`)**: By default in MySQL semi-synchronous replication, if the standby fails to ACK within `rpl_semi_sync_master_timeout` (default `10,000 ms`), MySQL **silently downgrades itself to asynchronous replication**! If Primary crashes 30 seconds later, transactions acknowledged after the downgrade are lost (`RPO > 0`) despite teams assuming semi-sync meant zero data loss.

## 🧠 Spot the Architecture Flaw

A healthcare SaaS team deploys a "Zero-Data-Loss High-Availability" PostgreSQL cluster across **two AWS Availability Zones** (`us-east-1a` and `us-east-1b`):
- **`us-east-1a`**: Primary PostgreSQL + etcd Node 1 + etcd Node 2
- **`us-east-1b`**: Synchronous Standby PostgreSQL + etcd Node 3
- Primary PostgreSQL config: `synchronous_commit = on`, `synchronous_standby_names = 'standby_1b'`

Wait—examine **two separate disaster scenarios**:
1. What happens to **live production writes** during a routine 90-second reboot of `standby_1b` in `us-east-1b` for a kernel security patch?
2. What happens if `us-east-1a` suffers a sudden power loss taking down Primary + etcd Node 1 + etcd Node 2 together?

How do you fix both architectural flaws cleanly?

<details>
<summary>Check your reasoning</summary>

1. **Disaster 1 (`standby_1b` reboots → 100% Write Outage on Primary!)**:
   - Because `synchronous_standby_names = 'standby_1b'` lists **only one** synchronous standby with `synchronous_commit = on`, PostgreSQL **refuses to acknowledge ANY write `COMMIT`** until `standby_1b` flushes the WAL! The moment `standby_1b` reboots for 90 seconds, every `INSERT/UPDATE/DELETE` on Primary hangs indefinitely until app timeouts fire and PgBouncer connection pools hit 100% saturation—a routine standby patch causes a total site outage!
2. **Disaster 2 (`us-east-1a` goes dark → Cluster Deadlocked, Zero Automatic Failover!)**:
   - A 3-node etcd Raft cluster requires a strict majority of **`2 of 3` nodes** to commit lease updates or elect a new leader. Because **2 of the 3 etcd nodes** were placed inside `us-east-1a`, losing `us-east-1a` leaves `etcd Node 3` in `us-east-1b` with **1 of 3 votes** (minority!). etcd enters read-only/unavailable state; Patroni on `standby_1b` **cannot acquire the leader lock** and refuses to promote `standby_1b`—leaving your zero-data-loss standby sitting idle while production stays completely down!
3. **The Principal Architect Fix (3-AZ Quorum Symmetry)**:
   - Spread **etcd across 3 independent AZs** (`1a`, `1b`, `1c` — one etcd node per AZ) so losing *any* single AZ always leaves `2 of 3` etcd nodes online to form a quorum and elect a new leader cleanly.
   - Deploy **two** synchronous standby candidates (one in `1b`, one in `1c`) and set `synchronous_standby_names = 'ANY 1 (standby_1b, standby_1c)'`. Now every write commits as soon as **whichever of the two standbys responds first** (~0.8 ms RTT); rebooting `standby_1b` causes **zero write stall** because `standby_1c` satisfies the `ANY 1` quorum seamlessly, while losing all of `1a` still guarantees `RPO = 0` and automatic 15-second failover!

</details>
