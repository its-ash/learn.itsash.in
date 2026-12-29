---
title: "Distributed databases"
description: "Price cross-region agreement into write latency."
section: "Database architecture"
tags: ["database architecture", "client", "leader", "voting replicas", "commit"]
---

# Distributed databases

Imagine building a global identity and billing ledger serving users in New York, Frankfurt, and Tokyo. Product writes two seemingly innocent requirements on the whiteboard: *"Every username and enterprise wallet balance must be strictly consistent globally—zero duplicate usernames, zero double-spends even if an entire cloud region goes dark—and every write must complete in under 15 milliseconds from anywhere on Earth."*

### Light in fiber prices every write

A beginner nods and promises both, assuming a modern NewSQL distributed database like Google Cloud Spanner, CockroachDB, or YugabyteDB magically erases network geography.

A Principal Architect immediately pushes back with **the speed of light in fiber-optic glass**: light travels through glass at roughly `200,000 km/s` (`~100 ms` round-trip between US-East and Tokyo, `~75 ms` between US-East and Frankfurt after routing overhead). No consensus algorithm—not Raft, not Multi-Paxos—can commit a globally survive-region-loss linearizable write faster than the round-trip time from the range leader to its nearest remote voting majority! Mastering distributed databases means pricing **cross-region Raft/Paxos quorum RTT**, **clock uncertainty (`TrueTime` vs Hybrid Logical Clocks)**, and **geo-partitioned leaseholder placement** directly into your latency budget.

::request-flow{notes="Submit a unique username claim.|Order competing requests through the responsible leader.|Collect enough durable votes for the selected protocol.|Only acknowledge once the required agreement holds." actions="Submit,Replicate,Confirm,Isolate" fork="2" branch="Minority node" reason="Cannot commit alone" steps="Client/Leader/Voting replicas/Commit"}
::

::mask-matrix{title="Where each username write pays its quorum bill" columns="Write placed in the user home region, Write submitted to a leader on another continent" rows="REGIONAL BY ROW voter group,good;1.2 ms cross-AZ quorum in home AZs,warn;3-5 ms unless the home region drops|Nearest remote voter,good;16-22 ms via a regional 5-voter corridor,bad;Dublin pays 100 ms to reach the leader|Naive 3-continent commit,bad;84 ms even for the leader region,bad;166-232 ms from EU and Tokyo|Interactive 4-round-trip session,good;1.2 ms hops stay inside home AZs,bad;674 ms from Tokyo to a US-East coordinator"}
::

<details>
<summary>Check your reasoning: Quick thought experiment before diving in</summary>

**Scenario**: You deploy a 3-region CockroachDB cluster with 1 voting replica in `us-east-1` (Virginia), 1 in `us-central-2` (Iowa), and 1 in `eu-west-1` (Dublin). Measured inter-region round-trip latencies from `us-east-1` are **`24 ms` to Iowa** and **`76 ms` to Dublin**. If the Raft Leaseholder (Leader) for the `usernames` range sits in `us-east-1`, what is the minimum network floor to commit a write submitted in `us-east-1` vs a write submitted by a user in Dublin?

**Answer**:
- **From `us-east-1`**: **`~24 ms` network floor**! A 3-voter Raft group requires **2 of 3 votes** (`⌊3/2⌋ + 1 = 2`). The leader in Virginia counts its own local NVMe WAL write as Vote #1 and replicates in parallel to Iowa (`24 ms`) and Dublin (`76 ms`). As soon as **Iowa replies at `24 ms`**, `2 of 3` quorum holds—it does *not* wait for Dublin's `76 ms` ACK!
- **From Dublin**: **`~100 ms` network floor**! The Dublin node cannot commit locally—it must forward the proposal across the Atlantic to the Virginia leader (`38 ms` one-way), wait for Virginia↔Iowa Raft quorum (`24 ms`), and wait for Virginia to return the commit confirmation back across the Atlantic to Dublin (`38 ms` one-way) → `38 + 24 + 38 = 100 ms`!

