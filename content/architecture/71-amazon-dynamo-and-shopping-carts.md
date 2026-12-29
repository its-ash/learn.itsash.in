---
title: "Amazon Dynamo and shopping carts"
description: "Design conflict handling before accepting concurrent writes."
section: "Case studies"
tags: ["case studies", "cart action", "coordinator", "replica versions", "reconciliation"]
---

# Amazon Dynamo and shopping carts

During Prime Day peak traffic, a top-of-rack switch failure isolates one availability zone while a shopper adds noise-canceling headphones on their laptop and simultaneously removes a phone case on their mobile app over cellular 5G. If your shopping cart sits behind a traditional single-primary relational database or a strict synchronous consensus store (Raft/Paxos) whose write quorum is temporarily unreachable from the web tier, the "Add to Cart" button spins for 5 seconds and returns `503 Service Unavailable`. At retail scale, **blocking a customer from putting items into a cart directly destroys conversion and millions of dollars in revenue**.

### Always-Writable Intent Store

[Amazon's landmark 2007 Dynamo paper](https://www.cs.princeton.edu/courses/archive/fall15/cos518/papers/dynamo.pdf) inverted traditional database priorities for high-value edge state: build an **"always-writable" (`AP`) key-value store** that *never* rejects a customer's cart mutation — even across server crashes, rack partitions, or AZ link flaps.

Instead of forcing every write to serialize through a single lock-holding primary before acknowledging the shopper, Dynamo accepts writes on *any* reachable storage node (using sloppy quorums and hinted handoff), attaches causal lineage metadata (**version vectors / dotted version vectors**) to every mutation, and shifts conflict resolution to **deterministic read-time semantic reconciliation** (or Conflict-Free Replicated Data Types, CRDTs) before handing the converged cart to a separate, strongly consistent inventory authority at checkout.

> **Quick Thought Experiment**: Suppose a shopper's cart holds `1` coffee grinder. While riding through a subway tunnel with intermittent offline sync, they tap `+1` on their phone (`1 → 2`) and their partner at home also taps `+1` on an iPad (`1 → 2`). When both replicas reconcile, should the converged cart show **`2`** grinders or **`3`** grinders? And does cart convergence guarantee they actually get to buy 3 grinders?
>
> <details>
> <summary>Check your reasoning</summary>
>
> 1. **Quantity should converge to `3` (`1 + 1 + 1`), not `2`!** Taking `max(2, 2) = 2` loses one explicit human "+1" intent. Recording each button press as a distinct causal increment operation (`op_phone: +1`, `op_ipad: +1`) applies each unique `operation_id` exactly once (`1 + 1 + 1 = 3`).
> 2. **No — cart convergence NEVER reserves physical stock!** A shopping cart captures *customer buying intent* (`AP`, availability first). Only at **Place Order** does a separate strongly consistent reservation authority (`CP` inventory ledger) verify whether 3 grinders actually remain in the warehouse and atomically decrement stock.
>
> </details>

::request-flow{notes="Record an addition as an operation with its own identity.|Accept a change under the chosen availability policy.|Keep concurrent changes distinguishable until they can merge.|Apply independent additions once and preserve explicit removals." actions="Write,Copy,Merge,Write,Merge" fork="2" branch="Other region" reason="Accept a concurrent edit" steps="Cart action/Coordinator/Replica versions/Reconciliation"}
::

::scale-bars{title="Dynamo cart quorum at a glance" bars="Write-ack quorum,67,2 of 3 replicas in 6 ms|Read-overlap check,67,2 of 3 replicas (R + W > N)|Sloppy quorum under partition,100,2 healthy fallback disks per write|Cart writes turned away,0,never reject the operation"}
::

## Production Topology & Component Wiring

A modern high-availability shopping cart system cleanly separates **always-available intent capture** from **strongly consistent checkout commit** across five architectural stages:

### 1. Client Intent & Causal Context Propagation
**Browser / Mobile App → CloudFront / Envoy Edge → Stateless Cart API**
- Every `GET /v1/cart` response includes an opaque **`causal_context` token** (a base64-encoded Dotted Version Vector summarizing every replica version the client has observed so far, e.g., `[NodeA: 4, NodeB: 2]`).
- When the shopper clicks "Add Item" or "Remove Item", the client generates a unique **`operation_id` (UUIDv7)** and sends `(operation_id, sku_id, delta, causal_context)` to Envoy.
- Envoy terminates TLS 1.3, enforces per-user token-bucket rate limits, and routes requests to a stateless Cart API pool.

### 2. Consistent-Hashed Ring & Preference Lists
**Cart API → Coordinator Node on Consistent-Hash Ring (Virtual Nodes across 3 AZs)**
- Storage nodes (Riak KV, ScyllaDB/Cassandra with CRDT columns, or a custom Dynamo ring) partition `cart:{user_id}` around a **consistent-hashing ring using Virtual Nodes (`vnodes`, e.g., 128–256 tokens per physical host)** so adding or losing a machine redistributes load evenly across all peers instead of hammering one neighbor.
- For replication factor **`N = 3`**, the ring walker builds an AZ-aware **preference list** of 3 distinct physical machines spanning 3 independent Availability Zones (`NodeA` in `AZ-1`, `NodeB` in `AZ-2`, `NodeC` in `AZ-3`), skipping virtual nodes located in an already-selected AZ.

### 3. Sloppy Quorum & Hinted Handoff Write Path
**Coordinator → Parallel Replica Writes (`W = 2`) + Fallback Hint Spool**
- In normal operation, the Cart API contacts `NodeA` (or any node in the preference list) as **Coordinator**. `NodeA` increments its causal version counter, writes locally to its append-only commit log + memtable, and forwards the write in parallel to `NodeB` and `NodeC`. As soon as **`W = 2` replicas** acknowledge persistence (`1 + 1 = 2`), `NodeA` returns `200 OK` in `< 6 ms`.
- **What if both `AZ-2` and `AZ-3` become unreachable from `NodeA` during a network partition?** A strict Raft/Paxos quorum would throw `503 Unavailable`! Under Dynamo's **Sloppy Quorum**, `NodeA` walks further clockwise down the ring to healthy `NodeD` (`AZ-1`), writes the replica there wrapped in a **Hinted Handoff envelope** (`intended_target = NodeB`), satisfies `W = 2` durable copies across 2 distinct disks immediately, and drains the hinted queue back to `NodeB` automatically once the partition heals!

### 4. Causal Divergence Detection & Sibling Preservation
**Replica Storage Engine → Multi-Version Sibling Retention**
- Suppose Laptop writes through `NodeA` starting from `[A:1]` $\rightarrow$ produces **`v1 = [A:2]`**. Concurrently during a partition, Mobile writes through `NodeB` starting from `[A:1]` $\rightarrow$ produces **`v2 = [A:1, B:1]`**.
- Because neither `[A:2]` nor `[A:1, B:1]` is an ancestor of the other ($A: 2 > 1$, yet $B: 0 < 1$), a true concurrent conflict exists!
- Instead of throwing away the earlier timestamp via naive wall-clock Last-Write-Wins (`LWW`), the storage engine stores **both `v1` and `v2` side-by-side as divergent siblings**.

### 5. Read-Time Semantic Merge, Read Repair & Checkout Handoff
**`GET /cart` (`R = 2`) → Observed-Remove CRDT Merger → Async Read Repair + Checkout Service**
- On the next `GET /cart`, the coordinator queries `R = 2` replicas (`R + W > N`, guaranteeing overlap with the latest healthy write quorum).
- When multiple siblings return, the Cart API runs a deterministic **Add-Wins Observed-Remove Cart Merger**:
  - Distinct `operation_id` additions/increments apply once.
  - Explicit removals erase *only* the specific causal addition tags (`dots`) that existed in the client's `causal_context` when the user tapped Delete — so a brand-new concurrent addition on another device survives ("Add-Wins"), while genuinely deleted items never resurrect as zombies!
- The Cart API returns the unified cart (`new context = [A:2, B:1]`) and fires an asynchronous **Read Repair** write back to all 3 preference-list nodes to collapse the siblings permanently.
- Finally, tapping **Checkout** passes the converged item snapshot to a **strongly consistent Checkout & Inventory Authority** (PostgreSQL `SERIALIZABLE` / Spanner / DynamoDB `TransactWriteItems`) that validates live catalog prices and atomically reserves warehouse units.

## Technology Choices & Critical Parameters

| Layer / Mechanism | Production Technology Options | Critical Operational Parameters | Failure / Misconfiguration Behavior |
| :--- | :--- | :--- | :--- |
| **Quorum & Sloppy Fallback** | **Riak KV** (native DVV siblings), **ScyllaDB / Cassandra**, or **DynamoDB Global Tables** | `N = 3` across 3 AZs; healthy quorum `R = 2, W = 2`; partition fallback `sloppy_quorum = enabled`; `hinted_handoff_max_window = 3h`; per-node hint disk cap `20 GB` | Setting strict `W = 3` lets a single rebooting server take down cart writes. Unbounded hinted-handoff disk queues during a 12-hour AZ outage fill `100%` of surviving nodes' disks and crash the remaining healthy AZs! |
| **Conflict Resolution Model** | **Dotted Version Vectors (DVV)** / **State-Based OR-Map CRDT** | Max items per cart `200`; `max_siblings = 32` hard alert/compaction ceiling; tombstone retention **`14 days`** | Whole-blob wall-clock `LWW` silently drops items added concurrently across tabs or across `20 ms` NTP clock skew. Deleting tombstones in `< 1 hour` resurrects removed items when delayed hints replay! |
| **Background Anti-Entropy** | **Merkle Tree Hash Sync** / ScyllaDB Row-Level Repair | Full anti-entropy cycle **`every 3 days`** (strictly `< gc_grace_seconds = 10 days`); repair stream throttle `50 MB/s` per node | If a node misses a hint (e.g., hint coordinator rebooted) and anti-entropy repair doesn't finish before `gc_grace_seconds` purges delete tombstones, deleted cart items resurrect permanently! |
| **Coordinator Tail-Latency Control** | **Envoy** + Storage Coordinator Client | Replica RPC timeout `40ms`; **Speculative Retry (Hedged Read)** to 3rd replica at **`95th percentile (8ms)`**; overall Cart API SLA `120ms` p99 | Waiting a full `3,000 ms` TCP timeout on one degraded replica before falling over to the 3rd preference-list replica freezes coordinator worker pools during gray hardware failures. |
| **Checkout Reservation Boundary** | **PostgreSQL + PgBouncer** or **Spanner / DynamoDB Transactions** | Atomic conditional decrement `WHERE stock_available >= :qty`; live catalog price diff guard; client `Idempotency-Key` | Treating an eventually consistent `AP` cart as an inventory reservation oversells flash-sale GPUs/sneakers by thousands of units. |

## Capacity & Sizing Math

Let us size a global retail shopping cart cluster supporting **50,000,000 active carts** (`7,500,000` active daily working set), absorbing a Prime Day peak of **120,000 cart reads/sec** and **40,000 cart mutations/sec**.

### Step-by-Step Quorum, Disk & Hinted-Handoff Spool Derivation

1. **Why CRDT / DVV Metadata Must Be Budgeted Explicitly**:
   - A raw `(sku_id, qty)` pair is only `20 bytes`, so beginners often underestimate cart size at `160 bytes`.
   - In an `AP` Observed-Remove CRDT store, every active line item carries its observed causal dot set (`op_id` tags so concurrent increments don't overwrite), price-at-add snapshot (for checkout price-change warnings), and recent removal tombstones waiting out `gc_grace_seconds` — bringing realistic average state to **`~1.40 KB` per cart**.
2. **Sizing the Disaster Hinted-Handoff Spool (`3-Hour` Single-AZ Outage)**:
   - If `AZ-3` (`1/3` of all replicas) goes dark for **3 full hours** during peak `40,000 writes/sec`, every single write in the cluster has 1 of its 3 preference-list replicas inside `AZ-3`!
   - Total hints spooled across the `8` surviving nodes in `AZ-1` and `AZ-2`:
     $$40,000\text{ hints/sec} \times 10,800\text{ s} \times 350\text{ B delta mutation} \approx \mathbf{151.2\text{ GB}} \text{ (~18.9 GB per surviving node!)}$$
   - That single calculation explains why `20–25 GB` of dedicated per-node hint disk quota and a `3-hour` hint window cap prevent a single-AZ outage from filling disks in the remaining two AZs!

| Sizing Dimension | Formula & Multiplier Breakdown | Provisioned Production Result |
| :--- | :--- | :--- |
| **Single Cart Raw Size** | Avg `8` items × (`16 B` SKU + `72 B` causal op-dot tags + `24 B` metadata + `40 B` recent removal tombstones) + `184 B` header/DVV | **`~1.40 KB / cart`** raw (`~850 B` LZ4 on NVMe; `~1.80 KB` in RAM cache with allocator overhead) |
| **Cluster NVMe Storage (`N = 3`)** | $50,000,000\text{ carts} \times 1.40\text{ KB} = 70\text{ GB}$ logical $\times 3$ replicas $\times 1.5$ LSM compaction amplification $\times 1.2$ commit-log/hint buffer | **`378 GB` total NVMe** across cluster (plus `25 GB/node` reserved hint spool) |
| **Hot Working-Set RAM Cache** | $7,500,000\text{ daily carts} \times 1.80\text{ KB} \times 3\text{ replicas}$ | **`40.5 GB` cluster row cache** (`100%` of daily active carts served directly from RAM!) |
| **Cluster Replica Write IOPS** | $40,000\text{ client writes/sec} \times 3\text{ replicas}$ + `~3,600/sec` background read-repair writes (`3%` of reads) | **`123,600 replica writes/sec`** cluster-wide |
| **Cluster Replica Read IOPS** | $120,000\text{ client reads/sec} \times 2$ (`R = 2`: 1 full payload fetch + 1 lightweight digest hash verify) | **`240,000 replica reads/sec`** cluster-wide |
| **Node Fleet & Per-Node Load** | Deploy **12 NVMe nodes** (`4 per AZ`, each `16 vCPU`, `32 GB RAM`, `1 TB local NVMe`) | **`10,300 writes/sec` & `20,000 reads/sec` per node** (`< 30%` CPU, `< 8 ms` p99 latency, full 1-AZ loss survival) |

## Failure Modes: What Happens When You Skip This

### 1. Silent Item Disappearance via Whole-Cart Last-Write-Wins (LWW)
- **Trigger**: A shopper's cart starts with `{Laptop: 1}`. On cellular 5G, their phone adds `{USB-C Charger: 1}` through Coordinator A (`wall_clock = 14:00:02.110`). Simultaneously on office Wi-Fi, their browser adds `{Laptop Sleeve: 1}` through Coordinator B (`wall_clock = 14:00:02.115` — or `14:00:02.095` due to 25 ms NTP drift).
- **Exact Cascade**: If the Cart API reads the whole JSON blob, appends one item in application memory, and executes `SET cart:user_42 <full_json>` using wall-clock Last-Write-Wins, `{Laptop: 1, Laptop Sleeve: 1}` completely overwrites `{Laptop: 1, USB-C Charger: 1}`! No error is logged, `200 OK` was returned to the phone, and the charger silently vanishes from the order.
- **Architectural Fix**: Never perform whole-document LWW overwrites on concurrent collections. Either model mutations at **sub-document / per-item granularity with causal operation IDs** (`CRDT OR-Map`) or retain **version-vector siblings** and merge distinct item additions deterministically on read.

### 2. The Zombie Deleted Item (Naive Set-Union Reconciliation)
- **Trigger**: Reading that Amazon's original cart favored "never losing an addition," an engineering team reconciles divergent sibling carts using simple `Set Union(Sibling_1, Sibling_2)` without tracking causal tombstones. Replica A and B hold `{Camera: 1, Tripod: 1}` while Replica C is isolated by a network blip. The shopper explicitly deletes `Tripod` (writing `{Camera: 1}` to A and B). Five minutes later, Replica C reconnects still holding `{Camera: 1, Tripod: 1}` (plus a new item `SD_Card` added on another tab).
- **Exact Cascade**: `Union({Camera}, {Camera, Tripod, SD_Card})` produces `{Camera, Tripod, SD_Card}` — **resurrecting the deleted `$250` Tripod right before the user taps One-Click Buy**!
- **Architectural Fix**: Implement **Observed-Remove (`OR-Set` / Dotted Version Vector)** semantics: every `ADD(Tripod)` mints a unique causal dot `(NodeA, counter=7)`. When the shopper clicks Remove, the `REMOVE` mutation explicitly tombstones dot `(NodeA, 7)`. During sibling reconciliation, `(NodeA, 7)` is recognized as causally superseded and eliminated, whereas an independent concurrent `ADD(Tripod)` with unseen dot `(NodeC, 4)` cleanly survives.

### 3. Sibling Explosion & Deserialization OOM (Stripped Causal Context)
- **Trigger**: A newly shipped React frontend bug omits the `X-Cart-Causal-Context` header on `POST /cart/items`, sending an empty context `""` on every click while power users or automated B2B procurement scripts add 250 items to a cart.
- **Exact Cascade**: Without incoming causal ancestry, the coordinator must assume *every single mutation* branched concurrently from the initial empty state `[]`! All 250 writes accumulate as **250 parallel unmerged siblings** inside the same key (`250 × 2 KB = 500 KB` payload). Every subsequent `GET /cart` must read `500 KB × 2 replicas = 1 MB` over the wire and run 250-way set reconciliation in CPU, spiking p99 latency past `2 seconds` and starving garbage collection.
- **Architectural Fix**: If a mutating client omits `causal_context`, have the Cart API perform a fast `3 ms` local quorum fetch to attach the current version vector before writing; use **Dotted Version Vectors (DVV)** instead of naive client-ID vector clocks; and enforce a hard `max_siblings = 32` circuit breaker that forces server-side compaction before accepting further blind writes.

### 4. Hinted-Handoff Replay Storm Knocking Down a Recovering AZ
- **Trigger**: `AZ-3` suffers a 2-hour cooling/power maintenance outage during peak evening shopping (`40,000 cart writes/sec`). Sloppy quorums keep user writes succeeding at `100%` availability by spooling hints onto `AZ-1` and `AZ-2` (`40,000 writes/sec × 7,200 s ≈ 288 million hinted mutations`, `~400 GB` across 8 surviving nodes).
- **Exact Cascade**: The instant `AZ-3` comes back online, all 8 nodes in `AZ-1` and `AZ-2` blast 288 million queued hint writes at full NIC line-rate into the 4 cold nodes of `AZ-3` *at the exact same moment* Envoy re-enables `40,000 RPS` live read/write traffic to `AZ-3`! `AZ-3` NVMe write queues saturate, memtables stall, and `AZ-3` immediately crashes again in a flapping death loop.
- **Architectural Fix**: Strictly **rate-limit outgoing/incoming hinted-handoff replay streams (`e.g., 40–60 MB/s per node`)**, keep freshly booted nodes excluded from coordinator read/write preference routing until hint backlog drops below a watermark (or rely on digest reads warming their row cache first), and cap `max_hint_window = 3h`.

## 💡 Tips & Tricks

- **Idiom**: Distinguish **relative delta operations (`INCREMENT +1`, `op_id = uuid`)** from **idempotent state assertions (`REMOVE_OBSERVED_DOTS`)** in your cart wire protocol. Never let a frontend send `SET total_quantity = 2` when the user actually tapped a `+` button once — send the intent (`+1` with a unique `op_id`) so network retries stay idempotent *and* multi-device taps add together accurately.
- **Operations**: Page on-call engineers immediately if **`p99_siblings_per_key > 3`** or **`hinted_handoff_files_bytes > 5 GB/node`**. An `AP` system hides network partitions from customers so effectively that a broken cross-AZ router ACL can silently accumulate divergence for hours unless sibling metrics are watched like hawks.
- **Latency**: Use **Digest Reads + Speculative Hedging**: on `R = 2`, ask Replica 1 for the **full cart bytes** and ask Replica 2 for *only* a **32-byte SHA/XXHash version digest**. When replicas are in sync (`99.8%` of reads), you cut cross-AZ read bandwidth nearly in half — fetching Replica 2's full payload *only* when the digest mismatches!
- **Safety**: Enforce a **Checkout Price & Stock Re-Validation Gate**. When transitioning from `Cart (AP)` to `Order (CP)`, compare every item's `price_at_cart_add` against the live Catalog Service price; if a laptop's sale ended 2 hours ago and jumped from `$899` to `$1,099`, halt checkout and ask for explicit customer confirmation instead of charging `$1,099` silently.
- **Cost**: Isolate anonymous **unauthenticated guest carts** (`85%` abandonment rate, heavy bot/crawler traffic) in a separate short-TTL (`7-day`) storage keyspace or Redis Cluster tier so scraper junk never bloats LSM compaction or Merkle trees for logged-in buyers.

## ⚠️ Edge Cases & Gotchas

- **Rejoining a Long-Dead Node Past `gc_grace_seconds` Resurrects Millions of Deletions**: Suppose `gc_grace_seconds = 10 days` (after 10 days, healthy replicas permanently purge deletion tombstones during compaction to reclaim disk). If a hardware-faulted node sits powered off for **12 days** and a technician boots it back into the ring *without wiping its stale disk*, its 12-day-old pre-delete rows no longer have matching tombstones on healthy peers — instantly resurrecting every deleted cart item across 12 days of traffic! **Rule**: Any node offline longer than `gc_grace_seconds` MUST have its data directory wiped and re-bootstrapped from peers.
- **Client-ID Vector Clock Bloat**: Amazon's 2007 paper noted that keying vector-clock entries by transient client/request actors causes metadata size to grow unboundedly unless pruned (and timestamp-based pruning reintroduces clock-skew bugs!). Always key version vectors exclusively on **stable storage replica node IDs** using **Dotted Version Vectors (`N = 3` entries per key, `< 96 bytes` forever!)**.
- **Coupons, Free-Gift Bundles & Minimum-Spend Rules Cannot Live Inside the CRDT**: On Mobile (offline), Alice removes a `$120` jacket. Concurrently on Desktop, Alice applies `"Promo: Free $30 Scarf on orders over $100"` which passes validation against her local `$120` cart. When merged, the cart holds only the `$0` free scarf! Never persist promotional prices or free-gift entitlements as independent cart truth — store only `(sku_id, qty)` + `applied_coupon_codes[]` and **recompute promotional math purely as a derived pure function** on every read and at checkout.
- **Guest vs Logged-In Cart Merging at Login**: When an anonymous shopper adds 3 items as a guest (`guest_cart_991`) and then signs into an existing account (`user_cart_42` already holding 2 items from last week), never overwrite `user_cart_42` with `guest_cart_991`! Feed `guest_cart_991`'s active item dots into `user_cart_42` through the **exact same Add-Wins CRDT merge function**, then tombstone `guest_cart_991` so logging in on multiple devices stays idempotent.
- **Read-Your-Own-Writes Flicker Under Sloppy Failover**: During an active partition where `NodeA` wrote a sloppy hint to `NodeD`, if the user's very next request lands behind a load balancer talking to isolated `NodeB` + `NodeC` on the *other* side of the partition, `R = 2` returns the pre-edit cart (`item disappears on refresh!`). Mitigate UX flicker by caching the client's merged cart locally in browser `IndexedDB`/memory paired with the `causal_context` version so the UI never regresses backward below a causal version the device itself just authored!

## 🧠 Spot the Architecture Flaw

A retail engineering team deploys a **9-node Cassandra cluster** (`RF = 3` across `AZ-a`, `AZ-b`, `AZ-c`; `W = LOCAL_QUORUM (2)`, `R = LOCAL_QUORUM (2)`). They model the shopping cart table as:
`PRIMARY KEY (user_id)` with a single `items_json TEXT` column holding the serialized array of items.

Whenever a user adds or deletes an item (`25,000 mutations/sec` peak), their Go API:
1. Executes `SELECT items_json FROM carts WHERE user_id = ?`
2. Parses the JSON in Go memory, mutates the slice, and serializes it back
3. Executes `UPDATE carts SET items_json = ? WHERE user_id = ?` (using Cassandra's default coordinator wall-clock timestamp)

To save NVMe space, an SRE also tunes **`gc_grace_seconds = 1800` (`30 minutes`)** while leaving **`max_hint_window_in_ms = 10800000` (`3 hours`)**, and later migrates to per-item rows `PRIMARY KEY (user_id, sku_id)` using `DELETE FROM cart_items WHERE user_id = ? AND sku_id = ?`.

**Explain the exact data-loss bug in their first schema AND the exact zombie-data bug in their second schema during a 75-minute `AZ-c` network outage.**

<details>
<summary>Check your reasoning</summary>

1. **Schema #1 Bug — Concurrent Read-Modify-Write Race + Wall-Clock LWW Silent Data Loss**:
   - Even with `LOCAL_QUORUM (2)` healthy, two concurrent mutations (e.g., rapid double-"Add to Cart" clicks on two related product recommendations, or phone + laptop) both `SELECT` `[{sku: "A"}]` at `t = 0 ms`.
   - Worker 1 writes `[{sku: "A"}, {sku: "B"}]` (`ts = 100.004 ms`); Worker 2 writes `[{sku: "A"}, {sku: "C"}]` (`ts = 100.009 ms`, or `99.985 ms` if Worker 2's coordinator has `25 ms` NTP lag!). Cassandra's cell-level Last-Write-Wins silently overwrites the entire `items_json` string, **permanently deleting SKU B** despite returning `200 OK` to the customer!
2. **Schema #2 Bug — `max_hint_window (3h) > gc_grace_seconds (30m)` Tombstone Resurrection**:
   - During a 75-minute `AZ-c` outage, a shopper deletes `sku_id = 'TV_85_INCH'` at `minute 5`. `AZ-a` and `AZ-b` write a row tombstone and spool a hint for `AZ-c`.
   - At `minute 40` (exceeding `gc_grace_seconds = 30m`!), routine LSM compaction runs on `AZ-a` and `AZ-b`, **permanently garbage-collecting and erasing the tombstone**!
   - At `minute 75`, `AZ-c` comes back online. Its local disk still holds the old pre-outage `'TV_85_INCH'` row (`written yesterday`). Even if hints drop or anti-entropy/read-repair inspects all 3 replicas (`AZ-a: nothing`, `AZ-b: nothing`, `AZ-c: TV_85_INCH`), because `AZ-a` and `AZ-b` threw away their delete tombstones at minute 40, Cassandra concludes `AZ-a` and `AZ-b` *missed* the insert and **replicates the deleted `$2,000` TV right back onto `AZ-a`, `AZ-b`, and the customer's checkout page**!

**The Fix**:
- Store per-item entries with **causal operation IDs / Dotted Version Vectors (Add-Wins OR-Map CRDT)** rather than read-modify-writing whole JSON blobs under wall-clock LWW.
- Enforce the golden tombstone invariant: **`gc_grace_seconds` (`e.g., 10 days = 864,000s`) MUST strictly exceed both `max_hint_window` (`3 hours`) AND your full cluster Merkle-tree repair cadence (`3 days`)**!

</details>

### Example Sibling Divergence & Read-Time CRDT Merge Trace

| Timeline Step | Device / Coordinator | Incoming `causal_context` | Mutation Executed | Stored Replica Versions |
| :--- | :--- | :--- | :--- | :--- |
| **`t = 0s`** | Initial Seed (`NodeA`) | `[]` | `ADD(Coffee_Grinder, +1, op_1)` | `[A:1] → {Grinder: [op_1]}` (Synced to A, B, C) |
| **`t = 12s` (AZ Split)** | Phone via `NodeA` | `[A:1]` | `ADD(Coffee_Grinder, +1, op_2)` | `NodeA` holds **`[A:2] → {Grinder: [op_1, op_2]}`** |
| **`t = 14s` (AZ Split)** | iPad via `NodeB` | `[A:1]` | `ADD(Coffee_Grinder, +1, op_3)` + `ADD(Filters, +1, op_4)` | `NodeB` holds **`[A:1, B:1] → {Grinder: [op_1, op_3], Filters: [op_4]}`** |
| **`t = 45s` (Partition Heals)** | Laptop `GET /cart` (`R = 2`) | Reads `[A:2]` & `[A:1, B:1]` | **CRDT Union of Un-Tombstoned Op-Dots** + Async Read Repair | **`[A:2, B:1] → {Grinder: 3 [op_1, op_2, op_3], Filters: 1 [op_4]}`**! |

### Quorum Trade-Off Cheat Sheet (`N = 3` Replicas)

| Configuration (`N = 3`) | Write Latency & Availability | Read Consistency Guarantee | Best Production Fit |
| :--- | :--- | :--- | :--- |
| **Strict Quorum (`R = 2, W = 2`, Sloppy Off)** | Survives `1` dead AZ; blocks if `2` AZs unreachable | **Strong overlap ($R + W = 4 > 3$)** — single version under non-concurrent edits | User account settings, profile preferences |
| **Dynamo Always-Writable (`R = 2, W = 2` + Sloppy Fallback)** | **Never blocks writes** as long as any reachable storage node exists | Strong in healthy steady state; **requires CRDT / DVV sibling merge** after partition heals | **E-commerce shopping carts**, collaborative wishlists, play queues |
| **Fast Local (`R = 1, W = 1`)** | Lowest tail latency (`1` local AZ hop) | **Weak ($1 + 1 \le 3$)** — read-your-own-writes flicker even with zero failures! | Non-critical telemetry counters, view history hints |

### Production Checklist Before Deploying an `AP` Cart Tier

- **Causal Context Round-Tripping**: Require every write endpoint to echo the client's last observed `causal_context` (Dotted Version Vector), performing a local quorum pre-read if a legacy client omits it.
- **Tombstone Safety Invariant**: Verify `gc_grace_seconds` (`10+ days`) strictly exceeds both `max_hint_window` (`3 hours`) and your automated Merkle-tree anti-entropy repair schedule (`3 days`).
- **Sibling Alerting**: Instrument `p99_siblings_per_read` and `max_siblings_compacted` so hidden cross-AZ packet drops or broken client headers surface in minutes rather than days.
- **Derived Pricing & Promos**: Store only raw SKU quantities and coupon codes inside the CRDT; re-evaluate live prices, tax, bundle rules, and physical inventory inside a strongly consistent (`CP`) checkout boundary.
- **Recovery Throttling**: Cap hinted-handoff disk usage (`20–25 GB/node`) and rate-limit hint replay (`<= 50 MB/s`) so a healing Availability Zone is never crushed by its own recovery stream.

**Related lessons** · [Consensus and leader election](/architecture/37-consensus-and-leader-election) · [CAP during a partition](/architecture/06-cap-during-a-partition) · [Consistency models](/architecture/36-consistency-models) · [E-commerce checkout](/architecture/82-e-commerce-checkout)
