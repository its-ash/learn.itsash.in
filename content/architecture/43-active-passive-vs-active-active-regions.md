---
title: "Active-passive vs active-active regions"
description: "Plan for losing an entire location."
section: "High availability"
tags: ["high availability", "global router", "regional service", "data owner", "replica"]
---

# Active-passive vs active-active regions

Every executive asks for *"active-active multi-region with zero downtime and zero data loss"* until a Principal Architect puts the speed of light and write-conflict math on the whiteboard. Light through fiber between Virginia (`us-east-1`) and Frankfurt (`eu-central-1`) takes roughly **85–90 milliseconds round-trip**. If a user can update their account balance simultaneously in Virginia and Frankfurt, physics forces an inescapable choice: either every write pays 90+ ms waiting for cross-ocean quorum agreement before acknowledging success, or both regions accept writes locally in 5 ms and occasionally create conflicting realities—like spending the same $500 gift card twice before the undersea cable catches up.

Multi-region architecture is the discipline of surviving an entire regional catastrophe—a severed backbone fiber corridor, a broken regional cloud IAM/NAT control plane, or a regional power event—without corrupting authoritative state. Naive designs obsess over routing HTTP traffic across two regions (the easy 10% of the problem) while leaving **write authority, replication lag, cache warming, and fencing of the old primary** ambiguous (the 90% where catastrophic split-brain data loss occurs).

::request-flow{notes="Separate routing decisions from write authority.|Send traffic to a region with sufficient spare capacity.|Prevent the old writer from accepting competing updates.|Check the recovery position before promoting the copy." actions="Route,Write,Copy,Fail over" fork="1" branch="Region B" reason="Divert after failover" steps="Global router/Regional service/Data owner/Replica"}
::

::mask-matrix{title="What survives a full region outage per topology on the 12000 RPS workload" columns="Single-region, Warm Active-Passive, Sharded Home-Region, 3-Region Consensus" rows="Survives full region failure,bad;good;good;good|Worst-case RPO (1-5s / 0.5-3s / 0),idle;warn;warn;good|Worst-case RTO (2-8m / 1-4m / 2-15s),bad;warn;warn;good|p50 write commit latency (3-6ms / 40-85ms),good;good;good;warn|Compute multiplier (1.33x / 2x / 1.5x),good;warn;warn;good"}
::

**Quick thought experiment** · You run active-active compute in `us-east-1` and `us-west-2` (65 ms apart), both writing to their local PostgreSQL database with bidirectional asynchronous replication. Two family members sharing one airline loyalty account redeem 45,000 miles at the exact same second—one routed to Virginia, one to Oregon—from an account holding 50,000 miles. What happens when replication catches up 80 ms later?

<details>
<summary>Check your reasoning</summary>

Both regions saw `balance = 50,000 >= 45,000` locally, committed the ticket issuance, and decremented the balance. If the update wrote an absolute value (`SET miles = 5000`) with Last-Write-Wins timestamps, one 45,000-mile redemption vanishes for free and the account still holds 5,000 miles! Even with commutative delta operations (`miles = miles - 45000`), the balance drops to `-40,000`, violating a strict non-negative business invariant. Strict invariants require **single-owner write authority per record**—either pinning that account's writes to one home region or paying cross-region synchronous consensus RTT (Spanner / CockroachDB).

</details>

## Production Topology & Component Wiring

Production multi-region systems rarely fit a simplistic binary; experienced architects wire four concrete layers and pick one of three authoritative data ownership topologies:

### 1. Global Edge & Origin Steering (Cloudflare Anycast / AWS Global Accelerator + Route 53 ARC)
Terminates TLS at 300+ edge PoPs within 15 ms of the user. Static Anycast IPs absorb regional edge failures in sub-second BGP convergence without waiting on client DNS TTL caches, while L7 origin steering routes requests to `Region A` (`us-east-1`) or `Region B` (`us-west-2`) using regional health canaries and tenant shard headers.

