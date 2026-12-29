---
title: "Google Spanner and global writes"
description: "Understand the cost of consistent global state."
section: "Case studies"
tags: ["case studies", "client", "transaction leader", "replicated group", "commit visibility"]
---

# Google Spanner and global writes

Imagine operating a global banking ledger or cloud IAM permissions authority where a security administrator in New York revokes a compromised service account's API key at `09:00:00.100 UTC`, and `12 milliseconds` later an attacker in Frankfurt presents that exact token to a European read replica to exfiltrate customer snapshots. Under asynchronous multi-region replication (`Primary → Async Read Replicas`), the revocation WAL record is still crossing the Atlantic fiber cable — Frankfurt sees the key as valid and grants access! Worse, under active-active multi-primary eventual consistency, two simultaneous `$8,000` withdrawals in Virginia and Singapore against a `$10,000` balance both validate `$10,000 >= $8,000` locally and overdraw the ledger by `$6,000`.

For decades, conventional wisdom insisted you had to pick one: either keep strict ACID transactions on a single unsharded primary database (hitting a hard ceiling on write scale and regional survivability), or shard horizontally across regions with eventual consistency (surrendering cross-shard transactions and external ordering).

[Google's Spanner architecture](https://research.google/pubs/spanner-googles-globally-distributed-database-2/) shattered that false dichotomy — delivering **globally sharded, synchronously replicated SQL transactions with External Consistency (strict serializability: real-time causal order across the entire planet)** plus **lock-free global MVCC snapshot reads**.

How? By paying two non-negotiable physical prices explicitly: **wide-area Paxos consensus RTT on mutating commits** and **bounded clock-uncertainty Commit Wait powered by dedicated GPS + rubidium atomic clock hardware (`TrueTime`)**.

> **Quick Thought Experiment**: If you synchronize standard Linux servers across Virginia, Frankfurt, and Tokyo using ordinary NTP pools, can you assign `Date.now()` timestamps to distributed transactions on independent shards and guarantee global external consistency without cross-shard locking?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **No!** Standard NTP over variable network paths cannot guarantee a hard upper bound on instantaneous clock drift (asymmetric routing congestion or quartz drift routinely skews hosts by `10 ms – 250 ms+` without detection). If Shard A commits Transaction $T_1$ at local clock `100.050` (`actual UTC = 100.010`), notifies the client, and the client immediately triggers Transaction $T_2$ on Shard B whose clock lags at `100.020`, $T_2$ gets timestamp `100.020 < 100.050`! Any snapshot read at `100.030` sees the *effect* ($T_2$) without seeing its *cause* ($T_1$) — breaking causality and financial audit invariants! Spanner prevents this by exposing a **guaranteed physical error bound $[earliest, latest]$** via hardware TrueTime and **waiting out the uncertainty window ($2\varepsilon$)** before releasing commit visibility.
>
> </details>

::request-flow{notes="Submit a transaction against related records.|Choose the owner near the dominant write workload.|Account for remote coordination before promising a deadline.|Expose results under the chosen consistency contract." actions="Submit,Agree,Commit,Agree,Commit" fork="2" branch="Second group" reason="Coordinate another partition" steps="Client/Transaction leader/Replicated group/Commit visibility"}
::

::scale-bars{title="Spanner commit path at a glance" bars="Paxos quorum votes,60,3 of 5 voting replicas|TrueTime uncertainty,30,3 ms of the 10 ms bound|Commit wait held,60,6 ms of the 10 ms bound|Local snapshot read,1.8,3 ms of the 170 ms WAN hop"}
::

## Production Topology & Component Wiring

A Spanner-class distributed SQL deployment (Google Cloud Spanner, or open-source architectural cousins CockroachDB and YugabyteDB using Hybrid Logical Clocks) composes **Two-Phase Locking (2PL)** and **Two-Phase Commit (2PC)** *on top of* **multi-region Paxos/Raft consensus splits**:

### 1. Location-Aware Smart Client & Warm Session Pool
**Stateless App Pod → Persistent gRPC Session Pool → Direct Split Leader Routing**
- Unlike PostgreSQL apps funneling through PgBouncer into one monolithic host, Spanner clients hold a pre-warmed pool of multiplexed gRPC sessions (`min_sessions = 100–400` per pod) alongside a continuously refreshed **key-range location cache**.
- When the app begins a transaction on `account_id = '8f3a...'`, the client library hashes/maps that primary key prefix straight to the network address of the **Paxos Leader** currently owning that specific key-range split, saving intermediate proxy hops.

### 2. Dynamic Key-Range Splits & Interleaved Directory Hierarchy
**Table Keyspace → Horizontal Splits (`~512 MB – 4 GB`) → 5-Way Multi-Region Paxos Groups**
- Tables divide lexicographically by primary key into thousands of independent **splits (tablets)**.
- Using **`INTERLEAVE IN PARENT`**, child rows (e.g., `LedgerEntries(account_id, entry_id)`) are physically co-located inside the **exact same split files and Paxos group** as their parent row (`Accounts(account_id)`), keeping parent-child mutations local to a single split!
- Each split forms its own independent **Paxos consensus group** replicated across **5 voting zones/regions** (for example: `2` replicas in `us-east1`, `2` replicas in `us-central1`, and `1` voting witness replica in `us-west1`, plus optional non-voting read-only replicas in Europe and Asia). One replica holds an active `~10-second` **Paxos Leader Lease**.

### 3. Single-Split Read-Write Path (Wound-Wait 2PL + Paxos Quorum)
**App → Paxos Leader → Wound-Wait Lock Table → Parallel Paxos Log Replication (`3 of 5`)**
- Inside a Read-Write transaction touching keys within one split, reads go to the split's **Paxos Leader** and acquire shared **Two-Phase Locks (2PL)** (using **Wound-Wait** deadlock prevention: older transactions preempt/abort younger lock holders, preventing cyclic deadlocks across the WAN!).
- Mutations buffer inside the client/session until `COMMIT`. At `COMMIT`, the leader acquires exclusive write locks, chooses a monotonically increasing commit timestamp **$s \ge TT.\text{now}().\text{latest}$**, and streams the mutation log in parallel to all voting replicas. As soon as a **majority quorum (`3 of 5` replicas)** persists the Paxos entry to SSD, durability is guaranteed even if an entire geographic region loses power!

### 4. Hardware TrueTime & The Commit-Wait Invariant
**Datacenter GPS + Rubidium Atomic Time Masters → Local Daemon (`ε ≈ 1–7 ms`) → Commit Wait Gate**
- Every Google datacenter runs dedicated **Time Master** appliances equipped with orthogonal failure modes: **GPS roof antennas** (vulnerable to RF jamming/antenna faults) and **rubidium atomic clocks** (immune to GPS faults, ultra-low drift).
- Every storage machine's time daemon polls multiple Time Masters across rooms every ~30 seconds, bounding local physical clock uncertainty $\varepsilon$ (epsilon) to **`1 ms – 7 ms`** (`avg ~3 ms`). Calling `TT.now()` returns a guaranteed time interval **`[earliest, latest]`** of width $2\varepsilon$ guaranteed to bracket true physical UTC.
- **The Magic Trick (Commit Wait)**: Even after Paxos quorum completes, the leader **refuses to release 2PL locks or reply `COMMIT OK` to the client until $TT.\text{now}().\text{earliest} > s$** (waiting at most $2\varepsilon \approx 2\text{–}10\text{ ms}$, often partially overlapped with WAN Paxos replication!).
- Because true physical time is now *provably past $s$*, any subsequent transaction $T_2$ started anywhere on Earth after $T_1$ returns is mathematically guaranteed to observe $TT.\text{now}().\text{latest} > s$ and assign $s_2 > s$ — enforcing **global external consistency with zero clock-communication messages between unrelated shards**!

### 5. Cross-Split Distributed 2PC & Lock-Free Global MVCC Snapshot Reads
**Multi-Split 2PC Coordinator (Paxos-Backed!) + Local Replica MVCC Safe-Time Reads**
- **Cross-Split Writes**: When a transaction spans Split 12 (`Sender`) and Split 89 (`Receiver`), one split's Paxos Leader acts as **2PC Coordinator** and the other split's Paxos Leader acts as **2PC Participant**. Crucially, *every* 2PC `PREPARE` and `COMMIT` state record is replicated across **that split's 5-way Paxos group** — eliminating classical 2PC's fatal single-coordinator crash blocking flaw! Coordinator picks final $s = \max(s_{\text{prepared\_groups}})$ and executes Commit Wait.
- **Lock-Free Read-Only Snapshots**: Because every historical MVCC cell carries an exact externally consistent TrueTime timestamp $s$, any **Read-Only Transaction** at timestamp $t_{\text{read}}$ acquires **zero locks** and never blocks writes! If requested with **bounded staleness (`exact_staleness = 15s`)**, a Tokyo user reads directly from a local Tokyo read-only replica (`< 3 ms` RTT) as long as the Tokyo replica's Paxos replication stream (`t_safe`) has advanced past `now - 15s`!

## Technology Choices & Critical Parameters

| Architectural Dimension | Production Engine / Topology | Critical Operational Parameters | Limit / Misconfiguration Consequence |
| :--- | :--- | :--- | :--- |
| **Time & Uncertainty Engine** | **Google Cloud Spanner** (`TrueTime` GPS + Atomic hardware) vs **CockroachDB / YugabyteDB** (`HLC` over NTP / AWS PTP Hardware Clock) | Spanner $\varepsilon \approx 1\text{–}7\text{ ms}$ (deterministic commit wait); CockroachDB `max-offset = 250ms` (`20–50ms` with AWS Time Sync PTP hardware clock) | Without bounded hardware clocks, software HLC databases shift the uncertainty penalty onto **reads**: any read encountering a row written inside `[t_read, t_read + max_offset]` must **abort and restart** (`ReadWithinUncertaintyIntervalError`), and any node drifting past `max-offset` **panics and self-terminates** to preserve consistency! |
| **Multi-Region Voting Layout** | **2-2-1 Asymmetric Quorum** (`2` US-East + `2` US-Central + `1` US-West Witness) vs **1-1-1 Intercontinental** | `default_leader = us-east1`; quorum = `3 of 5` votes; witness stores Paxos log only; read-only replicas in EU/APAC | Spreading 3 voting replicas across Virginia, Frankfurt, and Tokyo forces *every single write* to pay `85–170 ms` ocean-crossing fiber RTT. A `2 + 2 + 1` layout (`us-east1` ↔ `us-central1` RTT `~18 ms`) commits 3-of-5 quorum in **`~20–25 ms`** while surviving complete loss of any entire US region! |
| **Primary Key & Split Co-Location** | **UUIDv4 / Hash-Prefixed PKs** + **`INTERLEAVE IN PARENT`** | Leading PK entropy: uniform across `0x00..0xFF`; split auto-divide threshold `4 GB` or high load; parent-child shared PK prefix | Using `AUTO_INCREMENT`, `SERIAL`, or leading `created_at` timestamps routes **100% of global inserts to 1 single rightmost Paxos leader**, collapsing a 200-node database down to a 1-node CPU bottleneck! |
| **Read Consistency Contract** | **Strong Read** vs **Bounded Staleness (`exact_staleness = 10s–15s`)** | Strong read checks Paxos leader lease (WAN RTT from remote continents); `exact_staleness = 15s` serves 100% locally (`1–3 ms`) | Calling default `Strong` reads from Sydney pods when the Paxos leader is pinned in Virginia adds a **`210 ms` trans-Pacific lease-check round-trip** to every single `SELECT`. |
| **Transaction Mode Declaration** | **Explicit `ReadOnlyTransaction`** vs **`ReadWriteTransaction`** | Mark all non-mutating queries `READ ONLY`; interactive `ReadWrite` duration target **`< 20 ms`**; one-shot `Mutations` / batch DML | Running an unmarked `SELECT` analytics report inside a default `ReadWrite` context acquires **pessimistic 2PL shared locks** on the Paxos Leader, blocking customer checkouts and triggering wound-wait aborts! |

## Capacity & Sizing Math

Let us work out the **speed-of-light latency math** and **cluster compute/storage sizing** for a global payment & IAM entitlement platform processing **25,000 multi-region transactional writes/sec**, **180,000 global reads/sec**, and storing **12 TB of relational records**.

### Step-by-Step Physics & Concurrency Derivation

1. **Why Commit Wait ($2\varepsilon$) Overlaps With Wide-Area Paxos**:
   - A common misconception is that Spanner waits for WAN Paxos (`18 ms`) *and then* sleeps an extra full $2\varepsilon$ (`10 ms`).
   - In reality, the Paxos Leader picks commit timestamp $s = TT.\text{now}().\text{latest}$ (`t_0 + ε`) **at the start of Paxos replication**! While the Paxos vote packets travel across `18 ms` of fiber between `us-east1` and `us-central1`, physical wall-clock time is *already ticking past $s$*!
   - When $\varepsilon = 3\text{ ms}$ ($2\varepsilon = 6\text{ ms}$) and WAN Paxos takes `18 ms`, $TT.\text{now}().\text{earliest}$ has *already* passed $s$ (`18 ms > 6 ms`) by the moment the 3rd Paxos ack returns — meaning **TrueTime Commit Wait adds `0 ms` of extra sleep on top of a `18 ms` regional WAN quorum**, and only adds residual wait if $\varepsilon$ spikes or quorum is local intra-AZ (`1.5 ms < 6 ms`)!
2. **Why Multi-Region Clusters Must Be Sized at `<= 45%` Steady-State CPU**:
   - In a `2 (us-east1) + 2 (us-central1) + 1 (us-west1)` topology, `us-east1` serves `100%` of Paxos leadership plus local `us-east1` reads. If a hurricane or BGP catastrophe knocks `us-east1` completely offline, `us-central1` must instantaneously absorb `100%` of write leadership *plus* all displaced `us-east1` application reads! Running at `75%` steady CPU guarantees an instant `150%` overload meltdown during the exact regional disaster you paid Spanner to survive!

| Dimension | Worked Calculation & Physical Constants | Production Budget / Sizing Target |
| :--- | :--- | :--- |
| **Speed-of-Light Fiber Baseline** | Refractive index of glass slows light to $\approx 200\text{ km/ms}$ (`~10 ms` round-trip per `1,000 km` great-circle + routing hops) | `us-east1 ↔ us-central1`: **`18 ms` RTT**; `us-east1 ↔ eu-west1`: **`80 ms` RTT**; `us-east1 ↔ ap-northeast1`: **`170 ms` RTT** |
| **Single-Split Co-Located Write (`2-2-1` US Topology)** | Local App → `us-east1` Leader (`1 ms`) + 2PL lock & WAL (`2 ms`) + Parallel 3/5 Paxos quorum (`2` in `us-east1` + fastest `1` in `us-central1` = `18 ms`, overlapping $2\varepsilon = 6\text{ ms}$ Commit Wait!) | **`~22–26 ms` p99 commit latency** with zero-RPO regional disaster survival! |
| **Cross-Continent Unco-Located 2PC Write (Anti-Pattern)** | Frankfurt App → Virginia Leader (`80 ms` RTT) + 2PC `PREPARE` to Tokyo Participant Split (`170 ms` RTT + `20 ms` quorum) + 2PC `COMMIT` ack | **`> 275 ms` minimum physics floor** (impossible inside a `100 ms` API SLA!) |
| **Hot-Row Lock Serialization Limit** | One single hot row (`merchant_balance`) holds exclusive 2PL lock across `25 ms` WAN Paxos commit: $\text{Max TPS} = 1,000\text{ ms} \div 25\text{ ms}$ | **Hard physical cap of `40 commits/sec` per single row!** (Must shard hot counters across `128` sub-slots $\rightarrow 5,120\text{ TPS}$) |
| **Storage Footprint Across Replicas** | $12\text{ TB}$ logical $\times 1.35$ (7-day MVCC version retention for point-in-time reads) = `16.2 TB/copy` $\times$ (`4` full voting copies + `0.15` witness log + `2` EU/APAC read-only copies) | **`~99.6 TB` total replicated NVMe SSD** |
| **Failover-Safe Compute Provisioning** | Peak load (`25k writes/s` + `180k reads/s`) requires `~11` regional 16-vCPU compute nodes at `80%` limit; **multi-region rule requires $\le 45\%$ steady CPU** so losing all of `us-east1` shifts 100% of leadership to `us-central1` safely | Provision **`24` compute nodes/units per primary voting region** (`~42%` steady CPU $\rightarrow$ `~78%` post-region-failover CPU, zero brownout) |

## Failure Modes: What Happens When You Skip This

### 1. Monotonic Primary Key Hotspot (100 Nodes Idle, 1 Node Melting)
- **Trigger**: A team lifts-and-shifts a PostgreSQL schema (`id BIGSERIAL PRIMARY KEY` or `created_at TIMESTAMP` leading PK) onto Spanner or CockroachDB and launches at `25,000 inserts/sec`.
- **Exact Cascade**: Because splits partition rows by sorted key ranges (`[1..500,000]`, `[500,001..1,000,000]`, `[1,000,001..∞)`), **100% of newly generated sequential keys land inside the single highest split `[max..∞)`** — owned by **one single Paxos Leader VM**! Even when load-based splitting divides that range in half, all new inserts immediately hit the upper half `1 millisecond` later. Ninety-nine nodes sit at `3%` CPU while 1 node pins at `100%` CPU, queues 2PL locks, and rejects traffic with `504 Deadline Exceeded`.
- **Architectural Fix**: Always lead high-throughput primary keys with a **UUIDv4**, a **computed hash-shard column** (`shard_id = MOD(FARM_FINGERPRINT(entity_id), 64)`), or a **bit-reversed sequence** so inserts distribute uniformly across all splits and all Paxos leaders immediately.

### 2. Single-Row Hot Counter Lock Convoy Across WAN Quorums
- **Trigger**: Every payment transaction on a flash-sale event updates a single summary row (`UPDATE event_campaigns SET tickets_sold = tickets_sold + 1 WHERE campaign_id = 'world_cup_final'`) at `1,500 TPS`.
- **Exact Cascade**: On a single-box local Postgres instance (`0.2 ms` local NVMe fsync), one hot row can squeeze through a few thousand serial updates per second. On a multi-region Paxos database where every commit holds the exclusive 2PL lock for **`25 ms`** (wide-area quorum RTT + Commit Wait), Little's Law caps that row to **$1,000 \div 25 = 40\text{ TPS}$**! The other `1,460 TPS` collide in the Wound-Wait lock manager, trigger cascading transaction aborts and exponential retry loops, burn 100% of CPU rolling back aborted attempts, and drop effective ticket sales near zero.
- **Architectural Fix**: Eliminate single-row hot counters by **slot-sharding** (`PRIMARY KEY (campaign_id, slot_id)` where `slot_id = random(0..63)` pre-allocated with `1/64th` of ticket quota each — scaling single-campaign throughput from `40 TPS` to `2,560 TPS`), aggregating totals via lock-free MVCC snapshot `SUM(tickets_sold)`.

### 3. Global Secondary Index Hidden 2PC Explosion
- **Trigger**: Engineers carefully interleave `Orders` inside `Users` (`PRIMARY KEY (user_id, order_uuid)`) so order creation is a fast single-split Paxos commit (`24 ms`). Later, a developer adds five convenient global secondary indexes (`idx_orders_status`, `idx_orders_created_at`, `idx_orders_merchant`, `idx_orders_currency`, `idx_orders_coupon`).
- **Exact Cascade**: Secondary indexes in distributed SQL are stored as **hidden tables partitioned by the indexed column**! That means `idx_orders_created_at` is a monotonic timestamp hotspot on a remote split, and *every single `INSERT INTO Orders`* now silently executes a **6-way distributed Two-Phase Commit across 6 different Paxos groups**! Write latency triples, CPU consumption multiplies `5×`, and `idx_orders_created_at` throttles the entire table.
- **Architectural Fix**: Prefix secondary indexes with the parent shard/tenant key (`CREATE INDEX idx_user_status ON Orders(user_id, status), INTERLEAVE IN Users`) whenever queries are tenant-scoped, prepend hash shards to global timestamp indexes, and ruthlessly prune unused global indexes on write-heavy tables.

### 4. Interactive N+1 ORM Queries Holding WAN 2PL Locks Open
- **Trigger**: Inside a single Read-Write transaction from a pod in `us-west1` talking to a `us-east1` Paxos Leader (`62 ms` RTT), an ORM executes `SELECT user`, then loops over 10 cart items issuing 10 sequential `SELECT product_rule` statements before issuing `INSERT order` and `COMMIT`.
- **Exact Cascade**: Twelve sequential wide-area round-trips take **$12 \times 62\text{ ms} = 744\text{ ms}$** — and the transaction holds pessimistic **2PL locks on the `user` and `product_rule` rows for the entire `744 ms`**! Any concurrent request touching those shared rows blocks or triggers Wound-Wait aborts, destroying database concurrency.
- **Architectural Fix**: Co-locate write-heavy stateless application workers in the **same region as `default_leader` (`us-east1`)**, batch all reads inside a single parallel/JOIN SQL statement (`1` RTT instead of `11`), and never run external HTTP calls or slow loops inside an open `ReadWriteTransaction`.

## 💡 Tips & Tricks

- **Topology**: Use the **5-replica `2 + 2 + 1` asymmetric quorum** (`2` voting replicas in Primary Metro A, `2` voting replicas in Nearby Metro B `15–20 ms` away, `1` witness replica in Metro C). You survive the total destruction of any entire metro region with **zero data loss (`RPO = 0`)** while paying only `~20 ms` quorum latency instead of `100+ ms` intercontinental latency!
- **Geo-Partitioning**: For multi-national SaaS apps (GDPR EU users vs US users vs APAC users), use **Row-Level Geo-Partitioning / Placement Policies** (`placement_key = 'eu' | 'us' | 'apac'`). EU rows live on EU-leader Paxos groups (`2` Frankfurt + `2` Amsterdam + `1` London), giving European users `20 ms` local writes *and* strict data residency inside one unified global SQL schema!
- **Latency**: Pass **`exact_staleness = 15s`** on global product catalogs, user dashboards, and analytics feeds. Local read-only replicas in Sydney, Tokyo, São Paulo, and Mumbai answer in **`2 ms` with zero leader traffic and zero locks**, while still returning a **100% transactionally consistent MVCC point-in-time snapshot** (no torn foreign keys!).
- **Read-Your-Own-Writes**: When a user mutates state (producing `commit_timestamp = T_commit`) and redirects to a read endpoint, avoid forcing every global read to be `Strong`: store `T_commit` in the user's session cookie/header and execute a local replica read once the local replica's `t_safe >= T_commit` (falling back to a strong read *only* during the few milliseconds right after the user's own mutation!).
- **Operations**: Pre-warm your Spanner gRPC **`SessionPool` (`min_sessions = 200`)** inside your container startup hook *before* Kubernetes marks the pod `Ready`, so scale-out events never stall live requests behind session-creation handshakes.

## ⚠️ Edge Cases & Gotchas

- **Clock Drift Panics in Software-Clock Distributed SQL (CockroachDB / YugabyteDB)**: If you self-host an HLC-based Spanner derivative on VMs without dedicated hardware TrueTime and pause a VM (live hypervisor vMotion migration, noisy CPU steal, or blocked UDP port `123` NTP), the VM's clock can jump `600 ms` out of sync. Exceeding `max-offset` (`default 500 ms`) forces the database daemon to **immediately `FATAL` crash itself** to prevent stale lease split-brain! Always configure hardware-assisted PTP (`AWS Time Sync / GCP VirtIO PHC`), disable live VM migration pauses on DB nodes, and alert when clock offset exceeds `20%` of `max-offset`.
- **Large Bulk Deletions / Backfills Exceeding Transaction Mutation Limits**: Spanner enforces strict per-transaction mutation limits (`e.g., 40,000–80,000 mutated cells` including secondary index entries!) because buffering gigabytes inside one 2PL/Paxos commit stalls leader memory and replication queues. Always chunk bulk backfills and TTL purges into **Partitioned DML** or `1,000-row` batched transactions (or use native declarative `ROW DELETION POLICY` background TTLs).
- **Schema `ALTER TABLE` Index Backfills Aren't Instant**: While adding a nullable column is metadata-only (`O(1)`), creating a new global secondary index on a `12 TB` live table must scan historical splits, write index splits, and verify consistency across TrueTime epochs over hours — consuming background disk IOPS and storage quota. Never trigger heavy index builds when cluster CPU already exceeds `55%`.
- **Witness Replicas Cannot Serve Local Reads**: In a `2 (US-East) + 2 (US-Central) + 1 Witness (US-West)` topology, the US-West Witness stores only Paxos voting logs to break quorum ties — it holds **zero full SSTable data**! If you deploy application pods in `us-west` expecting fast `2 ms` local stale reads, they will cross the continent to `us-central` (`45 ms` RTT) unless you also provision a full **Read-Only Replica** in `us-west`.
- **Foreign Key Enforcement Adds Hidden Remote Split Reads**: Even when tables aren't interleaved, declaring cross-table `FOREIGN KEY` constraints forces every child `INSERT` to acquire a shared 2PL lock on the referenced parent row — silently introducing a remote split round-trip on every write if the parent lives in another split!
- **Aborted Transaction Retry Backoff**: Because Wound-Wait 2PL aborts younger conflicting transactions under contention, Spanner client SDKs automatically retry aborted `ReadWriteTransaction` closures. Ensure your transaction closure is **100% free of non-idempotent external side effects** (never publish a Kafka event or send an email inside the retryable transaction closure!).

## 🧠 Spot the Architecture Flaw

A global e-wallet company deploys a distributed SQL database across **3 voting regions**: `1` replica in **Virginia (`us-east`)**, `1` replica in **Frankfurt (`eu-central`)**, and `1` replica in **Tokyo (`ap-northeast`)** (`3-way Paxos quorum`, majority = `2 of 3`, `default_leader = Virginia`). Fiber round-trip times are **`85 ms`** (`Virginia ↔ Frankfurt`) and **`170 ms`** (`Virginia ↔ Tokyo`).

Their Tokyo payment API pod (`ap-northeast`) promises merchants a **`110 ms` p99 response SLA**. On every `POST /pay` (`12,000 TPS` global peak), the Tokyo pod opens a `ReadWriteTransaction` and runs:
1. `SELECT balance, kyc_tier FROM wallets WHERE wallet_id = $1`
2. Checks `balance >= amount` in Tokyo Go code
3. `UPDATE wallets SET balance = balance - $2 WHERE wallet_id = $1`
4. `INSERT INTO wallet_tx_log (tx_seq_id, wallet_id, amount) VALUES (nextval('global_seq'), $1, $2)` (separate non-interleaved table with monotonic `tx_seq_id` primary key)
5. `COMMIT`

**Prove mathematically using fiber round-trips why a `110 ms` p99 is physically impossible even at `1 TPS`, and explain why throughput collapses completely well below `12,000 TPS`.**

<details>
<summary>Check your reasoning</summary>

1. **Speed-of-Light Round-Trip Proof (`> 595 ms` Minimum Floor vs `110 ms` SLA!)**:
   - Because `default_leader` is in Virginia (`170 ms` RTT from the Tokyo Go pod) and every statement inside an interactive `ReadWriteTransaction` must acquire 2PL locks on the leader:
     - Step 1 (`SELECT`): Tokyo Pod ↔ Virginia Leader = **`170 ms`**
     - Step 3 (`UPDATE`): Tokyo Pod ↔ Virginia Leader = **`+170 ms`**
     - Step 4 (`INSERT`): Tokyo Pod ↔ Virginia Leader = **`+170 ms`**
     - Step 5 (`COMMIT`): Virginia Leader runs **2PC** across `wallets` and non-interleaved `wallet_tx_log`, replicating Paxos entries to the nearest majority peer (Frankfurt, **`+85 ms` RTT**) + TrueTime Commit Wait (`~6 ms`), before returning final ack to Tokyo!
   - **Pure fiber transit alone consumes $170 + 170 + 170 + 85 = \mathbf{595\text{ ms}}$** — exceeding the `110 ms` SLA by **`5.4×`** before `1 microsecond` of CPU or disk work runs!
2. **Monotonic `nextval('global_seq')` Split Hotspot Collapse**:
   - Leading `wallet_tx_log`'s primary key with a monotonic sequence forces **all `12,000 inserts/sec` onto one single rightmost split leader**, where `85 ms` trans-Atlantic Paxos + 2PC lock contention throttles throughput to a trickle and triggers Wound-Wait abort storms.

**The Fix**:
- Adopt **Geo-Partitioned `2-2-1` Regional Quorums**: place Japanese wallets on an APAC leader topology (`2` Tokyo + `2` Osaka/Seoul `~12 ms` RTT + `1` Singapore witness) with the Tokyo API pod co-located right inside Tokyo (`< 1 ms` pod-to-leader!).
- **Interleave** `wallet_tx_log` under `wallets` (`PRIMARY KEY (wallet_id, tx_uuid)` using `UUIDv4` instead of `global_seq`) so both records live in the **exact same split** (eliminating cross-split 2PC!), and execute the conditional balance debit + log insert in **1 batched round-trip** — dropping total p99 commit latency from `> 600 ms` down to **`~22 ms`**!

</details>

### TrueTime Commit-Wait Timeline Trace (`ε = 3 ms`, Regional Quorum RTT `= 18 ms`)

| Millisecond Clock (`UTC`) | Action Inside `us-east1` Paxos Leader & `us-central1` Voters | TrueTime Window `[earliest, latest]` |
| :--- | :--- | :--- |
| **`t = 0.0 ms`** | Client sends `COMMIT`; Leader acquires exclusive 2PL write locks | `[997.0 ms, 1003.0 ms]` ($\varepsilon = 3\text{ ms}$) |
| **`t = 0.2 ms`** | Leader picks commit timestamp **$s = 1003.0\text{ ms}$** ($\ge latest$) and sends Paxos log to 4 peers | `[997.2 ms, 1003.2 ms]` |
| **`t = 1.6 ms`** | Local `us-east1` peer acks (`2 of 5` votes); waiting for 3rd majority vote across fiber | `[998.6 ms, 1004.6 ms]` |
| **`t = 18.4 ms`** | Fastest `us-central1` peer acks (**`3 of 5` Paxos quorum durable!**); Leader checks $earliest > s$ | **`[1015.4 ms, 1021.4 ms]`** ($1015.4 > 1003.0$ $\rightarrow$ **`0 ms` extra wait!**) |
| **`t = 18.5 ms`** | Leader releases 2PL locks and returns `COMMIT OK (s = 1003.0 ms)` to Client | Any next global tx sees $latest > 1021.4 > 1003.0$! |

### Read Consistency Selection Matrix

| Spanner Read Mode | Acquires 2PL Locks? | Contacts Paxos Leader? | Consistency & Latency Profile | Ideal Workload |
| :--- | :--- | :--- | :--- | :--- |
| **`ReadWriteTransaction` Read** | **Yes** (Shared 2PL Wound-Wait) | **Always** (WAN RTT if remote) | Strict serializable; `20–180 ms` | Financial balance checks immediately preceding a debit |
| **Strong `ReadOnlyTransaction`** | **No** (Lock-free MVCC) | Lease check if local replica lags `t_safe` | Externally consistent latest state; `2–5 ms` near leader, WAN RTT remote | Immediate post-login permission verify, read-your-own-writes |
| **Bounded Staleness (`exact_staleness = 15s`)** | **No** (Lock-free MVCC) | **Never** (`100%` local replica!) | Consistent point-in-time MVCC snapshot; **`1–3 ms` globally!** | Global product catalogs, multi-continent feeds, BI dashboards |

### Production Checklist for Globally Consistent SQL

- **Key Entropy First**: Ban `SERIAL`, `AUTO_INCREMENT`, and leading `created_at` primary keys; enforce `UUIDv4`, hash-shard prefixes, or bit-reversed sequences across all tables and global secondary indexes.
- **Co-Locate Transaction Graphs**: Use `INTERLEAVE IN PARENT` on high-write parent-child tables and co-locate write-heavy stateless API workers in the exact same metro region as `default_leader`.
- **Shard Hot Aggregates**: Subdivide high-contention global/merchant balance counters across `64–128` shard slots whenever target throughput on a single logical counter exceeds `25–30 TPS`.
- **Failover Headroom**: Keep multi-region voting clusters at or below `45%` steady-state CPU utilization so complete loss of the primary leader region never pushes the surviving quorum region past `80%` saturation.
- **Explicit Read-Only Contexts**: Audit repository drivers to ensure `100%` of non-mutating queries open lock-free `ReadOnlyTransaction` contexts rather than default pessimistic 2PL `ReadWrite` transactions.
- **Clock Uncertainty Observability**: Alert immediately on TrueTime $\varepsilon$ / HLC `clock.offset` spikes, as rising clock uncertainty translates linearly into higher Commit Wait tail latency or read restarts.

**Related lessons** · [Distributed databases](/architecture/26-distributed-databases) · [Consensus and leader election](/architecture/37-consensus-and-leader-election) · [Active-passive vs active-active regions](/architecture/43-active-passive-vs-active-active-regions) · [Banking and payment ledgers](/architecture/84-banking-and-payment-ledgers)
