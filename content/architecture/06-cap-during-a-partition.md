---
title: "CAP during a partition"
description: "Choose which operations can continue when nodes disagree."
section: "Foundations"
tags: ["foundations", "client a", "replica a", "broken link", "replica b"]
---

# CAP during a partition

💡 **In plain English**: CAP isn't "pick 2 of 3 forever." It's per-operation: search can stay available during a partition (AP); a scarce-seat purchase can't (CP). PACELC adds the normal-time question: latency vs. consistency. Use quorum consensus (Raft majority) for invariants; use local reads with staleness badges for public browse.

Exactly **one** VIP ringside ticket remains unsold: **Section A, Row 1, Seat 1**.

At 10:04:12 AM, a backhoe severs a cross-country fiber trunk—or a routine Terraform change drops a VPC peering route—cutting all network packets between your **`us-east` cluster** and your **`eu-west` cluster**. Meanwhile, millions of buyers in New York remain cleanly connected to `us-east`, and millions of buyers in London remain cleanly connected to `eu-west`.

Three milliseconds later, Buyer A in New York and Buyer B in London both click **Buy Now** on Section A, Row 1, Seat 1. Both regional servers have 90% free CPU, healthy local disks, and a local database row reading `status = 'AVAILABLE'`—yet neither server can ask the other whether that final seat was just promised away!

### The Mental Model: Per-Operation, Not Per-Database

Beginners memorize CAP as *"pick any two out of Consistency, Availability, and Partition Tolerance"*—imagining they can choose a "CA distributed database" that simply opts out of network partitions. Across real switches, Availability Zones, and regions, **network partitions (`P`) are dictated by physics, not software configuration**. When nodes cannot communicate, a Principal Architect makes a deliberate **per-operation business choice**:
- Refuse writes on the isolated minority side to guarantee **linearizable Consistency (`CP`)** so scarce seats and dollars are never double-spent.
- Or accept writes locally on both sides for **continuous Availability (`AP`)** and engineer deterministic conflict convergence (**CRDTs** or domain compensation) before the link heals—while using **PACELC** to account for the everyday latency vs consistency tax when no partition exists.

### Quick Prediction: Can Timestamps Fix Two Confirmed Sales Later?

Test this core invariant before walking the topology: **If both `us-east` and `eu-west` accept the seat purchase locally during the partition and return "Order Confirmed!" emails with microsecond timestamps, can a Last-Write-Wins (`LWW`) timestamp merge settle the conflict cleanly once the fiber reconnects?**

<details>
<summary>Check your reasoning</summary>