### 2. Regional Stateless Compute & Cross-Invalidated Cache Tier
Each region runs an autonomous Kubernetes/ECS compute fleet behind regional Envoy ingress alongside a **regional Redis Cluster**.
- **Critical cache rule**: Local app writes in `Region A` cannot leave stale cached keys alive in `Region B`! A cross-region Change Data Capture stream (Debezium → MirrorMaker/Kafka or Aurora replica invalidation tailer) continuously purges or warms `Region B`'s Redis keys within 150–400 ms of every commit in `Region A`.

### 3. Three Authoritative Data Ownership Topologies
- **Topology A — Warm Active-Passive (Single Writer, Async Cross-Region Standby)**:
  - `Region A` serves 100% of writes through PgBouncer → Primary PostgreSQL/Aurora. WAL bytes stream asynchronously across the WAN (`100 ms – 2 s` lag) to a warm standby replica in `Region B`.
  - `Region B` either sits warm in standby or serves geo-local read-only traffic tolerant of 1-second staleness, keeping its connection pools and Redis caches warm for rapid promotion.
- **Topology B — Sharded Home-Region Active-Active (Cellular Single-Owner per Tenant)**:
  - Both `Region A` and `Region B` serve live read **and** write traffic 24/7! However, **each tenant or user shard has exactly one designated write-owner home region** (`tenant_east` writes in `us-east-1`; `tenant_west` writes in `us-west-2`).
  - Each region asynchronously replicates its owned shards to the peer region as a warm failover standby. You achieve 100% active hardware utilization, local `4 ms` single-region write latency, and **zero multi-master write conflicts**!
- **Topology C — Multi-Region Consensus or Conflict-Free AP Active-Active**:
  - **CP Consensus** (Google Cloud Spanner / CockroachDB across **3+ regions** like `us-east-1`, `us-central-1`, `us-west-2`): Any region can coordinate linearizable ACID writes (`RPO = 0`), paying 1 cross-region quorum RTT (`35–80 ms`) per commit.
  - **AP Eventual** (DynamoDB Global Tables / ScyllaDB `LOCAL_QUORUM`): Both regions accept writes to any key in `4 ms` locally and replicate asynchronously, resolving concurrent mutations via Last-Write-Wins (LWW) timestamps or CRDTs—ideal for shopping carts, playback position, and session state, forbidden for double-entry ledgers.

