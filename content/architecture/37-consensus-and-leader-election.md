---
title: "Consensus and leader election"
description: "Keep a single ordered log through failures."
section: "Distributed systems"
tags: ["distributed systems", "proposal", "leader", "voting majority", "applied log"]
---

# Consensus and leader election

💡 **In plain English**: Two separate things decide whether a distributed system survives failover: (1) **who wins** the vote (Raft majority + quorum placement across odd # of AZs), and (2) **who can still do damage after losing** (fencing tokens at the storage layer). A lease timer alone cannot stop a paused process — only a monotonic token validated *by the database itself* prevents a zombie leader from double-writing.

At 03:14 AM, an asymmetric network glitch drops packets between Availability Zone A and Availability Zones B and C. Inside AZ-A sits the active **Leader** of your distributed payout scheduler, responsible for firing daily merchant bank wires. Nodes in AZ-B and AZ-C stop hearing heartbeats from the leader after 1,500 milliseconds, declare it dead, and elect a **New Leader** in AZ-B.

Meanwhile, the old leader in AZ-A never actually crashed! Worse, at `03:13:59.800`—just before its lease expired—the JVM on the old leader entered a 4-second Stop-The-World Garbage Collection pause right after checking `if (this.isLeader == true)` and right before executing `UPDATE payouts` and calling the wire rail.

When that GC pause finishes at `03:14:03.800`, **both the resumed old leader and the newly elected leader believe they own the singleton payout job**—and both fire `$2.4M` of merchant wires simultaneously.

This classic catastrophe—**split-brain**—is why Principal Architects obey two ironclad laws of distributed coordination:
1. **Never write custom leader election over heartbeats or async databases**; delegate authority to a proven quorum-consensus state machine (**Raft** or **Multi-Paxos** via **etcd**, **ZooKeeper**, or **Consul**) where overlapping majorities ($\lfloor \frac{N}{2} \rfloor + 1$) mathematically prevent two leaders from winning election in the same term.
2. **A lease timer alone cannot stop a paused process**; every leader election or lock acquisition must issue a strictly monotonically increasing **fencing token** (`term` / `mod_revision`) that downstream databases and storage servers validate atomically on every write, rejecting any stale leader whose token has been superseded.

::request-flow{notes="Propose one scheduling decision.|Coordinate the current term and order of entries.|Require overlapping majorities to preserve earlier decisions.|Apply committed entries in order and fence stale workers." actions="Submit,Replicate,Apply,Wait" fork="2" branch="Minority" reason="Wait for quorum" steps="Proposal/Leader/Voting majority/Applied log"}
::

::scale-bars{title="Voters needed for quorum as a share of N" bars="3 voters. 67. quorum = 2. tolerates 1 failed AZ|4 voters. 75. quorum = 3. still tolerates only 1 node|5 voters. 60. quorum = 3. tolerates 2 failed nodes"}
::

**Quick thought experiment** · Your team runs a 3-node **etcd** consensus cluster (1 node per Availability Zone across 3 AZs). An operations engineer proposes adding **1 extra voting node** in AZ-A to create a **4-node cluster** *"for 33% more capacity and higher availability."* Does moving from 3 voting nodes to 4 voting nodes improve fault tolerance or availability?

<details>
<summary>Check your reasoning</summary>

**It makes availability strictly worse while adding zero fault tolerance!** A majority quorum requires $\lfloor \frac{N}{2} \rfloor + 1$ votes:
- In a **3-node** cluster, quorum is **2** (tolerates **1** failed node).
- In a **4-node** cluster, quorum is **3** (still tolerates only **1** failed node—losing 2 leaves 2, which is not a majority of 4!).

Worse, you now have 33% more machines capable of failing, higher leader replication fan-out, and because AZ-A holds **2 of the 4 nodes**, losing AZ-A alone immediately leaves only 2 surviving nodes in AZ-B + AZ-C—**turning a 1-AZ outage that a 3-node cluster survives effortlessly into a total cluster outage!** Always deploy **odd numbers** of voting nodes (**3** or **5**) balanced across independent failure domains.

</details>

## Production Topology & Component Wiring

Consensus engines are low-throughput, ultra-high-integrity **control planes**, never bulk data planes. Here is how production infrastructure wires **etcd (Raft)** + **fenced workers** + **data storage**:

1. **Consensus Control Plane (3 or 5 Voter Nodes Across 3 AZs)**:
   - Deploy **etcd** (or ZooKeeper / CockroachDB metadata Raft group) on dedicated compute instances equipped with **dedicated local NVMe or provisioned-IOPS SSDs** reserved exclusively for the Raft Write-Ahead Log (`wal/`).
   - Every cluster decision—electing a coordinator, assigning partition #42 to `Worker-7`, updating active primary topology—is proposed as an ordered log entry tagged with `(term, log_index)`.
2. **Leader Proposal, WAL `fsync`, and Quorum Commit**:
   - All client mutations route to the current Raft **Leader** (for example, `Term 14`).
   - The Leader appends the proposal to its local WAL (`fsync` to non-volatile disk) and dispatches `AppendEntries` RPCs in parallel to all **Followers**.
   - Once a **voting majority** (`2 of 3` or `3 of 5`, counting the Leader itself) confirms `fsync` to disk, the Leader advances `commit_index`, applies the entry to its deterministic state machine, and returns success along with the monotonic 64-bit Raft revision—say, **`fence_token = 849201`**.
3. **Heartbeat Lease, `PreVote`, and Quorum Overlap**:
   - The Leader broadcasts heartbeats every `heartbeat-interval` (typically **100 ms** within a region).
   - If a Follower hears no heartbeat within its randomized `election-timeout` (**1,000 ms to 2,000 ms**—randomized so two followers don't split votes simultaneously forever), it first runs **Raft `PreVote`** to verify peers truly lost contact with the Leader before incrementing to `Term 15` and requesting votes.
   - **Why Quorum Overlap Prevents History Loss**: In a 5-node cluster, any committed entry in `Term 14` landed on at least **3 nodes**, and any candidate winning `Term 15` needs votes from at least **3 nodes**. By the Pigeonhole Principle, those two sets of 3 **must overlap on at least 1 voter**—and Raft voters strictly refuse to vote for any candidate whose `(last_log_term, last_log_index)` is older than their own!
4. **End-to-End Storage Fencing (Eliminating the Zombie Leader Window)**:
   - When `Worker-B` wins leadership or ownership of `shard_42` from etcd, etcd returns `fence_token = 849201` (`ModRevision` of the lock key).
   - Every mutation `Worker-B` executes against **PostgreSQL**, **Kafka**, or **Object Storage** carries `fence_token = 849201`.
   - PostgreSQL validates and records the highest token atomically in the target row:
     `UPDATE shard_checkpoints SET fence_token = 849201, state = $1 WHERE shard_id = 42 AND fence_token <= 849201`.
   - When GC-paused `Worker-A` wakes up 4 seconds later holding its old `fence_token = 849155`, PostgreSQL evaluates `849155 <= 849201` (`false`), updates **0 rows**, and `Worker-A` immediately halts without corrupting a single byte!

### Step-by-Step Anatomy of how Fencing Defeats Split-Brain

| Timeline | Old Leader (`Worker-A`) | etcd Quorum (`5 Voters`) | New Leader (`Worker-B`) | Fenced PostgreSQL Storage |
|---|---|---|---|---|
| **`t = 0.0s`** | Holds `/leader` lease (`fence_token = 101`) | Healthy heartbeats (`Term 8`) | Standby watching `/leader` | `max_fence_token = 101` |
| **`t = 4.9s`** | Checks `if (isLeader)` (`true`), enters **12s JVM GC pause** before SQL write! | Heartbeats stop arriving from `Worker-A` | Waiting on lease TTL | `max_fence_token = 101` |
| **`t = 15.0s`** | *Still frozen in GC* | Expires `Worker-A`'s 10s lease (`rev = 102`) | Acquires `/leader` (`fence_token = 103`) | `max_fence_token = 101` |
| **`t = 15.2s`** | *Still frozen in GC* | Healthy heartbeats for `Worker-B` | Writes batch with `token = 103` | Accepts `103 >= 101` → sets `max_fence_token = 103`! |
| **`t = 16.9s`** | **Wakes from GC!** Sends buffered SQL write with `token = 101` | Lease belongs to `Worker-B` | Processing next batch | **Rejects `101 < 103` (`0 rows updated`)!** Split-brain prevented! |

## Technology Choices & Critical Parameters

Consensus clusters fail in production far more often from **disk `fsync` stalls and aggressive timeout ratios** than from protocol bugs:

| Component / Protocol | Typical Production Role | Critical Operational Parameters | Failure Behavior When Misconfigured |
|---|---|---|---|
| **etcd 3.5+ (Raft)** | Kubernetes control plane, shard ownership leases, Patroni DCS | `heartbeat-interval = 100ms` (intra-region); `election-timeout = 1000ms` ($\ge 10\times$ heartbeat); `PreVote = true`; `CheckQuorum = true`; `--quota-backend-bytes = 8GB`; `--auto-compaction-retention = 1` | If `election-timeout` is $2\times$ heartbeat (`200ms`), a 180ms disk `fsync` hiccup triggers non-stop leader flaps! Without auto-compaction, hitting `quota-backend-bytes` raises `NOSPACE` and **freezes all writes**. |
| **Apache ZooKeeper (ZAB)** | Legacy Kafka / ClickHouse ReplicatedMergeTree coordination | `tickTime = 2000ms`, `initLimit = 10`, `syncLimit = 5`; dedicated NVMe `dataLogDir` separate from `dataDir` snapshots; bounded heap (`4–8 GB`, G1GC/ZGC) | Co-locating `dataLogDir` with chatty container stdout logs starves `fsync`, dropping followers out of `syncLimit` and collapsing quorum. |
| **Patroni + etcd + Linux Watchdog** | Automated PostgreSQL Primary HA failover | `ttl = 30s`, `loop_wait = 10s`, `retry_timeout = 10s`, `/dev/watchdog` kernel hard-reset `safety_margin = 5s` | If Primary hangs and misses etcd renewal, Linux hardware watchdog resets the VM at `t = 25s` *before* Patroni promotes a standby at `t = 30s`—guaranteeing zero dual-primary overlap! |
| **Redis `SET NX PX` vs Consensus** | Best-effort efficiency lock (preventing duplicate cache rebuilds) vs Correctness lock | Single Redis `SET lock uuid NX PX 10000` (unlock via Lua UUID check) for *efficiency*; **etcd + fencing token** for *correctness* | Neither single Redis (async replication) nor multi-node Redlock generates storage-enforced monotonic fencing tokens across GC pauses; never use Redis locks alone when double-execution loses money! |

### Quorum Fault Tolerance & Multi-AZ Placement Rules

| Voting Nodes ($N$) | Majority Quorum ($\lfloor N/2 \rfloor + 1$) | Max Node Failures Tolerated | 3-AZ Cloud Topology Rule |
|---|---|---|---|
| **1 Node** | 1 | **0** (Single point of failure) | Local development only. |
| **3 Nodes** | 2 | **1 Node** (or **1 entire AZ**) | `1 + 1 + 1` across AZ-A, AZ-B, AZ-C. Lowest write fan-out. |
| **5 Nodes** | 3 | **2 Nodes** (or **1 entire AZ + 1 node rolling upgrade**) | `2 + 2 + 1` across AZ-A, AZ-B, AZ-C. **Gold standard for production HA**: you can perform planned maintenance on 1 node *and* survive an unexpected AZ outage simultaneously! |
| **7 Nodes** | 4 | **3 Nodes** | Almost never worth the 6× leader replication fan-out inside a 3-AZ cloud region (`3 + 2 + 2` still dies if 2 AZs including the 3-node AZ go dark). |

## Capacity & Sizing Math

Why must you **never** pump high-volume user data (like 80,000 ad impressions/second or shopping cart clicks) directly through a single Raft/etcd consensus group? Run the latency, IOPS, and NIC fan-out math:

| Consensus Resource Metric | Formula / Production Workload | 5-Node etcd Cluster Budget (3 AZs) |
|---|---|---|
| **Single-Region Quorum Commit RTT** | Client (`0.4ms`) + Cross-AZ RPC (`0.8ms`) + NVMe `fsync` (`0.7ms`) + Apply (`0.4ms`) | **`~2.3 ms` p50**, **`~8 ms` p99** (jumps to **`90–170 ms`** if stretched multi-region!) |
| **Pod Lease Heartbeat Write Rate** | `4,000` worker pods (`1` shared lease/pod, `15s` TTL renewed every `5s`) | **`800` renewals/s** (vs `16,000/s` if naively creating 1 lease per partition!) |
| **Safe Sustained Write Ceiling** | Batched `256B–1KB` proposals on dedicated NVMe (`p99 fsync < 2ms`) | **`10,000–15,000` writes/s** safe (`< 2,500/s` recommended for low tail jitter) |
| **Leader Outbound Replication NIC** | $(N - 1) = 4\text{ followers} \times (1,500\text{ writes/s} \times 2\text{ KB})$ | **`12 MB/s` (`96 Mbps`) steady**; **`4 GB` (`32 Gb`) spike** on full snapshot transfer |
| **MVCC Database Size Ceiling** | Compacted keyspace + `1h` watch revision window | Keep **`< 2–4 GB`** (`--quota-backend-bytes = 8GB` hard ceiling) |
| **Dedicated WAL Disk Spec** | Sequential sync `fsync` + snapshot writes | **`>= 3,000` provisioned IOPS NVMe**, p99 `wal_fsync < 10 ms` hard SLO |

1. **Quorum Commit Latency Floor & Disk `fsync` Budget**:
   - Every Raft write pays: Client → Leader (`0.4 ms`) → Leader local NVMe `fsync` in parallel with Follower cross-AZ RPC (`0.8 ms` network RTT + `0.7 ms` Follower NVMe `fsync`) → Leader state apply & response (`0.4 ms`) $\approx \mathbf{2.3\text{ ms}}$ minimum latency inside one region (and **85–170 ms** if stretched across Virginia, Oregon, and Frankfurt!).
   - Sequential batched `fsync` throughput on dedicated NVMe (`p99 fsync < 2ms`) caps a 5-node etcd group at roughly **10,000–25,000 small writes/second** (~256-byte values), with latency curving sharply upward above 12,000 writes/s.
2. **Sizing a Control Plane for 4,000 Worker Pods & 16,000 Partitions**:
   - Naive design: each of the 16,000 partitions maintains its own independent 3-second lease renewed every 1 second = **16,000 quorum writes/second**—saturating your etcd cluster doing nothing but renewing empty heartbeats!
   - Principal Architect design: bind **1 etcd Session Lease per worker pod** (`4,000 leases` total, `TTL = 15 seconds`, renewed every **5 seconds** over a single multiplexed gRPC keepalive stream), attaching each pod's 4 partition ephemeral keys to its single pod lease!
   - Resulting heartbeat rate: $\frac{4,000\text{ pods}}{5\text{ s}} = \mathbf{800\text{ lease keepalives/second}}$ (which etcd batches into WAL amortizing `fsync` calls), consuming **< 6% CPU and < 300 IOPS** on 4-vCPU NVMe etcd nodes!
3. **Leader Outbound Network Amplification & Snapshot Storm Math**:
   - In a 5-node cluster, the single **Leader** replicates every byte to **$N - 1 = 4$ Followers**.
   - Steady-state write stream of `1,500 proposals/s × 2 KB` = `3 MB/s` inbound → Leader transmits $4 \times 3\text{ MB/s} = \mathbf{12\text{ MB/s}}$ (`96 Mbps`) outbound.
   - *Snapshot Recovery Spike*: When a replaced empty node joins a cluster holding a **4 GB** MVCC database, the Leader must stream a **4 GB (`32 Gb`) snapshot** while keeping 100ms heartbeats alive! On a shared 1 Gbps (`125 MB/s`) NIC, streaming 4 GB unthrottled saturates outbound queues for 35+ seconds, **dropping follower heartbeats and triggering cascading leader elections**! Always provision **10 Gbps networking**, keep compacted etcd DB size **under 2–4 GB**, and add replacement nodes as **non-voting Raft Learners** first!

## Failure Modes: What Happens When You Skip This

### Consensus & Coordination Failure Matrix

| Failure Mode | Trigger | Operational Consequence | Architectural Fix |
|---|---|---|---|
| **Unfenced Zombie Split-Brain** | `14s` GC pause after local `if (isLeader)` check | Old + New leaders both write & double-execute payouts | Storage-enforced `WHERE fence_token <= $rev` |
| **Disruptive Isolate Storm** | Asymmetric packet loss on 1 node without `PreVote` | Healthy leader deposed every `1s` by higher `term` | Enable Raft `PreVote = true` & `CheckQuorum = true` |
| **Shared Disk `fsync` Stall** | Burstable cloud disk depleted by container log/pull I/O | `wal_fsync > 1s` → endless leader elections & API freeze | Dedicated provisioned-IOPS NVMe exclusively for WAL |
| **Two-DC `3 + 2` Deadlock** | Primary DC holding 3 of 5 voters loses power | DR site (`2` voters) cannot form `3`-vote majority | Always span **3 failure domains** (`2 + 2 + 1` witness) |

### Detailed Cascade Walkthroughs

- **Split-Brain Corruption From Unfenced Application Leases**:
  - *Trigger*: Singleton cron or stream workers acquire a Consul/etcd lock, check a local `boolean isLeader` flag in memory, and write directly to PostgreSQL or S3 *without* passing etcd's `ModRevision` fencing token.
  - *Exact Cascade*: OS page swap, container CPU throttling (`cfs_quota`), or JVM GC freezes `Pod A` for 14 seconds right after `if (isLeader)`. etcd expires the 10-second lease; `Pod B` acquires leadership and starts processing; `Pod A` thaws and executes its buffered SQL/API call out of order—overwriting `Pod B`'s rows and double-executing side effects.
  - *Architectural Fix*: Treat local `isLeader` checks purely as an optimization to save wasted work. Enforce safety at the **storage boundary** via monotonic fencing tokens (`WHERE fence_token <= $token`) or S3 conditional `If-Match: "<etag>"` writes.
- **Disruptive Isolate (Asymmetric Firewall Rule Thrashing Healthy Leaders)**:
  - *Trigger*: `Node 5` suffers an asymmetric packet drop: it *cannot receive* heartbeats from the healthy Leader (`Node 1`), **but its outbound packets still reach `Nodes 2, 3, 4`** (and Raft `PreVote` is disabled on an older/custom Raft setup).
  - *Exact Cascade*: Every 1,000 ms, `Node 5` times out, increments its `term` (`15 → 16 → 17...`), and sends `RequestVote`. Even though `Node 5`'s stale log can never win election, **Raft mandates that any Leader observing a higher `term` immediately step down to Follower!** Once per second, `Node 5` shoots down the healthy Leader, freezing cluster writes in an infinite election storm.
  - *Architectural Fix*: Ensure **`PreVote = true`** and **`CheckQuorum = true`** are active (default in etcd 3.5+). Under `PreVote`, `Node 5` asks peers *"Would you vote for me if I bumped term?"*; peers receiving live heartbeats from `Node 1` say `"No,"` preventing `Node 5` from incrementing its term!
- **Burstable Cloud Disk IOPS Exhaustion (`wal fsync` Starvation)**:
  - *Trigger*: etcd runs on shared cloud general-purpose disks (`gp2` / standard SSD) sharing IOPS credits with Docker image pulls and verbose JSON container logs.
  - *Exact Cascade*: A cluster deployment pulls 4 GB container images, draining disk burst credits. etcd `wal_fsync_duration_seconds` spikes from `1.5 ms` to `1,600 ms` (`> election-timeout 1000ms`). Followers assume the Leader died, new candidates also stall on `fsync` during vote persistence (`HardState`), quorum collapses, and Kubernetes control plane freezes.
  - *Architectural Fix*: Mount a dedicated local NVMe or provisioned-IOPS volume exclusively for `/var/lib/etcd`, set `ionice -c2 -n0` (highest best-effort or real-time disk priority) on the etcd daemon, and alert on `wal_fsync_duration_seconds` p99 `> 10ms`.
- **Two-Data-Center `3 + 2` Quorum Deadlock**:
  - *Trigger*: A company spans two physical data centers (`DC-1` + `DC-2`) and places 3 consensus voters in `DC-1` and 2 voters in `DC-2` (`5 voters total`), believing 5 nodes guarantees disaster survival.
  - *Exact Cascade*: Backhoe cuts fiber or power fails in `DC-1`. Surviving `DC-2` holds only **2 of 5 votes**—one vote short of the **3-vote majority**! Every service in `DC-2` blocks waiting on consensus quorum, defeating automatic DR failover completely.
  - *Architectural Fix*: Quorum consensus **requires 3 independent failure domains** (`2 + 2 + 1`, placing the single tie-breaker witness voter in a 3rd cloud zone/region) so losing *any single data center* always leaves $\ge 3$ communicating voters!

## 💡 Tips & Tricks

- **Architecture**: Decouple **control-plane election** from **data-plane streaming**. Use etcd/ZooKeeper once on startup or failure to elect which storage node leads a shard and mint `epoch = 42`, then flow 200,000 data-plane RPS directly to that shard leader carrying `epoch = 42`—never proxy bulk traffic through the consensus log!
- **Operations**: Always join replacement consensus nodes as **non-voting Raft Learners** (`etcdctl member add --learner`) first, and promote them to voting members (`member promote`) *only after* they finish streaming the Leader's snapshot! Adding an empty node directly as a full voter to a degraded `2-of-3` cluster momentarily shifts quorum from `2-of-3` to `3-of-4`—taking the cluster offline until the empty node catches up!
- **Latency**: If microservices read non-critical service-discovery keys at high QPS, serve watches or `Serializable` follower reads (`--consistency=s`) from all 5 nodes while reserving `Linearizable` quorum reads strictly for lock/fencing acquisitions.
- **Debug**: Chaos-test your leader-elected services with **`kill -STOP <leader_pid>`** (freeze process for 20 seconds, then `kill -CONT <leader_pid>`), not just `kill -9`! Crashing a pod cleanly never exercises zombie split-brain; freezing and thawing an active process immediately proves whether your storage fencing tokens actually work.
- **Sizing**: Multiplex watches over gRPC streams and coalesce high-churn worker status reports into your operational metrics store (Prometheus / ClickHouse) rather than updating etcd keys every second—keeping etcd purely for **membership, leases, and topology epochs**.

## ⚠️ Edge Cases & Gotchas

- **Reading the Raft Leader's Local RAM Alone Is NOT Linearizable**: If `Leader A` gets silently isolated by a network partition at `t = 0.0s`, `Nodes B, C, D` can elect `Leader B` and commit `x = 2` at `t = 1.1s` while `Leader A` hasn't realized it was deposed yet (`CheckQuorum` window still open). If `Leader A` serves a local memory read at `t = 1.2s` without confirming quorum, it returns stale `x = 1`! True linearizable reads use **Raft `ReadIndex`**: the Leader records its current `commit_index` and exchanges one fast lightweight heartbeat round-trip with a majority to prove it is *still* Leader before answering!
- **etcd `NOSPACE` MVCC History Brick Wall**: Because etcd maintains multi-version history for reliable `Watch` streams, updating a key 500 times/second without `--auto-compaction-retention` fills the default **2 GB** boltdb space quota in under two hours—tripping a cluster-wide `NOSPACE` alarm where even `DELETE` commands are rejected until an operator runs `etcdctl compact`, `defrag`, and `alarm disarm`!
- **Geo-Distributed Consensus Speed-of-Light Penalty**: Putting 2 voters in `us-east-1`, 2 in `eu-central-1`, and 1 in `ap-northeast-1` means every single proposal must cross the Atlantic (`~85 ms` RTT minimum). Keep single Raft groups inside one region (`< 2 ms` cross-AZ RTT) unless global region-loss RPO=0 outweighs 90ms write latency—or shard into **per-region Raft ranges** (as CockroachDB / Spanner geo-partitioning does).
- **VM Live-Migration Clock & Timer Stalls**: Cloud hypervisors occasionally pause guest VMs for 1–4 seconds during host maintenance live migration. Any homegrown lease protocol assuming *"my local stopwatch says 8 seconds remain on my 10-second lease, so nobody else could possibly hold it"* can fail if clock/timer accounting drifts across hypervisor pauses—another reason storage-enforced fencing tokens are non-negotiable.
- **Simultaneous Rolling Defragmentation Dropping Quorum**: Running `etcdctl defrag` acquires an exclusive lock on boltdb and blocks that member from answering heartbeats or votes for several seconds! Never run `defrag` across all members in parallel via Ansible/cron—always defrag **one follower at a time**, verifying cluster health before defragging the Leader last.
- **DNS / Load-Balancer Fronting Hiding Follower Readiness**: Pointing clients at a blind round-robin TCP load balancer instead of passing all 5 consensus endpoints to a smart Raft/etcd client SDK breaks fast leader redirection when an isolated node hangs TCP sockets without closing them.

### Production Consensus Pre-Launch Checklist

- **Odd Voter Count Across $\ge 3$ Failure Domains**: Confirm `1 + 1 + 1` (3 nodes) or `2 + 2 + 1` (5 nodes) across 3 independent AZs; never deploy 4 voters or `3 + 2` across only 2 data centers.
- **Dedicated WAL I/O Isolation**: Verify `/var/lib/etcd/member/wal` sits on dedicated provisioned-IOPS NVMe with Prometheus paging when `wal_fsync_duration_seconds` p99 exceeds `10 ms`.
- **Timeout Ratio Verification**: Confirm `election-timeout >= 10 × heartbeat-interval`, `PreVote = true`, and `--auto-compaction-retention` is enabled alongside `NOSPACE` quota headroom alerts at 60% usage.
- **End-to-End `SIGSTOP` Fencing Test**: Freeze the active leader worker with `kill -STOP` for `2 × lease_ttl`, let standby take over and commit, resume old leader with `kill -CONT`, and assert `0` stale writes accepted by storage!

## 🧠 Spot the Architecture Flaw

A payment clearinghouse deploys a **5-node etcd cluster** across two corporate data centers (`DC-East` and `DC-West`, connected by a 12 ms private WAN link) to coordinate singleton settlement workers:
- Node placement: **3 voting etcd nodes in `DC-East`**, **2 voting etcd nodes in `DC-West`**.
- Tuning: Wanting *"ultra-fast 150ms automatic failover,"* the team configures `heartbeat-interval = 50ms` and `election-timeout = 120ms`.
- Worker locking: Settlement workers acquire `/locks/ach-batch` (`10-second lease TTL`), check `if (lease.isValid())` in application memory, and immediately execute `UPDATE ach_batches SET status = 'SUBMITTED'` and upload NACHA files to the partner bank's SFTP server.

Identify **three critical architectural flaws** in this production design—spanning **disaster topology**, **Raft timing physics**, and **split-brain safety**—and specify the exact fix for each.

<details>
<summary>Check your reasoning</summary>

1. **Broken 2-DC Disaster Failover (`3 + 2` Placement)**:
   - Quorum for 5 nodes is **3 votes**. If `DC-East` (holding 3 voters) loses power or WAN connectivity, `DC-West` is left with only **2 votes**—it **cannot form a majority, cannot elect a leader, and cannot acquire `/locks/ach-batch`**! Automatic failover fails 100% of the time during a `DC-East` outage.
   - *Fix*: Deploy a **3rd independent failure domain** (for example, a lightweight cloud witness VM in a neutral region/AZ forming a **`2 + 2 + 1`** voter topology) so losing either `DC-East` or `DC-West` always leaves `2 + 1 = 3` live voters.
2. **Election Thrashing (`election-timeout = 120ms` vs `50ms` Heartbeat Over a `12ms` WAN)**:
   - `120ms` is only **$2.4\times$** the `50ms` heartbeat interval! Over a 12ms WAN link plus normal 10–30ms NVMe/OS jitter, dropping a single packet or experiencing one 70ms stall triggers constant spurious leader step-downs and re-elections every few seconds.
   - *Fix*: Raft requires `election-timeout >= 10 × heartbeat-interval`. Over a 12ms WAN, set `heartbeat-interval = 150ms` and `election-timeout = 1500ms`.
3. **Unfenced Zombie Worker Double-Submitting Bank NACHA Files**:
   - Checking `if (lease.isValid())` in worker RAM provides zero protection when a worker pauses (GC, swap, slow TCP handshake) for > 10 seconds right after the `if` statement. A second worker acquires `/locks/ach-batch`, and both workers upload duplicate NACHA settlement batches!
   - *Fix*: Extract etcd's monotonic `ModRevision` as a **fencing token**, require `UPDATE ach_batches SET fence_token = $rev, ... WHERE id = $id AND fence_token < $rev` before external submission, and embed the deterministic batch ID in the bank SFTP filename so duplicate file transfers are idempotently rejected.

</details>