**No!** A timestamp comparison can pick a database *winner* row (`10:04:12.004` beats `10:04:12.009`—assuming NTP clocks weren't skewed by `20 ms`!), **but software cannot un-send an external promise already delivered to a human being**.

Once you email two fans confirmed ringside tickets (or dispense cash from two ATMs), silently overwriting the loser's database row causes a real-world double-sale crisis at the stadium gate (or permanent financial loss). To honor an exclusive invariant without painful human apologies and refunds, you **must prevent the second confirmation before returning `200 OK`** (`CP` authority/quorum)!

</details>

::mask-matrix{title="Per-operation partition behavior" columns="Search, Cart, Ticket hold, Ledger debit" rows="Serve during split,good;Stale seat map + notice,good;Accept locally + merge,good;Refuse,good"}
::

::request-flow{notes="A buyer requests the last seat.|This node cannot contact the other voters.|A local availability check cannot prove exclusive ownership.|Keep the sale unconfirmed until the write authority is reachable." actions="Request,Check,Reject,Read" fork="2" branch="Local reads" reason="Only local state is available" steps="Client A/Isolated replica/No quorum/Write refused"}
::

## Production Topology & Component Wiring

Real production architectures are almost never monotonically "100% CP" or "100% AP." Instead, Principal Architects split read, cart, and commit paths across **operation-specific topologies**:

1. **Global Anycast Edge & Regional Browse Tier (`AP` Read Path — Cloudflare + Local Redis / Read Replicas)**
   Catalog search, venue seat-map previews, and artist pages serve locally inside `us-east` and `eu-west` from regional caches and asynchronous replicas. During a transatlantic partition, browsing stays **100% available at `5 ms` latency** in every region; if replication lag exceeds `15 seconds`, the UI simply renders a transparent *"Seat map updated 20s ago — final availability verified at checkout"* notice.
2. **Authoritative Scarcity & Ledger Tier (`CP` Consensus Quorum — CockroachDB / Spanner / Patroni + etcd)**
   Ticket holds, inventory decrements, and account balance debits route to a **Raft or Paxos consensus group** deployed across an **odd number of independent failure domains (`N = 2f + 1`: 3 AZs or 5 regions)**. The leader commits a write *only* after persisting the WAL entry to a strict **majority quorum (`⌊N/2⌋ + 1`: `2 of 3` or `3 of 5` voters)**. Any isolated minority partition (`1 of 3` or `2 of 5`) cannot assemble a majority, steps down when its **leader lease** expires, and refuses writes (`HTTP 503`)—mathematically guaranteeing two disjoint partitions can never both hold quorum simultaneously (`2 + 2 > 3` is impossible!).
3. **Always-Writable User Intent Tier (`AP` Convergent State — DynamoDB Global Tables / Cassandra / ScyllaDB + CRDTs)**
   Operations where rejecting a customer hurts business far more than temporary divergence—such as **adding merchandise to a shopping cart**, saving watch-history bookmarks, or queueing an unconfirmed *"Request Ticket Hold"* intent—write locally (`LOCAL_QUORUM`) with `3 ms` latency even when cross-region fiber is dark. Concurrent mutations merge deterministically upon reconnect using **Conflict-Free Replicated Data Types (CRDTs)** like an **Observed-Remove Set (OR-Set)** where concurrent cart additions union cleanly without overwriting each other.
4. **Storage-Enforced Fencing Tokens (`epoch` / `term` Validation)**
   Network partitions and GC pauses create zombie leaders that *think* they still own authority. Every Raft election increments a monotonic **`term` / fencing token (`epoch = 58`)**; underlying storage nodes validate `incoming_epoch >= max_seen_epoch`, rejecting delayed packets from stale leaders (`epoch = 57`) instantly.

## Technology Choices & Critical Parameters

Understanding **PACELC** (*if **P**artition → choose **A** or **C**; **E**lse in normal healthy operation → choose **L**atency or **C**onsistency*) reveals the exact tuning knobs across modern distributed data stores:

| Data Store & Engine | CAP / PACELC Classification | Critical Quorum, Lease & Clock Parameters | Exact Behavior Under Partition & Normal Load |
|---|---|---|---|
| **etcd / Consul / ZooKeeper** | Strict **CP** (`PC / EC`) | `3` or `5` odd voters; `election-timeout = 1000ms`, `heartbeat-interval = 100ms`; Raft `PreVote = true`; linearizable `ReadIndex` | Minority partition refuses all writes & linearizable reads; `PreVote` prevents isolated node from disrupting leader with inflated terms on heal. |
| **Google Spanner / CockroachDB** | Distributed SQL **CP** (`PC / EC`) | `5` replicas across regions/AZs; range leaseholder; Spanner TrueTime (`ε ≤ 7ms`) / Cockroach HLC `max-offset = 250ms` | Guarantees serializable transactions globally; pays **1 nearest-majority quorum network RTT** on every commit even when network is healthy (`EC`). |
| **PostgreSQL + Patroni (Raft/etcd)** | Single-Primary **CP** (when sync configured) | `synchronous_commit = on` (or `remote_apply`), `synchronous_standby_names = 'FIRST 1 (s1, s2)'`, Patroni `ttl = 20s` | Primary blocks/demotes if isolated from both etcd quorum and sync standbys; note: if `synchronous_commit = off`, old primary loses recent async commits (`AP`-lossy!). |
| **Cassandra / ScyllaDB** | Tunable **AP** (`PA / EL` default) | `replication_factor = 3`; `LOCAL_QUORUM` (`AP` across regions) vs global `QUORUM` (`R + W > N`); `hinted_handoff_enabled = true` | `LOCAL_QUORUM` gives `2 ms` local writes in every region during WAN split, resolving same-cell collisions via **Last-Write-Wins (`LWW`) wall-clock timestamps**. |
| **Redis Cluster / Sentinel** | **AP-leaning async** (NOT linearizable `CP`!) | `min-replicas-to-write 1`, `min-replicas-max-lag 10`; `WAIT 1 50` | Shrinks window of lost writes on isolated master, **but acknowledged writes not yet replicated before crash/split are permanently rolled back** on heal! |

### Designing Per-Operation Partition Behavior (Real E-Commerce Matrix)

Instead of debating whether an entire company should be "CP or AP," map each business action explicitly to its partition behavior, merge strategy, and user-facing contract:

| User Action | Partition Choice | Backing Store & Mechanism | What Isolated Minority Region Does | How State Converges on Heal |
|---|---|---|---|---|
| **Search & Product Detail** | **`AP`** | Local CDN + Regional Redis + Async Read Replica | Serves 100% of reads in `4 ms` with optional staleness badge | Streaming WAL / CDC catches replica up automatically. |
| **Shopping Cart Add / Remove** | **`AP`** | DynamoDB Global Tables / ScyllaDB (`OR-Set` CRDT) | Accepts all cart edits locally in `3 ms` | Observed-Remove Set unions items; concurrent *Add* wins over stale *Remove*. |
| **Scarce Seat / Inventory Hold** | **`CP`** | 3-AZ / 5-Region Raft SQL (or Pre-Leased Regional Quota) | Majority side commits; isolated minority refuses (`503`) or draws from local pre-leased escrow block | Zero conflict—consensus log has a single total order. |
| **Wallet / Ledger Debit** | **`CP`** | CockroachDB / Spanner / Home-Pinned Postgres + Sync Standby | Refuses debit if account's home quorum is unreachable (or caps bounded offline risk with async overdraft audit) | Immutable double-entry journal (`SUM(debits) == SUM(credits)`). |

## Capacity & Sizing Math

### 1. Quorum Voter Math (`N = 2f + 1`) — Why Even Numbers Are an Anti-Pattern

Two quorums must **intersect in at least one node** (`Q_write + Q_read > N` and `2 × Q_write > N`) so any subsequent leader or linearizable read is guaranteed to see the latest committed entry:

| Total Voters (`N`) | Strict Majority Quorum (`⌊N/2⌋ + 1`) | Max Node / Zone Failures Survived (`f`) | Availability & Cost Verdict |
|---|---|---|---|
| **1 node** | `1` (`1/1`) | `0` failures | Single point of failure (`0` partition ambiguity, `0` HA). |
| **2 nodes (2 AZs)** | **`2` (`2/2`)** | **`0` failures!** | **Disaster**: *Either* node crashing or the link dropping kills quorum! Twice the hardware for **half the reliability** of 1 node! |
| **3 nodes (3 AZs)** | **`2` (`2/3`)** | **`1` full AZ / node** | **Intra-region sweet spot**: `1–2 ms` cross-AZ quorum RTT; survives any single AZ failure cleanly. |
| **4 nodes** | **`3` (`3/4`)** | **`1` node** | **Wasted money**: Costs 33% more than 3 nodes, requires 3 write acks instead of 2, yet still dies if 2 nodes fail! |
| **5 nodes (3–5 zones/regions)** | **`3` (`3/5`)** | **`2` simultaneous nodes** | **Multi-region gold standard**: Survives **1 node down for rolling upgrade + 1 unexpected AZ crash** simultaneously! |

### 2. Multi-Region Quorum Placement & PACELC Latency Math

Suppose you architect a **5-voter global ledger cluster** and want fast US writes *plus* guaranteed zero-data-loss survival if an entire US region vanishes (hurricane/power/control-plane outage):
- **Placement**:
  - `us-east-1` (Virginia): **2 voters** (`0.8 ms` intra-region AZ RTT; holds the active **Leaseholder / Leader**)
  - `us-east-2` (Ohio, `12 ms` RTT from Virginia): **2 voters**
  - `eu-west-1` (Dublin, `74 ms` RTT from Virginia): **1 tie-breaker witness voter**
- **Healthy Steady-State Write Latency (`PACELC` `Else` Cost)**:
  To reach a `3 of 5` majority from the Virginia leader, Raft commits locally on the 2 Virginia voters (`0.8 ms`) and waits for **the fastest 1 voter in Ohio (`12 ms` RTT)** → **every strongly consistent multi-region commit finishes in `~13–15 ms`** (never waiting on the `74 ms` Dublin link during normal operation!).
- **Scenario A — Entire `us-east-1` Region Goes Offline (`2` voters lost)**:
  Ohio (`2` voters) + Dublin (`1` voter) form a **`3 of 5` majority**! Within `election_timeout` (`~1.5 seconds`), Ohio elects a new leader and resumes 100% consistent commits (now paying the `~65 ms` Ohio-to-Dublin RTT until Virginia recovers) with **zero lost transactions and zero split-brain**.
- **Scenario B — Transatlantic Cable Cut (`eu-west-1` isolated)**:
  Virginia (`2`) + Ohio (`2`) hold **`4 of 5` voters (`≥ 3`)** and keep running at `14 ms` uninterrupted. Dublin (`1 of 5`) cannot form a write quorum (`1 < 3`), cleanly pausing local European ledger mutations while keeping cached local account reads online.

### 3. Lease Expiry & Write Failover Pause Budget

During a sudden leader crash or partition, a `CP` system cannot safely elect a new leader until the old leader's **authority lease** is guaranteed to have expired (plus maximum clock drift `ε`), otherwise both leaders could serve linearizable reads concurrently:
- **Standard Raft Intra-Region (3 AZs, `1.5 ms` RTT)**:
  `heartbeat_interval = 100 ms`, `election_timeout = 1,000 ms`, `clock_drift_bound = 20 ms` → Total write freeze during primary AZ power loss = **`~1.1 to 1.4 seconds`**.
- **Patroni + PostgreSQL + etcd (3 AZs)**:
  `loop_wait = 5 s`, `ttl = 20 s`, Postgres WAL checkpoint/promotion = `3–6 s` → Total write freeze during primary crash = **`~18 to 26 seconds`**.
- **Multi-Region Wide-Area Raft (5 Regions, `80 ms` RTT)**:
  `heartbeat_interval = 300 ms`, `election_timeout = 3,000 ms` → Total write freeze on leader-region cut = **`~3.2 to 4.0 seconds`**. (Setting `election_timeout = 200 ms` over an `80 ms` WAN causes non-stop false leader elections whenever a single TCP packet drops!)

## Failure Modes: What Happens When You Skip This

1. **Multi-Primary Async Split-Brain (Double-Spend & Silent LWW Data Loss)**
   - **Trigger**: Two regional MySQL/PostgreSQL primaries (`us-east` and `eu-west`) accept local writes at `2 ms` and stream rows asynchronously in both directions using timestamp Last-Write-Wins (`LWW`) conflict resolution. A 6-minute BGP routing leak partitions the two regions.
   - **Exact Cascade**: Both primaries independently accept thousands of writes: overlapping concert seats sell twice, unique usernames register to two different humans, and an attacker drains a `$20,000` gift-card balance simultaneously in both regions (`$40,000` extracted!). Worse, when the partition heals after 6 minutes, `LWW` silently discards every losing row—erasing confirmed paid customer orders without throwing an application error!
   - **Architectural Fix**: Forbid async multi-primary `LWW` on invariants (money, seats, uniqueness). Either **home-pin each tenant/event to one authoritative regional 3-AZ Raft cluster** (routing cross-region buyers over backbone fiber to that event's home authority, ~75 ms), or use a **5-voter multi-region `CP` database** (Spanner / CockroachDB), or pre-partition inventory blocks (`600` US seats / `400` EU seats).

2. **The Two-Datacenter `3 + 3` Symmetric Quorum Freeze**
   - **Trigger**: An enterprise builds two on-prem datacenters (DC-North and DC-South) and places **3 etcd/CockroachDB voters in DC-North** and **3 voters in DC-South** (`N = 6`, quorum = `4`)—or places `2` voters in DC-North and `1` voter in DC-South, with the primary load in DC-South!
   - **Exact Cascade**: When DC-North loses power (or the fiber between DC-North and DC-South cuts), surviving DC-South holds **`3 of 6` voters (`3 < 4`)**! Because 50% is not a strict majority, **DC-South immediately revokes leadership and halts 100% of writes too**—paying for two full datacenters yet suffering a total company-wide outage whenever the "backup" or peer datacenter drops!
   - **Architectural Fix**: Consensus clusters **require 3 failure zones minimum** to survive losing any single datacenter automatically! Deploy `2` voters in DC-North, `2` voters in DC-South, and **`1` lightweight witness voter in a third independent cloud region/colo (`Zone C`)** so *either* surviving datacenter + `Zone C` retains a `3 of 5` majority.

3. **Pause-Induced Split-Brain Without Fencing Tokens (The GC Zombie)**
   - **Trigger**: Worker A acquires a `10-second` distributed lock in Redis/ZooKeeper to sweep and disburse pending ACH payouts, reads a batch of un-sent payouts, and then freezes inside a **14-second JVM garbage-collection / swap stall** right before transmitting the bank socket packet.
   - **Exact Cascade**: At `t = 10s`, Worker A's lock expires. At `t = 11s`, Worker B acquires the lock cleanly and disburses the exact same ACH batch. At `t = 14s`, Worker A thaws out—its local CPU instruction pointer is already *past* the `if (hasLock)` check!—and transmits its buffered socket packet, **double-paying millions of dollars**.
   - **Architectural Fix**: Never rely on client-side lease checks alone (`time` pauses in user space!). Have the lock service issue a monotonically incrementing **`fencing_token`** (`51`, `52`, ...) and enforce `UPDATE payouts SET status='SENT', token=$52 WHERE id=$id AND status='PENDING' AND $52 > last_token` atomically inside the target database/gateway.

4. **Isolated Node Term-Inflation Disrupting Healthy Cluster on Heal**
   - **Trigger**: In an older or custom Raft setup *without* `PreVote`, Node 3 gets isolated by an asymmetric firewall rule (it cannot receive heartbeats from Leader Node 1).
   - **Exact Cascade**: Every `1,000 ms`, isolated Node 3 times out, increments its election `term` (`term = 4 → 5 → ... → 650` over 10 minutes), and fails to win votes. The moment the firewall rule is fixed, Node 3 broadcasts `term = 650` to healthy Leader Node 1 (`term = 4`), **forcing the healthy leader to immediately step down and pause production writes** for an unnecessary election cycle right as recovery happens!
   - **Architectural Fix**: Enable Raft **`PreVote` (`--enable-pprof` / standard in modern etcd 3.5+, CockroachDB, TiKV)** so an isolated candidate checks whether a majority would even grant a vote *before* incrementing its real Raft `term`.

## 💡 Tips & Tricks

- **Architecture**: Draw a **Per-Operation Partition Matrix** in every design review instead of labeling a whole system "CP" or "AP":
  - `GET /catalog`, `GET /seat-map` → **`AP` (Serve local cache/replica + staleness timestamp)**.
  - `POST /cart/add` → **`AP` (Accept locally into OR-Set CRDT; merge on heal)**.
  - `POST /checkout/reserve-seat` → **`CP` (Require Raft majority or event's home-region authority; return clean retryable `503` if isolated)**.
- **Performance**: Use **Quota Sharding (Escrow / Token Leasing)** to get `2 ms` local `CP` speed across multiple regions *without* cross-ocean Raft RTTs! Before a global sale, assign `7,000` seats of a `10,000`-seat pool to the `us-east` 3-AZ Raft cluster and `3,000` seats to the `eu-west` 3-AZ Raft cluster—each region sells locally in `2 ms` even during a transatlantic fiber cut, rebalancing unsold blocks asynchronously only when one pool runs low and the WAN is up!
- **Latency**: Enable **Follower Reads / Bounded-Staleness Reads** (Spanner `exact_staleness = 10s`, CockroachDB `AS OF SYSTEM TIME '-5s'`) for historical orders and analytics so global users read from their local `2 ms` regional voter without triggering a cross-region leader `ReadIndex` round-trip.
- **Data Modeling**: When business stakeholders insist *"ATMs must still dispense cash even if the branch satellite link is cut (`AP`!),"* recognize that you are intentionally relaxing invariant consistency for **bounded business risk**: cap offline ATM withdrawals to **`$200 max` per card during a partition** and reconcile overdrafts via banking legal/collections workflows (`compensating business action`) rather than pretending LWW magically prevented overdrafts!
- **Operations**: Rehearse network partitions quarterly in staging (and canary cells) using `tc netem` packet loss or iptables drop rules between AZs—verifying both how fast the isolated minority stops accepting `CP` writes *and* whether healing triggers replication storms or Raft term disruptions.

## ⚠️ Edge Cases & Gotchas

- **NTP Clock Skew Destroying `LWW` Ordering**: Physical server clocks on cloud VMs routinely drift by **`10–150 ms`** during leap-second smearing, live VM migration, or NTP daemon restarts. In Cassandra/ScyllaDB (`LWW`), a node whose clock is `100 ms` fast effectively stamps "future timestamps" that make its stale edits immune to legitimate user updates from normal-clock nodes for `100 ms`!
- **Asymmetric "Triangle" Partitions**: Real datacenter partitions frequently allow **Node A ↔ Node C** and **Node B ↔ Node C**, while dropping packets directly between **Node A ↔ Node B** (due to ECMP switch hash-bucket failure or corrupted BGP routes). Homegrown ping-mesh scripts often promote *both* A and B in triangle splits—never write custom leader election; use formal TLA+/Jepsen-verified Raft (`etcd`, `Consul`, `Patroni`).
- **Sloppy Quorums (`Hinted Handoff`) Break Strict `R + W > N` Consistency**: In Dynamo-style stores, if `N = 3` home nodes for a key have 2 nodes unreachable, **sloppy quorum** writes a temporary "hint" onto a 4th non-home node to stay `AP` available—meaning a simultaneous `R = 2` read hitting a surviving home node can **still return stale old data** despite `R + W > N` (`2 + 2 > 3`)! Use `QUORUM` *without* sloppy fallback (or lightweight Paxos `LWT`) when strict read-after-write consistency is mandatory.
- **Linearizable Reads Cost Network Confirmation Too**: Reading from a Raft leader's local RAM without checking whether the leader was silently partitioned 200 ms ago can return **stale leader state**! True linearizable reads require either a fast heartbeat quorum round-trip (**`ReadIndex`**) or bounded **hardware-clock leader leases** (`lease_duration < min_election_timeout - max_clock_drift`).
- **Read-Your-Own-Writes Broken by Naive Load-Balanced Replicas**: Even when zero WAN partition exists, asynchronous replication lag (`5–200 ms`) behaves like a continuous micro-partition! If a buyer updates their shipping address on the `CP` Primary and their browser's immediate redirect hits an `AP` Read Replica 15 ms later, the user sees their *old* address and panics—pin reads after a mutation using a **causal LSN / WAL token (`min_lsn >= write_lsn`)** or short-lived primary-stickiness cookie (`5 seconds` post-write).
- **Split-Brain DNS / VIP Caching After Failover**: Even after Raft/Patroni promotes Replica B in `12 seconds`, Java or Python clients that cache DNS records indefinitely (`networkaddress.cache.ttl = -1`) keep hammering dead Primary A—always set explicit short DNS TTLs (`5–15s`) and connect via cluster-aware proxies that terminate stale TCP sockets on demotion.

## 🧠 Spot the Architecture Flaw

A global B2B software vendor manages enterprise floating-seat licenses (where a customer buying a 50-seat CAD license contract must *never* activate 51 simultaneous workstations) using a **4-node CockroachDB / etcd Raft consensus cluster**:
- **2 voting nodes in `us-east-1` (Virginia)**
- **2 voting nodes in `eu-central-1` (Frankfurt)**

In an enterprise RFP response, the VP of Engineering writes:
> *"Because we deploy 4 active-active Raft consensus nodes split evenly across the United States and Germany (`2 + 2`), our license activation service guarantees ZERO duplicate over-activations (`CP`) while remaining 100% available for local license checkouts in Virginia if Frankfurt goes completely dark, AND 100% available in Frankfurt if Virginia goes completely dark!"*

Trace the exact Raft quorum math (`N = 4`) when a transatlantic fiber cut isolates Virginia from Frankfurt (or when Frankfurt suffers a regional power/cloud outage). **What happens to customers in Virginia and customers in Germany, and how do you fix both the voter topology and the local latency/partition trade-off?**

<details>
<summary>Check your reasoning</summary>

1. **Catastrophic Global Write Outage (`0%` Write Availability in BOTH Regions!)**:
   - With `N = 4` total Raft voters, a strict majority quorum requires `⌊4 ÷ 2⌋ + 1` = **`3 voting nodes`** to elect/maintain a leader and commit any write.
   - The instant the transatlantic link drops—or `eu-central-1` goes offline—Virginia can reach only **`2 of 4` voters (`2 < 3`)**, and Frankfurt can reach only **`2 of 4` voters (`2 < 3`)**.
   - **Neither side has a majority!** Raft immediately revokes leadership across the entire cluster. **100% of license activations fail in BOTH the United States AND Europe simultaneously**—a single-region outage in Germany takes down all US customers too!

2. **Direct CAP Theorem Contradiction in the RFP Claim**:
   - Even with 5 or 100 voters, **no consensus topology on Earth** can allow *both* isolated Virginia and isolated Frankfurt to draw from the **exact same unpartitioned pool of 1 remaining license seat** during a total network cut while guaranteeing zero over-activation (`CP`). Whichever side holds `< 50%` of the voters *must* refuse writes to that shared global row!

**The Principal Architect Fix**:
1. **Fix the Consensus Voter Topology (`5` Voters Across `3` Failure Regions)**:
   Deploy an **odd voter count across at least 3 independent regions**—for example, `2` voters in `us-east-1`, `2` voters in `eu-central-1`, and **`1` lightweight witness voter in `us-west-2` (or `eu-west-1` Dublin)**. Now, if *any single region* (`eu-central-1`, `us-east-1`, or the witness region) goes completely offline, the surviving two regions hold **`3 of 5` (or `4 of 5`) voters** and keep operating with zero global outage!
2. **Eliminate Cross-Ocean Coupling via Regional Quota Partitioning (or Home-Region Pinning)**:
   - Pin US-headquartered enterprises to a **3-AZ `us-east-1` Raft cell** (`1.5 ms` quorum commits, 100% immune to European outages) and EU-headquartered enterprises to a **3-AZ `eu-central-1` Raft cell** (`1.5 ms` quorum commits, 100% immune to US outages).
   - For truly global multinationals with offices in both NY and Berlin, **pre-lease disjoint seat blocks** (`30` seats owned locally by the US cell, `20` seats owned locally by the EU cell, rebalancing unused seats asynchronously when the WAN is healthy)—achieving `2 ms` local `CP` checkouts in both continents simultaneously even if the Atlantic cable is cut in half!

</details>