### 4. Third-Region Witness & Write-Fencing Control Plane
Never trigger automatic cross-region primary promotion from a 2-region heartbeat! A severed WAN link between Virginia and Oregon makes both regions healthy to the public internet while blind to each other. Safe failover requires either a **3rd witness region** (`etcd`/Raft quorum or AWS Route 53 Application Recovery Controller cluster) plus **explicit write fencing** (revoking the old primary's storage lease epoch) before `Region B` admits promoted writes.

### Step-by-Step Regional Promotion & Fencing Sequence

When `Region A` (`us-east-1`) experiences a genuine catastrophic failure, promoting `Region B` (`us-west-2`) safely follows an exact 6-step state transition:
1. **Quorum Verification (`T + 0s → 15s`)**: External synthetic probes from 3+ global vantage points plus the 3rd-region witness (`us-central-1`) confirm `Region A` ingress and data-plane loss—ruling out a false-positive backbone partition where `Region A` is still accepting public internet orders.
2. **Write Fencing of Old Primary (`T + 15s → 25s`)**: Control plane increments the global **monotonic epoch/fencing token** (`epoch = 41 → 42`) in the 3-region consensus registry and revokes `Region A`'s write routing control so late-recovering `Region A` nodes immediately step down to read-only mode upon seeing `epoch 42`.
3. **Replication Drain & LSN Checkpoint (`T + 25s → 35s`)**: `Region B` standby database applies every remaining received bytes in its local WAL relay buffer (`pg_last_wal_receive_lsn() == pg_last_wal_replay_lsn()`), logging its exact final LSN before promoting to read-write Primary under `epoch 42`.
4. **Non-Critical Load Shedding Activation (`T + 35s`)**: Feature flags in `Region B` flip background exports, heavy reporting, and non-essential batch workers to paused state, freeing 25% extra DB and compute headroom for incoming evacuated users.
5. **Anycast / Edge Origin Shift (`T + 35s → 50s`)**: Cloudflare Anycast / Route 53 ARC shifts traffic weights from `Region A` to `Region B` (`25% → 50% → 100%` over 15–30 seconds to avoid synchronized TCP/TLS handshake spikes).
6. **Post-Incident Timeline Realignment (Hours Later)**: Before `Region A` ever rejoins the topology, operators inspect any orphaned pre-crash WAL transactions (`epoch 41`) for customer reconciliation, run `pg_rewind` against `Region B`, and attach `Region A` purely as a follower replica until replication lag reaches `0 ms`.

## Technology Choices & Critical Parameters

Matching your storage engine's replication physics to business **RPO** (max acceptable data loss) and **RTO** (max acceptable downtime) prevents impossible SLA promises.

| Multi-Region Strategy & Stack | Write Latency | Typical RPO / RTO | Critical Operational Parameters | Failure / Limit Behavior |
|---|---|---|---|---|
| **Warm Active-Passive** (Aurora Global DB / Postgres Cross-Region Replica) | Local: `2–6 ms` (1 AZ sync RTT) | **RPO**: `0.5–5 s` (async WAL lag)<br>**RTO**: `1–8 min` | `wal_sender_timeout`, `max_slot_wal_keep_size`, Route 53 ARC routing control, manual/witness gate on unplanned promotion | Unplanned promotion loses WAL bytes still in flight over WAN; old primary must run `pg_rewind` or rebuild before rejoining. |
| **Sharded Home-Region Active-Active** (Regional Postgres/MySQL shards + Global Directory) | Home user: `2–6 ms`; roaming user write proxy: `+65 ms` | **RPO**: `0.5–3 s` for failed region's shards<br>**RTO**: `1–4 min` | Shard ownership directory cache `TTL: 5–10s`, monotonic fencing epoch per shard, cross-region CDC cache invalidation lag | Roaming user hitting non-home region has writes transparently proxied over internal backbone to home primary (+1 WAN RTT). |
| **3-Region Consensus Active-Active** (Cloud Spanner / CockroachDB) | Cross-region quorum: `35–85 ms` per commit | **RPO**: `0` (zero data loss)<br>**RTO**: `2–15 s` (Raft lease shift) | `SURVIVE REGION FAILURE`, leaseholder locality hints, clock uncertainty bound (`max_offset: 250ms`) | **Requires minimum 3 regions (or 2 regions + 3rd witness voter zone)!** A 2-region 50/50 split loses majority quorum if the wrong region fails. |
| **AP Eventual Active-Active** (DynamoDB Global Tables / Cassandra `LOCAL_QUORUM`) | Local: `2–8 ms` | **RPO**: `~1–2 s` conflict window<br>**RTO**: `< 15 s` (edge steering) | `LOCAL_QUORUM`, `chrony` NTP skew `< 10ms`, append-only event design or CRDT merge logic | Concurrent updates to the same key resolve silently by Last-Write-Wins wall-clock timestamp; clock drift overwrites newer updates! |

## Capacity & Sizing Math

Let us run the exact failover capacity, WAN bandwidth, and RPO data-at-risk math for a platform serving **12,000 peak RPS** (**9,600 read RPS** + **2,400 write RPS**) across North America.

### 1. Compute Headroom: The $2\times$ (2-Region) vs $1.5\times$ (3-Region) Rule
Cloud autoscalers cannot provision 150 fresh VMs in 45 seconds during a regional catastrophe when thousands of companies stampede the surviving region simultaneously. Warm pre-provisioned compute must absorb peak load immediately:

| Topology | Normal RPS / Region | RPS / Region After 1 Region Fails | Required Warm Capacity / Region | Fleet Provisioned Total (Overprovisioning Tax) |
|---|---|---|---|---|
| **2-Region Active-Passive (Cold/Pilot Standby)** | `12,000` / `0` | `12,000` (fails until autoscale!) | `12,000` + `12,000` warm if honest | `24,000 RPS` (`2.0×`, standby sits 100% idle) |
| **2-Region Active-Active** | `6,000` each | `12,000` on lone survivor | `12,000 RPS` per region (50% max normal load!) | `24,000 RPS` (`2.0×`, both regions verified live) |
| **3-Region Active-Active** | `4,000` each | `6,000` on each of 2 survivors | `6,000 RPS` per region (66.7% normal load) | **`18,000 RPS` (`1.5×` — saves 25% compute + native quorum!)** |

### 2. WAN Replication Bandwidth & Exact RPO Transaction Exposure
- Each of the **2,400 write RPS** modifies an average of **2.5 KB** of heap + B-tree index pages in PostgreSQL WAL (~3× write amplification over an 800-byte API payload).
- Continuous WAN replication stream:
  $$2,400\text{ writes/s} \times 2.5\text{ KB} = 6,000\text{ KB/s} \approx \mathbf{6.0\text{ MB/s}\ (48\text{ Mbps baseline},\ 240\text{ Mbps at }5\times\text{ batch peak})}$$
- Over a 65 ms Virginia-to-Oregon link with **400 ms** peak WAL flush/apply lag during checkpoints, the **committed bytes in flight** when a sudden blackout hits `us-east-1` equals:
  $$6.0\text{ MB/s} \times 0.4\text{ s} = \mathbf{2.4\text{ MB unreplicated WAL}} \approx \mathbf{960\text{ committed user writes}}$$
- Those ~960 writes received `HTTP 200 OK` in `us-east-1` milliseconds before the outage. Force-promoting `us-west-2` orphans those 960 writes unless reconciled from edge ingress journals or client idempotent retries.

### 3. Cold-Cache Database Multiplier Upon Regional Shift
- Normally, regional Redis absorbs **85%** of the `9,600 read RPS`, leaving the database with $9,600 \times 0.15 = \mathbf{1,440\text{ read QPS}}$.
- If `Region B` runs Active-Passive with an **un-warmed Redis cluster (`0%` hit rate)**, shifting traffic slams `Region B`'s newly promoted database with **9,600 read QPS + 2,400 write QPS = 12,000 QPS** (**$6.6\times$ normal DB read load**), crashing the promoted primary within seconds! Always continuously warm `Region B` Redis via CDC tailers or shadow read traffic.

## Failure Modes: What Happens When You Skip This

### 1. Split-Brain Dual Primaries During Backbone Partition
- **Trigger**: A transcontinental fiber cut severs private VPC peering between `us-east-1` and `us-west-2` for 4 minutes, while public internet users on the East Coast still reach `us-east-1` and West Coast users still reach `us-west-2`. An automated script inside `us-west-2` sees `us-east-1` unreachable and promotes `us-west-2` to primary.
- **Exact Cascade**: Both regions accept live writes simultaneously, issue colliding sequence IDs (`invoice_id = 884120` assigned to two unrelated buyers!), and double-spend shared inventory. Reconciling diverged relational timelines afterward takes days of forensic downtime.
- **Architectural Fix**: Gate promotion behind a 3-region consensus lease (or human break-glass + Route 53 ARC), enforce globally unique IDs (UUIDv7 or region-prefixed Snowflake IDs), and fence the old writer before admitting promoted writes.

### 2. Hidden Runtime Dependencies on the Dead "Primary" Region
- **Trigger**: Application pods and databases run active-active across `us-east-1` and `us-west-2`, while Docker container registries, Vault secret stores, OAuth JWKS public-key endpoints, or feature-flag origins live solely in `us-east-1`.
- **Exact Cascade**: `us-east-1` goes dark. `us-west-2` survives for 14 minutes until an OAuth public-key TTL expires or one pod restarts, attempts to fetch secrets/images from `us-east-1`, and blocks—cascading into a global outage across both regions!
- **Architectural Fix**: Enforce strict **regional autonomy (zero cross-region runtime calls for boot, auth, secrets, or config)**. Test this honestly by dropping all VPC egress packets between `Region B` and `Region A` during quarterly GameDays.

### 3. Cloud Control-Plane Coupling During Regional Incidents
- **Trigger**: `us-east-1` suffers an internal control-plane outage. Your failover automation tries to call the AWS IAM API or Route 53 `ChangeResourceRecordSets` control-plane API (historically hosted in `us-east-1`!) to shift DNS to `us-west-2`.
- **Exact Cascade**: Your failover script hangs or receives `500 InternalFailure` from the dead control plane, trapping 100% of users in the broken region even though `us-west-2` sits completely healthy!
- **Architectural Fix**: Never rely on **control-plane mutation APIs** during an emergency! Pre-provision Anycast health-steered origins or multi-cluster **data-plane** switches (like Route 53 Application Recovery Controller routing controls across 5 global endpoints).

### 4. Orphaned Timeline Corruption on Unprepared Failback
- **Trigger**: Two hours after failing over from `Region A` to `Region B`, `Region A` recovers and an operator restarts replication pointing `Region A` back at `Region B` without rewinding `Region A`'s storage.
- **Exact Cascade**: `Region A` still contains those `960` pre-crash WAL commits that never reached `Region B`, creating conflicting LSN timelines that immediately halt replication or silently corrupt secondary indexes.
- **Architectural Fix**: Fence `Region A` upon outage, run `pg_rewind` (or rebuild from `Region B` physical snapshot) to align `Region A` cleanly onto `Region B`'s promoted timeline, wait until replication lag hits `0 ms`, and execute a controlled zero-loss switchover (`RPO = 0` on planned failback!).

## 💡 Tips & Tricks

- **Architecture**: Prefer **Sharded Home-Region Active-Active** whenever business entities partition naturally by tenant, user, or geography—you avoid multi-master conflict anomalies and 80 ms consensus taxes while keeping both regions battle-tested under live production load every minute of the year.
- **Latency**: Decouple **read locality** from **write ownership**. Serve global reads from local regional replicas (`Region B`), and when a traveling user submits a rare profile mutation in `Region B`, proxy that single HTTP write over your warm internal backbone connection to `Region A` (`+65 ms`) and stamp a 5-second session cookie routing subsequent reads to `Region A` (or waiting for replica LSN catch-up) to preserve read-your-own-writes consistency ([consistency models](/architecture/36-consistency-models)).
- **Operations**: Evacuate an entire live production region **every quarter during business hours** while engineers are awake at their desks. Untested multi-region architectures harbor an average of 4–7 hidden single-region dependencies discovered only during real disasters.
- **Data Modeling**: Embed a `region_id` bitfield inside 64-bit Snowflake IDs or adopt **UUIDv7** everywhere from day one—eliminating cross-region auto-increment key collisions permanently.
- **Degradation**: Pair regional failover with automatic **feature shedding** ([circuit breakers and graceful degradation](/architecture/45-circuit-breakers-and-graceful-degradation)): disabling heavy background exports and non-critical analytics frees 25–35% of database CPU instantly on the surviving region.

## ⚠️ Edge Cases & Gotchas

- **Duplicate Cron Jobs, Outbox Workers, and Webhooks**: In Active-Passive deployments, accidentally leaving scheduled billing jobs or webhook dispatchers active in the standby region double-charges credit cards and sends duplicate notifications. Gate all background schedulers behind regional primary leadership leases.
- **Clock Skew Destroying Last-Write-Wins (LWW) Stores**: In DynamoDB Global Tables or Cassandra active-active clusters, if a node in `Region A` drifts **+150 ms ahead** on NTP wall time and writes `order_state = CREATED`, and 60 ms later `Region B` (accurate clock) writes `order_state = CANCELLED`, LWW silently discards `CANCELLED` because `Region A`'s future timestamp is numerically larger!
- **Data Sovereignty & GDPR Residency Breaches**: Failing over `eu-central-1` (Frankfurt) European customer PII into `us-east-1` (Virginia) violates strict data-residency laws and enterprise contracts. Pair failover regions **inside the same legal jurisdiction** (`eu-central-1` Frankfurt ↔ `eu-west-1` Ireland).
- **Rate-Limiter & Quota Multiplication**: Region-local Redis rate limiters allow an attacker or noisy tenant to consume `100%` of their quota in `Region A` *and* another `100%` in `Region B` (or suddenly drop legitimate API clients when all traffic concentrates into one region's local bucket limits unless tenant quotas follow routed traffic).
- **Persistent Connection Pinning Through Edge Failover**: Long-lived gRPC/WebSocket streams connected through L4 load balancers stay pinned to surviving sockets or blackholed NAT state unless `max_connection_age` or explicit health-triggered connection draining forces clean client reconnection.
- **Third-Party Egress IP Allowlist Rejections on Standby Region**: Enterprise banking, payment, and healthcare partners frequently restrict inbound API calls to an explicit **static NAT Gateway IP allowlist**. If your team registered `Region A`'s NAT Elastic IPs with the banking partner three years ago and forgot to register `Region B`'s NAT IPs (or test live transactions through them!), regional failover succeeds internally while 100% of external payment calls fail with `403 Forbidden IP`!

### Decision Matrix: Picking the Right Multi-Region Pattern

| Workload Archetype | Recommended Topology | Why This Wins |
|---|---|---|
| **B2B SaaS / Multi-Tenant CRM / Regional Banking** | **Sharded Home-Region Active-Active** | 99.9% of queries stay within one tenant/country; `4 ms` local writes, zero write conflicts, both regions exercised daily. |
| **Global Financial Ledger / Inventory With Cross-User Transfers** | **3-Region Synchronous Consensus (Spanner / CockroachDB)** | Strict `RPO = 0` serializability prevents double-spends across accounts anywhere on Earth without manual conflict repair. |
| **Media Streaming, Shopping Carts, User Preferences, IoT** | **AP Active-Active (`LOCAL_QUORUM` + CRDT / Append-Only)** | Ultra-low `4 ms` local writes worldwide; occasional 1-second merge conflicts resolve cleanly via set-union CRDTs. |
| **Monolithic Relational App Needing Regional DR on a Budget** | **Warm Active-Passive + Read-Replica Cache Warming** | Zero application sharding rewrite required; delivers `1–5s` RPO and `< 5m` RTO with predictable single-writer semantics. |

### Latency & Cost Breakdown: 2-Region vs 3-Region Topologies

Before committing to a multi-region cloud bill, compare the concrete monthly infrastructure multipliers and user-perceived write latencies side by side for our **12,000 RPS** reference workload:

| Architectural Dimension | Single Region (3 AZs) | 2-Region Warm Active-Passive | 2-Region Sharded Active-Active | 3-Region Consensus Active-Active |
|---|---|---|---|---|
| **Survives Full AZ Failure?** | Yes (`RPO = 0`, `RTO < 30s`) | Yes | Yes | Yes |
| **Survives Full Region Failure?** | **No** (total outage until DR restore) | Yes (`RPO: 1–5s`, `RTO: 2–8m`) | Yes (`RPO: 0.5–3s`, `RTO: 1–4m`) | **Yes (`RPO = 0`, `RTO: 2–15s`)** |
| **p50 Write Commit Latency** | `3–6 ms` | `3–6 ms` (primary region users) | `3–6 ms` (local home shard) | **`40–85 ms`** (cross-region Raft quorum) |
| **Provisioned Compute Multiplier** | `1.33×` (3-AZ `N+1`) | `1.6×–2.0×` (warm standby fleet) | `2.0×` (`50%` max load per region) | **`1.5×`** (`66.7%` max load across 3 regions) |
| **Cross-Region WAN Egress Bill** | `$0` | Moderate (`1×` WAL stream + CDC) | Moderate (`2×` bidirectional shard WAL) | **High (`3×–5×` Raft quorum + read lease traffic)** |
| **Operational Complexity** | Low | Medium (quarterly promotion drills) | Medium-High (tenant shard directory) | High (clock sync, locality tuning, schema locks) |

### Quarterly Regional Evacuation GameDay Checklist

Run this live verification sequence every 90 days to prove your multi-region topology works under real traffic rather than solely on architecture diagrams:
1. **Block All Cross-Region VPC Peering & Control-Plane Calls**: Apply network ACLs severing `Region A ↔ Region B` traffic and confirm `Region B` boots fresh pods, verifies JWTs, pulls container images, and reads secrets with **zero calls back to `Region A`**.
2. **Verify Fencing Under Simulated Split-Brain**: Attempt a synthetic write against the old demoted `Region A` writer after incrementing the global fencing epoch and confirm immediate rejection (`read_only_sql_transaction` / stale epoch error).
3. **Measure Cache Hit Ratio Across Shift**: Track `Region B` Redis hit ratio during the first 180 seconds of full traffic absorption and confirm CDC cache warming holds hit rate **`≥ 80%`** so promoted database CPU stays below `70%`.
4. **Execute Clean `pg_rewind` Failback**: Realign `Region A` onto `Region B`'s timeline, catch replication lag to `0 ms`, and execute a planned zero-data-loss switchover back to normal balance.

## 🧠 Spot the Architecture Flaw

An e-commerce company deploys **2-region Active-Active** across `us-east-1` and `eu-west-1` (85 ms RTT) to achieve *"zero-downtime regional survival and zero data loss (RPO = 0)."* Their setup:
- Global latency-based DNS (`TTL: 300s`) sends US users to `us-east-1` and EU users to `eu-west-1`.
- They deploy a **4-node CockroachDB consensus cluster** split evenly: **2 nodes in `us-east-1`** and **2 nodes in `eu-west-1`**.
- Each region runs **30 API pods** at **75% CPU utilization** during peak sales.

At peak Friday traffic, `us-east-1` loses network connectivity completely. **What happens to EU users in `eu-west-1`, and why does every single goal of this architecture fail simultaneously?**

<details>
<summary>Check your reasoning</summary>

1. **Total database cluster freeze (100% write & linearizable read outage in BOTH regions!)**: Raft/Paxos consensus requires a **strict majority ($\lfloor N/2 \rfloor + 1$)** of replicas to commit. In a 4-node cluster, majority quorum is **$3\text{ nodes}$**. When `us-east-1` goes dark, `eu-west-1` retains only **2 of 4 nodes**—not a majority! CockroachDB immediately halts all writes in `eu-west-1` too. Even-numbered or 2-region consensus splits cannot survive losing half the cluster; you **must deploy across 3 failure domains** (e.g., 3 nodes in `us-east-1`, 3 in `eu-west-1`, plus 3 nodes—or lightweight witness voter nodes—in a third region like `eu-central-1` or `us-east-2`).
2. **Compute overload on failover**: Even had the database survived, shifting US traffic onto `eu-west-1` doubles demand onto pods already running at **75% CPU** ($75\% \times 2 = \mathbf{150\%}$ saturation), triggering cascading queueing timeouts across all 30 pods. A 2-region failover fleet must stay below **45–50% peak utilization** per region.
3. **5-minute DNS blackout**: A `300s` DNS TTL leaves US clients blackholed for 5+ minutes instead of steering packets within seconds via Anycast edge routing.

</details>