</details>

## Production Topology & Component Wiring

A distributed SQL database splits a massive logical table space into thousands of small, self-healing consensus state machines wired together by a distributed transaction layer:

1. **Client & Regional Gateway Layer**:
   - Stateless API pods in each region (`us-east`, `us-west`, `eu-central`) connect via pooled SQL connections to **region-local gateway nodes** of the distributed database cluster (CockroachDB / YugabyteDB / TiDB / Spanner endpoint). Any node in the cluster can act as a SQL **Gateway Coordinator** for any request.
2. **Range / Tablet Splitting & Per-Range Raft Consensus**:
   - Under the SQL parser, all tables and indexes map onto a sorted lexicographical key-value space divided into contiguous **64 MB to 512 MB chunks** called **Ranges** (CockroachDB), **Tablets** (YugabyteDB/Spanner), or **Regions** (TiDB).
   - **Crucial mental model**: There is *no single cluster-wide primary*! Every individual 512 MB Range forms its own independent **3-voter or 5-voter Raft / Multi-Paxos consensus group**, with **1 Leaseholder / Leader** handling linearizable reads and proposing writes for *that specific 512 MB key range*.
3. **Distributed Multi-Range Transactions & Atomic Clocks**:
   - When an ACID transaction modifies keys spanning *two different 512 MB Ranges* (for example, inserting a `users` row in Range `#14` and an `email_unique_idx` secondary index entry in Range `#802`), the Gateway runs a **Parallel Commits / 2PC-over-Raft** protocol writing a provisional `Transaction Record` plus `Write Intents` replicated across each participating Raft group!
   - **Ordering Without a Single Clock**:
     - **Google Spanner (`TrueTime`)**: Uses GPS receivers + rubidium atomic clocks in every datacenter exposing bounded clock uncertainty `[earliest, latest]` where **`ε ≈ 1–7 ms`**, simply *waiting out* `2ε` on commit ("commit wait") so external consistency holds globally!
     - **CockroachDB / YugabyteDB (Software NTP + Hybrid Logical Clocks `HLC`)**: Runs on commodity VMs where Chrony NTP uncertainty can reach **`max_offset = 100–500 ms`**. Because software cannot wait 500 ms on every write, if a reader encounters a provisional timestamp inside `[now, now + max_offset]`, it triggers a **Read Restart**—retrying the read at the higher timestamp (or aborting the cluster node if local NTP drift exceeds `max_offset`!).

## Technology Choices & Critical Parameters

Distributed databases differ radically in whether they prioritize strict multi-key serializability (`CP`) or partition-tolerant single-key availability (`AP`), and how they localize multi-region latency:

| Distributed Engine | Consensus & Clock Model | Consistency Default | Multi-Region Locality Patterns & Knobs | Operational Trap at Scale |
| :--- | :--- | :--- | :--- | :--- |
| **Google Cloud Spanner** | Multi-Paxos per Split + Hardware **TrueTime** (`ε < 7 ms`) | **External Consistency** (stronger than Serializable—strict real-time global ordering!) | `INTERLEAVE IN PARENT` (co-locates child rows inside parent split!), multi-region leader configurations, stale reads (`exact_staleness = 15s`) | Non-interleaved foreign keys or global secondary indexes add cross-split 2PC round-trips; hot monotonic keys throttle a single split before load-based splitting reacts. |
| **CockroachDB** | Per-Range **Raft** + **Hybrid Logical Clocks (HLC)** + Parallel Commits | **`SERIALIZABLE`** always | `REGIONAL BY ROW` (pins each user's row Raft voters + leaseholder to their home region!), `GLOBAL` tables (super-fast local reads in every region, slow multi-region writes), `--max-offset=250ms` | NTP daemon jump exceeding `80%` of `--max-offset` causes CockroachDB to **intentionally self-terminate (`FATAL` crash)** to prevent linearizability violation! |
| **YugabyteDB / TiDB** | Per-Tablet Raft + HLC (Yugabyte) / Centralized **PD Timestamp Oracle `TSO`** (TiDB) | `SNAPSHOT` / `REPEATABLE READ` (tunable to `SERIALIZABLE`) | TiDB `Placement Rules` in SQL; note TiDB fetches a monotonic timestamp from the **PD Leader (`TSO`)** at `BEGIN` and `COMMIT`! | In TiDB across 3 continents, a single centralized `TSO` leader adds **2 extra cross-region WAN round trips** to remote transactions unless Local Transactions / placement rules are used! |
| **DynamoDB Global Tables / Cassandra** | Leaderless Async Multi-Region Replication + **LWW** (No cross-region consensus on normal writes) | **Eventual Consistency** cross-region (`LOCAL_QUORUM` intra-region) | `< 5 ms` local write latency in every region simultaneously, zero cross-ocean RTT on commit! | **Cannot enforce global uniqueness** (`username` claims)! Two users in Tokyo and NY claiming `@ash` within 400 ms both get `200 OK`, and async LWW silently overwrites one user's account! |

### Consensus Quorum & Fault-Tolerance Reference Table

Before placing nodes across Availability Zones or Regions, check the exact Raft/Multi-Paxos voting math (`Quorum = ⌊N / 2⌋ + 1`):

| Total Raft Voters (`N`) | Commit Quorum Needed | Max Failed Voters Tolerated | Minimum Failure Domains Required | Latency Floor From Leader | When Pros Choose This |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`3` Voters** | **`2` of `3`** | **`1` voter** (`1` AZ or `1` Region) | **`3` AZs** (intra-region) or **`3` Regions** | RTT to **1st (nearest)** remote voter | Standard intra-region 3-AZ HA (`~1.5 ms` commit) or 3-region nearby corridor (`US-East / Central / West`) |
| **`4` Voters (Anti-Pattern!)** | **`3` of `4`** | **`1` voter** (*zero* extra fault tolerance over `3`!) | `4` | RTT to **2nd** remote voter (slower than `3`!) | **Never!** Requires 3 votes instead of 2 while still dying if 2 nodes fail! Always use odd voter counts (`3` or `5`). |
| **`5` Voters** | **`3` of `5`** | **`2` voters** (survives `1` full Region `[2 voters]` OR `2` nodes across AZs!) | **`3` Regions** (`2 + 2 + 1` voter split!) | With `2` voters in Leader's region: RTT to **nearest neighboring region (`1` remote vote)**! | Mission-critical multi-region survival (`RPO = 0` on full region loss + single-hop neighbor latency!) |

### Multi-Region Table Locality Patterns (Inside One Cluster)

Modern distributed SQL databases let you assign **different consensus placement rules per table** inside the exact same SQL schema:

1. **`REGIONAL BY ROW` (Domiciled User Data — 90% of OLTP Tables)**:
   - Adds a hidden or explicit `region` column (`crdb_region` / placement key). Rows belonging to German users place their 3 Raft voters across Frankfurt AZs `1, 2, 3` (`< 4 ms` reads & writes, plus GDPR data residency compliance!), while US users' rows live in Virginia AZs `1, 2, 3`.
2. **`GLOBAL` Tables (Read-Everywhere, Write-Rarely Reference & Identity Directories)**:
   - Places non-voting read replicas in **every region** synchronized via **closed-timestamp leases** (advancing a guaranteed "no future writes will ever be assigned a timestamp `< T_closed`" horizon a few seconds ahead during global writes).
   - **Result**: `SELECT` queries in Tokyo, Frankfurt, and New York all execute **100% locally in `< 2 ms` with strict `SERIALIZABLE` consistency** (zero network hops!), paying the `150–250 ms` global fence latency *only* on rare `INSERT/UPDATE` calls!
3. **`REGIONAL` Table (Single-Region Anchored Admin/Batch State)**:
   - Pins an entire table's voters and leaseholders to one primary region where batch reconciliation workers run, avoiding accidental cross-ocean lease drift.

## Capacity & Sizing Math

Let us calculate the exact latency budget, throughput, and quorum survival matrix for our Global Account Directory & Wallet Ledger across 3 continents.

| Table & Placement Strategy | Local Read p99 (NY / EU / Tokyo) | Write Commit p99 (From Home Region) | Full Region Outage Behavior | Monthly Cross-Region WAN Egress Tax |
| :--- | :--- | :--- | :--- | :--- |
| **Naive 3-Continent Table (`1 NY, 1 EU, 1 Tokyo`, Leader NY)** | `2 ms` NY / `84 ms` EU / `150 ms` Tokyo | `84 ms` NY / `166 ms` EU / **`232 ms` Tokyo** | Survives any `1` continent (`RPO = 0`) | **Extreme** (100% of WAL shipped to EU + Tokyo!) |
| **`GLOBAL` Table (`global_usernames`, `600 writes/s`, `80k reads/s`)** | **`< 2.5 ms` in ALL 3 continents!** | `120–220 ms` (paid once at user signup!) | Survives any `1` continent (`RPO = 0`) | Negligible (`600 writes/s × 200B ≈ 120 KB/s`) |
| **`REGIONAL BY ROW` (`wallets`, 3-AZ Home Region Voters)** | **`< 2.5 ms` in user's home region** | **`3.5–5.0 ms` in user's home region** | Survives any `1` AZ (`RPO = 0`); home-region loss pauses only that continent's users | **Near-Zero** (intra-region AZ traffic only!) |
| **5-Voter Corridor (`2 VA + 2 Ohio [13ms] + 1 Iowa [26ms]`)** | `< 2.5 ms` VA (`15 ms` OH) | **`16–22 ms` from Virginia** | **Survives 100% loss of Virginia (`RPO = 0`, `< 10s` RTO)!** | Moderate regional corridor replication |

### Workload Assumptions
- **Footprint**: 150 million global accounts across **US-East (`us-east-1`)**, **Europe (`eu-central-1`)**, and **Asia-Pacific (`ap-northeast-1`)**.
- **Inter-region WAN RTT matrix**:
  - `US-East ↔ Europe`: **`82 ms`**
  - `US-East ↔ Tokyo`: **`148 ms`**
  - `Europe ↔ Tokyo`: **`210 ms`**
  - Intra-region cross-AZ RTT (3 AZs inside each region): **`1.2 ms`**
- **Operations**:
  1. `POST /signup` (Global unique `username` claim: `600 writes/s` globally).
  2. `GET /auth/session` & profile lookup (`80,000 reads/s` globally).
  3. Regional wallet purchases (`4,000 writes/s`, 99% within the user's own home continent).

### Step-by-Step Latency & Quorum Math

1. **Why a Naive 3-Continent Global Table Destroys User Experience**:
   - Place 1 voter in US-East (Leaseholder), 1 in Europe, 1 in Tokyo (`N = 3`, quorum = `2`).
   - **US-East write**: `max(local 1ms, min(82ms EU, 148ms Tokyo))` + `2 ms` NVMe/CPU = **`~84 ms`** per SQL statement.
   - **Tokyo write**: Tokyo Gateway → US-East Leaseholder (`74 ms` one-way) + US↔EU quorum (`82 ms`) + US-East → Tokyo reply (`74 ms`) = **`~230 ms` for ONE single-range SQL write**!
   - Worse: an interactive `BEGIN` → `SELECT` → `UPDATE` → `INSERT` → `COMMIT` doing **4 sequential conversational round-trips** from a Tokyo app pod to a US-East transaction coordinator pays `4 × 148 ms + 82 ms` = **`~674 milliseconds`**!
2. **The Principal Multi-Region Topology (3 Table Localities inside 1 Distributed Cluster)**:
   - Deploy **9 nodes total** (3 nodes across 3 AZs in *each* of the 3 regions).
   - **Table 1 — `global_usernames` (`GLOBAL` Table / Non-Voting Read Replicas in all 3 regions)**:
     - Used strictly for unique username claims (`600 writes/s`, rare once-per-user signup) and ultra-fast username lookups (`80k reads/s`).
     - Reads in US, Europe, and Tokyo all execute **locally in `< 2.5 ms`** (via closed-timestamp leases guaranteed conflict-free without network hops!), paying the **`120–220 ms` global write fence** *only* on initial signup or username change!
   - **Table 2 — `wallets` & `orders` (`REGIONAL BY ROW` / Domiciled Multi-AZ Raft Groups)**:
     - An `eu-central-1` user's rows place **all 3 Raft voters across `eu-central-1a`, `1b`, and `1c`** (`1.2 ms` intra-region RTT!) plus an optional async non-voting witness/survivor replica in `us-east-1`.
     - **Result**: European wallet transfers commit across 3 European AZs in **`3–5 ms` (`RPO = 0` for single-AZ failure)** instead of `84–230 ms`! (Trade-off: if the *entire* `eu-central-1` region drops off the planet simultaneously, those EU-pinned rows pause availability or fail over with async RPO rather than zero-downtime region survival—an explicit business choice vs paying `+82 ms` on every single coffee purchase!).
3. **5-Voter Region-Survival Quorum Math (`Survive Full Region Failure` Mode)**:
   - When regulated financial ledgers **must** survive a complete region outage with `RPO = 0` and `RTO < 10s`, place **5 Raft voters across 3 regions**: `2 in US-East`, `2 in US-Central (18 ms away)`, `1 in US-West (58 ms away)` (quorum = **`3 of 5`**).
   - Normal write latency from US-East Leaseholder = `2 local AZ voters (1.2 ms) + 1st US-Central voter (18 ms)` = **`~20 ms` commit latency**, while losing **all of US-East (2 voters dead)** still leaves **`2 (US-Central) + 1 (US-West) = 3 of 5` live voters** to elect a new leader automatically with **zero data loss**!

## Failure Modes: What Happens When You Skip This

1. **Monotonic Primary Key / Timestamp Index Hot-Range Collapse**:
   - **Trigger**: Porting a PostgreSQL schema (`id SERIAL PRIMARY KEY` or `INDEX idx_events_created_at (created_at)`) directly onto CockroachDB, Spanner, or TiDB at `25,000 inserts/s`.
   - **Exact Cascade**: Distributed SQL stores sort keys lexicographically across 512 MB Ranges. Sequential IDs (`1000001, 1000002, 1000003...`) or `NOW()` timestamps all sort to the **exact right-hand tail of the key space**—funneling 100% of all `25,000 inserts/s` onto **1 single Range Leaseholder on 1 single CPU core** while the other 23 nodes in your $35,000/month cluster sit at 3% CPU! Even when the 512 MB range splits in two, the left half goes completely cold and 100% of new writes hammer the new right half!
   - **Architectural Fix**: Always use **random UUIDv4** Primary Keys (or **hash-sharded indexes** `USING HASH WITH (bucket_count = 16)` on monotonic `created_at` indexes / composite `(tenant_id, created_at)` keys) so writes spray uniformly across all Raft leaseholders in the cluster.
2. **Even-Numbered Region Placement ("The 2-Region Raft Trap")**:
   - **Trigger**: Deploying a 6-node Raft cluster evenly split across **2 regions**: `3 nodes in US-East` and `3 nodes in US-West` (`5-voter` or `6-voter` ranges).
   - **Exact Cascade**:
     - With `6 voters`, quorum is `⌊6/2⌋ + 1 = 4`. Losing *either* US-East (3 dead, 3 alive `< 4`) or US-West (3 dead, 3 alive `< 4`) **takes down the entire database across both coasts**!
     - With `5 voters` (`3 in US-East`, `2 in US-West`), quorum is `3`. Now losing US-West survives, **but losing US-East (where 3 of 5 voters live!) kills the entire US-West region too**—giving you single-region fragility at multi-region WAN latency cost!
   - **Architectural Fix**: **Surviving a full region outage with Raft/Paxos strictly requires at least 3 independent regions** (even if Region 3 only runs cheap witness/voter nodes so `Region A + Region C` or `Region B + Region C` always reaches `3 of 5` majority!).
3. **Conversational Multi-Statement Transactions Across Continents**:
   - **Trigger**: An ORM opens `BEGIN`, executes 6 sequential `SELECT` and `UPDATE` calls from an app pod in Singapore against a transaction coordinator/leaseholder in Virginia, and finally calls `COMMIT`.
   - **Exact Cascade**: Each sequential round-trip pays `210 ms` WAN RTT (`7 × 210 ms ≈ 1.47 seconds`), holding provisional Raft **Write Intents** locked across hot rows for `1.5 seconds`! Concurrent local US users touching those rows collide with unresolved Write Intents, triggering cascading **Transaction Push / Contention Queues** that stall local 20-ms requests behind 1.5-second trans-Pacific transactions!
   - **Architectural Fix**: Batch multi-statement logic into **1 single round-trip CTE (`WITH step1 AS (...), step2 AS (...)`)** or stored execution block, deploy app pods in the same region as the row's Leaseholder, and use CockroachDB `Parallel Commits` (`1 WAN RTT` total instead of 2 sequential RTTs for transaction record + intent resolution).
4. **Stale Follower Reads Violating Uniqueness / Security Checks**:
   - **Trigger**: Enabling bounded staleness (`AS OF SYSTEM TIME '-10s'` or local follower reads) globally across an API middleware to achieve `< 2 ms` reads everywhere—including on `check_permission_revoked()` and `check_coupon_redeemed()` before issuing an external action.
   - **Exact Cascade**: An admin revokes a compromised API token at `T = 0` (committed globally via Raft). For the next `10 seconds`, attacker requests hitting Tokyo follower reads still see `revoked = false` from `T = -10s` and drain sensitive data!
   - **Architectural Fix**: Reserve bounded-staleness follower reads strictly for **idempotent display views** (product catalogs, public profiles, historical charts); always run authorization, balance checks, and state-transition reads as **authoritative leaseholder reads** (or `GLOBAL` closed-timestamp table reads).

## 💡 Tips & Tricks

- **Co-Locate Entity Hierarchies (`INTERLEAVE` / Composite Prefix PKs)**: Make the `tenant_id` or `user_id` the **leading column of every child table's Primary Key** (`PRIMARY KEY (user_id, order_id)` instead of `PRIMARY KEY (order_id)`). Because distributed SQL splits ranges lexicographically by Primary Key prefix, `(user_id, ...)` physically co-locates a user's `account`, `orders`, and `order_items` inside the **exact same 512 MB Raft Range**—eliminating distributed 2PC coordination across multiple Raft leaders!
- **Latency Math Check**: Before signing off on a multi-region SLA, draw the 3 regions on a triangle, label the real `ping` RTT on every edge, circle where the **Leaseholder** sits, and sum: `(Client → Leaseholder RTT) + (Leaseholder → Fastest Quorum Majority Voter RTT)`. That sum is a hard law-of-physics floor no code optimization can beat!
- **NTP Hardening**: On self-hosted CockroachDB or YugabyteDB clusters, configure **Chrony** pointing to cloud-provider local atomic time endpoints (`169.254.169.123` AWS Time Sync / GCP Metadata NTP) instead of public internet `pool.ntp.org`, keeping clock offset `< 1 ms` and eliminating HLC read-restart loops and `--max-offset` node panics.
- **Cost & Bandwidth**: Remember that **every secondary index in a distributed SQL database is physically its own separate key-value table** living in completely different Raft Ranges (and often different nodes!) from the primary row! Adding 6 secondary indexes turns 1 single-row `INSERT` into a **7-Range distributed 2PC write** paying 7× cross-AZ/cross-region replication egress bills!
- **Client Retry Discipline**: Every transaction running against a distributed `SERIALIZABLE` database (CockroachDB / Spanner / YugabyteDB) **must** wrap the entire unit-of-work closure inside an automatic `SQLSTATE 40001` retry handler with exponential jittered backoff—distributed timestamp pushes under contention surface as `40001` by design rather than blocking forever on OS mutexes.
- **Connection Routing**: Point regional app pools through a region-local L4 load balancer targeting **only SQL gateway nodes inside that same AZ/region**—never round-robin raw SQL connections across cross-continent node IPs!

## ⚠️ Edge Cases & Gotchas

- **UUIDv7 vs UUIDv4 Trade-Off Flips in Distributed Range Databases!**: On a *single-node* PostgreSQL or MySQL B-tree, **UUIDv7** (leading timestamp bits) is awesome because new inserts stay in hot right-most B-tree pages in RAM. On a *distributed range-split* database (CockroachDB/Spanner/TiDB), **plain UUIDv7 recreates the monotonic timestamp hot-range bottleneck** because every node's `NOW()` shares the exact same leading 48-bit timestamp prefix, routing all cluster writes to 1 single Leaseholder! In distributed range DBs, use **UUIDv4** or prefix the PK with a high-cardinality hash bucket (`shard_bucket, uuidv7`).
- **Large Bulk `DELETE` / Backfill Transactions Blowing Raft Memory**: Running `DELETE FROM audit_logs WHERE created_at < '2026-01-01'` affecting 5 million rows in a single distributed transaction writes **5 million provisional Write Intents** into Raft logs and RocksDB/Pebble MVCC storage simultaneously, hitting `transaction is too large to complete` OOM safeguards! Always chunk distributed bulk mutations into batches of **`1,000–5,000` rows per transaction**.
- **Foreign Key Checks Add Hidden Cross-Range Network Hops**: Every `INSERT INTO orders (user_id, ...)` with a `REFERENCES users(id)` foreign key must perform a distributed read against the `users` Raft Leaseholder to verify the parent exists—adding an extra cross-node or cross-region RTT unless `users` is co-located by prefix or cached as a `GLOBAL` reference table.
- **Leaseholder vs Raft Leader Split**: While normally co-located on the exact same node, if a region link degrades and Raft leadership moves to Region B while the read Lease briefly remains on Region A (or vice versa), every proposal pays an *extra* internal hop between Leaseholder and Raft Leader until lease transfer settles. Always pin Leaseholder preferences explicitly aligned with voting majorities.
- **MVCC Garbage Collection (`gc.ttlseconds`) Disk Bloat**: Distributed SQL engines retain historical MVCC versions (`default 25 hours` in CockroachDB for time-travel backups!) inside Pebble/RocksDB LSM storage. High-frequency overwrite workloads (`UPDATE job_heartbeat SET ts = NOW()` every second) generate **86,400 dead MVCC versions per row per day**, bloating disk 100× and slowing range scans unless `gc.ttlseconds` is lowered (e.g., `600–1800s`) on high-churn tables!

## 🧠 Spot the Architecture Flaw

A SaaS startup deploys a **6-node CockroachDB cluster** to power their new Global Payment Ledger with a strict executive SLA:
- **SLA 1**: Every ledger write (`POST /v1/transfer`) from **New York (`us-east-1`)** must finish in **`< 35 ms` p99**.
- **SLA 2**: The database must survive a **complete AWS region outage** of `us-east-1` with **zero committed data loss (`RPO = 0`) and automatic `< 15s` failover**.

Here is the topology and schema the team deploys:
- **Nodes**: 3 nodes in `us-east-1` (Virginia) and 3 nodes in `eu-west-1` (Ireland, **`78 ms` WAN RTT** from Virginia). Ranges use default **5-voter Raft replication**.
- **Schema**: `CREATE TABLE ledger_entries (id BIGSERIAL PRIMARY KEY, account_id UUID, amount_cents BIGINT, created_at TIMESTAMPTZ DEFAULT NOW());`
- **Traffic**: **`18,000 ledger inserts/s`** originating in `us-east-1`.

Before load testing even finishes, write throughput hits a hard brick wall at **`1,400 inserts/s`** while 5 of the 6 nodes sit at 8% CPU, New York p99 write latency sits at **`95–180 ms`**, and a chaos drill shutting down `us-east-1` **completely knocks offline all surviving nodes in `eu-west-1`**!

Explain the **three exact physics and architecture flaws** causing all three failures, and give the concrete redesign that hits `< 35 ms` New York writes + true full-region failover + `18,000+ inserts/s`.

<details>
<summary>Check your reasoning</summary>

1. **Why Throughput Bricked at `1,400 inserts/s` With 5 Idle Nodes (`BIGSERIAL` Monotonic Range Hotspot)**:
   - `BIGSERIAL` (or monotonic `SERIAL`) generates sequential integers (`1, 2, 3...`), forcing **100% of all `18,000 inserts/s`** into the **single highest lexicographical 512 MB Raft Range** owned by **1 single Leaseholder node**! The other 5 nodes own cold historical ID ranges and do zero leader work.
   - **Fix**: Replace `BIGSERIAL` with `UUID DEFAULT gen_random_uuid()` (UUIDv4) or `PRIMARY KEY (account_id, entry_id)` (and hash-shard any standalone `created_at` index) so writes distribute evenly across dozens of Ranges and all cluster nodes!
2. **Why Shutting Down `us-east-1` Killed `eu-west-1` Too (2-Region 5-Voter Quorum Asymmetry)**:
   - With 5 Raft voters placed across only **2 regions**, `3 voters` landed in `us-east-1` and `2 voters` landed in `eu-west-1` (`quorum = 3 of 5`). When `us-east-1` went offline, `3 of 5` voters died simultaneously—leaving `eu-west-1` with only **`2 of 5` votes (minority)**! Every Range lost Raft quorum and froze completely.
   - **Fix**: Surviving a full region outage requires **3 distinct regions**! Deploy across **3 US/North-American regions** (`2 nodes/voters in us-east-1`, `2 nodes/voters in us-east-2` Ohio [`13 ms` RTT], and `1–2 nodes/1 voter in us-central-1` Iowa [`26 ms` RTT]). Now losing **all of `us-east-1` (2 voters)** leaves **`2 (Ohio) + 1 (Iowa) = 3 of 5` live voters**, electing new leaseholders in Ohio in `< 10s` with `RPO = 0`!
3. **Why Latency Exceeded `< 35 ms` (`78 ms` Trans-Atlantic RTT Violation of Physics)**:
   - Wait—even if `us-east-1` held 3 local voters across 3 Virginia AZs (`1.2 ms` RTT, which *would* give fast local writes if all 3 local voters lived in `us-east-1`, though failing region-survival!), any range whose 3rd required vote or leaseholder crossed the `78 ms` Atlantic link to Ireland physically could **never** commit under `78 ms`!
   - By moving the 3-region quorum triangle to **`us-east-1` (Virginia) + `us-east-2` (Ohio, `13 ms` RTT) + `us-central-1` (Iowa, `26 ms` RTT)** (`2 + 2 + 1 = 5 voters`), a Virginia Leaseholder commits as soon as `2 local Virginia voters (1.2 ms) + 1 Ohio voter (13 ms)` flush to NVMe → **`~16–22 ms` p99 commit latency** (beating the `< 35 ms` SLA with full region-loss `RPO = 0` survival!), while replicating asynchronously via CDC or non-voting read replicas to `eu-west-1` if European reporting reads are needed!

</details>
