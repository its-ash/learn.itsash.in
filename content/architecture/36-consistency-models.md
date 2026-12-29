---
title: "Consistency models"
description: "Match read guarantees to user promises."
section: "Distributed systems"
tags: ["distributed systems", "writer", "commit position", "replica", "reader"]
---

# Consistency models

💡 **In plain English**: Five consistency levels in order of strength: (1) *linearizable* (read reflects all prior writes everywhere), (2) *causal + read-your-writes* (you see your own edits), (3) *monotonic reads* (you never see an older state than one you already saw), (4) *bounded staleness* (never more than ΔT behind), (5) *eventual* (converges eventually). Pick the cheapest one that satisfies the product promise.

Imagine a user changing their account privacy setting from **Public** to **Private**, clicking Save, and immediately seeing the page reload with **Public** still displayed—or worse, having a stranger's search query hit another server two seconds later and expose a private post the author just locked down.

### The two-horn replication trade-off

Every time you replicate data across more than one machine—whether for read scaling across PostgreSQL replicas, multi-AZ high availability, or cross-region low latency—the speed of light and serialization queues force an inescapable trade-off.

If every read and write must coordinate across a global quorum before replying, your user waits 80–250 milliseconds on cross-ocean fiber and loses availability during network partitions. If writes return as soon as one primary commits while replicas catch up asynchronously, reads are blazingly fast (1–3 milliseconds locally), **but different servers temporarily tell different truths about the present**.

A Principal Architect never treats "consistency" as a single database-wide checkbox. Instead, you **assign the exact consistency model per operation** based on what your product contract promises the human on the other side: **linearizability** for security revocations, wallet debits, and scarce locks; **causal / read-your-writes + monotonic reads** for an author's own session; and **bounded eventual consistency** for high-fanout public feeds and directories.

::request-flow{notes="Commit the user’s profile edit.|Return a revision describing the minimum acceptable state.|Check applied progress against the requested revision.|Route elsewhere if this copy is still too old." actions="Commit,Replay,Query,Read" fork="2" branch="Primary read" reason="Avoid replica delay" steps="Writer/Commit position/Replica/Reader"}
::

::mask-matrix{title="Who is allowed to see what. by read path" columns="Ungated replica read. X-Min-LSN gate. Quorum primary" rows="Debit wallet or revoke key. warn;stale replica can approve a spent card. good;primary fallback. good;never routed here|Author edits own profile. warn;Maya hit Replica B stuck at LSN 0-16B1000. good;block stale and fall back. good;1-3 ms and still correct|Search hits the locked profile. warn;2 s later a stranger sees Private data. good;token check before render. good;fine for public data|Public feed pages. good;1-3 ms local replicas. good;unnecessary overhead. good;fine without checks"}
::

**Quick thought experiment** · User Maya updates her display bio (`Write 1` commits on the Primary at WAL LSN `0/16B3748`). Her browser reloads `GET /profile` (routed to `Replica A`, which has already replayed `0/16B3748`), so she sees her new bio! Three seconds later she refreshes again, and the load balancer routes `GET /profile` to `Replica B`, which is delayed behind a heavy reporting query at LSN `0/16B1000`. What user-visible bug occurs, and which specific consistency guarantee was violated?

<details>
<summary>Check your reasoning</summary>

Maya sees her profile **travel backward in time**—her new bio appears, then mysteriously vanishes on refresh, tricking her into re-typing and re-submitting it!

This violates **Monotonic Reads** (which guarantees that once a client observes state at revision $R$, no subsequent read by that client will ever return state older than $R$), even though her *first* read accidentally satisfied Read-Your-Writes.

</details>

## Production Topology & Component Wiring

How do high-scale production systems serve 95%+ of reads from cheap, low-latency asynchronous replicas *without* ever showing users stale "ghost" state after their own writes? By wiring **Commit Position Tokens (WAL LSN / GTID fencing)** end to end:

1. **Client → L7 Envoy / NGINX → Stateless App Tier**:
   - Every mutation (`POST / PUT / PATCH / DELETE`) routes through **PgBouncer** (`pool_mode = transaction`) to the **Primary PostgreSQL** node (or Raft range leader in CockroachDB / Spanner).
2. **Primary Commit & Revision Token Extraction**:
   - When the Primary commits Maya's profile edit, PostgreSQL assigns a strictly monotonically increasing 64-bit **Write-Ahead Log Sequence Number (WAL LSN)**—for example, `pg_current_wal_lsn() = 0/4A008F20` (in MySQL 8.0, an executed `GTID` set; in etcd, a Raft `mod_revision`).
3. **App Tier → Client Session Token**:
   - The API returns the HTTP mutation response carrying an opaque, HMAC-signed consistency token header or short-lived cookie: `X-Min-LSN: 0/4A008F20` (carrying a 15-second expiry window, since healthy replicas catch up well inside 15 seconds).
4. **Subsequent Read → Replica LSN Gate**:
   - When Maya's browser requests `GET /profile` 40 milliseconds later, it echoes `X-Min-LSN: 0/4A008F20`.
   - The app server selects a read replica from its read pool and compares `0/4A008F20` against that replica's locally polled replay position (`pg_last_wal_replay_lsn()`, refreshed every 10–20 ms by a lightweight background poller per replica pool, or verified inline).
5. **Fast Replica Hit vs Transparent Primary Fallback**:
   - **Replica Caught Up (`replay_lsn >= 0/4A008F20`)**: The replica serves the read locally in **1.5 ms**! Better yet, the response updates the client's `X-Min-LSN` whenever it observes a higher applied LSN—simultaneously guaranteeing **Read-Your-Writes** *and* **Monotonic Reads** across replica switches!
   - **Replica Still Behind (`replay_lsn < 0/4A008F20`)**: If replication lag exceeds Maya's 40 ms browser turnaround, the app server either waits briefly (such as MySQL `WAIT_FOR_EXECUTED_GTID_SET(..., 0.015)` capped at 15 ms) or **transparently routes that single read to the Primary**!

### Mapping Real Product Operations to Consistency Tiers

Never pay the linearizability latency and availability tax for operations that don't need it—and never put money or access control on eventual reads:

| Product Operation | Required Consistency Guarantee | Exact Routing & Storage Path | Why Weaker Breaks / Why Stronger Wastes Capacity |
|---|---|---|---|
| **Revoke API Key / Reset Password / Deduct Wallet Balance** | **Linearizable (Strong)** | Primary DB (fenced leader) or consensus quorum (`ReadIndex` / `SERIALIZABLE` on Primary) | Eventual lag lets a stolen token or double-spend succeed after revocation/deduction was confirmed. |
| **Author Viewing Own Edited Profile, Cart, or Comment** | **Read-Your-Writes + Monotonic Reads** | Async Read Replica gated by client `X-Min-LSN` token, falling back to Primary only if `replay_lsn < min_lsn` | Prevents "my edit vanished!" confusion while keeping 98% of session reads off the Primary. |
| **Chat Thread Reply Following Original Message** | **Causal Consistency** | Partitioned by `channel_id` + causal sequence/version check before rendering reply | Prevents viewers from seeing `"Yes, I agree!"` *before* seeing the question being answered! |
| **Public Follower Count, Like Counter, Search Directory** | **Bounded Staleness / Eventual** | Redis cache (`TTL = 30s`) + Async Read Replicas / Elasticsearch (`lag < 5s`) | Nobody notices if a celebrity's `"1.4M followers"` lags by 3 seconds; strong reads here would melt the Primary. |

## Technology Choices & Critical Parameters

Understanding exact engine replication parameters prevents the classic shock where engineers enable `"synchronous replication"` and *still* get stale reads:

| Consistency Model | Real-World Guarantee | Typical Production Mechanism & Parameters | Latency & Availability Cost |
|---|---|---|---|
| **Linearizable** | Operations take effect atomically at one real-time instant between call and return; global real-time ordering across all clients. | **etcd** (`linearizable` ReadIndex), **Google Spanner** (TrueTime), **CockroachDB**, or **PostgreSQL Primary** (`synchronous_commit = remote_apply` if reading sync standby). | Quorum RTT (`2–5 ms` multi-AZ, `80–180 ms` multi-region); minority partitions reject requests ([CAP](/architecture/06-cap-during-a-partition)). |
| **Causal + Session (`RYW`, `Monotonic`)** | Causally linked writes appear in order; one session always sees its own writes and never steps backward in time. | **PostgreSQL** `pg_current_wal_lsn()` + `pg_last_wal_replay_lsn()`, **MySQL** `GTID`, **MongoDB** Causal Sessions (`readConcern: majority` + `operationTime`). | Local replica speed (`1–3 ms`); < 2% of post-mutation reads touch Primary. |
| **Bounded Staleness** | Reads never lag the primary by more than $\Delta T$ seconds or $K$ versions; excessively lagging replicas leave the pool. | **Azure Cosmos DB** Bounded Staleness, or **HAProxy / Envoy** health check ejecting replicas where `replay_lag > 5s`. | Fast local reads; requires circuit-breaker cap so mass lag doesn't dump 100% of traffic onto Primary. |
| **Eventual Consistency** | Replicas converge to identical state once writes cease; temporary divergence allowed. | **Cassandra / ScyllaDB** (`LOCAL_ONE`), **CDN Edge Caches**, **Elasticsearch** async projections. | Sub-millisecond edge/local reads and maximum partition availability; requires LWW timestamps or CRDT conflict merging. |

### Critical Engine Knobs Every Architect Must Know

- **PostgreSQL `synchronous_commit` Levels**:
  - `local`: Primary flushes WAL to local NVMe before replying; standbys replicate asynchronously (`0.5–15 ms` typical lag; risk of losing a few ms of commits if Primary NVMe dies unrecoverably).
  - `on` (with `synchronous_standby_names = 'FIRST 1 (az2, az3)'`): Primary waits for 1 standby in another AZ to write and `fsync` WAL to disk (**zero RPO data loss** on AZ death, **but the standby has NOT applied those WAL records to queryable heap/index buffers yet**!).
  - `remote_apply`: Primary waits until the synchronous standby both flushes *and replays* the WAL into visible MVCC memory—allowing linearizable reads off that synchronous standby at the cost of `+1.5 to +4 ms` commit latency.
- **Dynamo / Cassandra Quorum Overlap ($R + W > N$)**:
  - With replication factor $N = 3$, writing at `LOCAL_QUORUM` ($W = 2$) and reading at `LOCAL_QUORUM` ($R = 2$) guarantees $2 + 2 > 3$ (the read set intersects the write set on at least 1 node).
  - *Subtle nuance*: Quorum LWW without Paxos/Lightweight Transactions (`IF` conditions) is still **not strictly linearizable** during concurrent writes if NTP clocks drift across coordinators, and incomplete failed writes can exhibit "read repair flip-flop" until read-repair settles!

## Capacity & Sizing Math

Suppose your social SaaS platform serves **60,000 read RPS** and **1,500 write RPS** across **1 Primary PostgreSQL node** (32 vCPU, 128 GB RAM, NVMe) and **5 Asynchronous Read Replicas**:

| Sizing Dimension | Steady State (`25 ms` Replica Lag) | Batch Import Spike (`400 ms` Lag) | Capacity & Engineering Takeaway |
|---|---|---|---|
| **Unreplicated Writes in Flight** | $1,500 \times 0.025\text{ s} \approx \mathbf{38\text{ writes}}$ | $1,500 \times 0.400\text{ s} = \mathbf{600\text{ writes}}$ | Without LSN gating, 100% of <100ms post-save reloads hit stale replicas during lag spikes! |
| **Public Browsing Reads (No Token)** | `57,000 RPS` → 5 Replicas (`11.4k/node`) | `57,000 RPS` → 5 Replicas (`11.4k/node`) | 95% of read traffic never touches Primary regardless of replica lag! |
| **Session Reads (`X-Min-LSN` Gated)** | `3,000 RPS` → Replicas (`80ms RTT > 25ms lag`) | `3,000 RPS` → **Primary Fallback** (`80ms < 400ms`) | Only recent authors fall back during spikes—zero Read-Your-Writes bugs! |
| **Total Primary QPS Load** | `1,500 writes/s` + `~0 reads/s` = **`1,500 QPS`** | `1,500 writes/s` + `3,000 PK reads/s` = **`4,500 QPS`** | Well inside 32-vCPU Primary ceiling (`~25,000` point-lookup QPS, `< 20%` CPU). |
| **Primary Outbound WAL Stream** | `1,500/s × 2.5 KB × 6 streams` = **`22.5 MB/s`** | Burst `~45 MB/s` (`360 Mbps`) | `< 4%` of 10 Gbps NIC; lag comes from replica replay contention, not network! |
| **PgBouncer Pool Sizing** | Primary: `pool_size = 50`; Replicas: `60/node` | Primary fallback cap: token bucket `5,000 RPS` | Hard circuit-breaker cap prevents runaway misconfigurations from saturating Primary. |

1. **Quantifying the Stale Visibility Window**:
   - Normal cross-AZ WAL streaming + apply lag averages **25 milliseconds**, spiking to **400 milliseconds** during hourly batch analytics imports.
   - At 1,500 writes/second, a 400 ms lag window means $1,500 \times 0.4\text{ s} = \mathbf{600\text{ committed transactions}}$ exist on the Primary that are completely invisible on lagging replicas!
   - If your frontend immediately fetches `GET /resource` within 80 ms of `POST /resource` and routes all `GET` traffic across the 5 replicas, **100% of users experience ghost missing edits** during that 400 ms lag spike!

### Production Consistency Pre-Launch Checklist

- **Token Cryptography & Expiry**: Sign `X-Min-LSN` tokens (or store `(session_id → min_lsn)` in regional Redis with a `15s` TTL) so malicious clients cannot craft `X-Min-LSN: FFFFFFFF/FFFFFFFF` to force 100% of their traffic onto your Primary DB as an application-layer DoS attack!
- **Fallback Circuit Breaker**: Enforce a process-wide or Redis-coordinated fallback budget (`<= 5,000 RPS` total to Primary) so a broken replica WAL receiver never collapses Primary write availability.
- **Replica Health Separation**: Use **two separate replica thresholds**: a tight session threshold (`replay_lsn >= client_min_lsn`) for author reads, and a generous pool-ejection threshold (`lag > 30s`) for public browsing reads.
- **CDC / Cache Version Ordering**: Ensure every Redis cache population path checks monotonic `lsn` or `entity_version` before writing so lagging replica reads never overwrite fresher cache invalidations.
- **Dedicated Analytical Replica Pool**: Isolate long-running BI and `COPY` queries onto dedicated reporting replicas (`hot_standby_feedback = off`) so MVCC lock conflicts never delay WAL replay on customer-facing replicas.
- **Explicit Session Token Cleanup**: Bound `X-Min-LSN` token lifetime to `10–15 seconds` so clients automatically return to 100% cheap replica routing once normal replication catch-up completes.
2. **Primary Fallback Load Sizing (With `X-Min-LSN` Gating)**:
   - Assume every one of the 1,500 writes/second triggers **2 immediate follow-up reads** by that author within 120 ms (`3,000 author-session reads/second`), while the remaining **57,000 read RPS (95%)** are other users browsing feeds without a fresh personal write token.
   - **Normal steady state (`25 ms` replica lag vs `80 ms` browser RTT)**: By the time the browser receives the `POST` response and sends the follow-up `GET` 80 ms later, `80 ms > 25 ms`—all 5 replicas have **already replayed the LSN**! Primary fallback traffic $\approx \mathbf{0\text{ RPS}}$.
   - **During a `400 ms` replica lag spike**: Only the `3,000 RPS` carrying `X-Min-LSN > replica_replay_lsn` fall back to the Primary, while all **57,000 browsing RPS** keep reading from the 5 replicas!
   - Peak Primary load during lag spike: $1,500\text{ writes/s} + 3,000\text{ PK index reads/s} = \mathbf{4,500\text{ QPS}}$ (~18% of a 32-vCPU Primary's 25,000-QPS point-lookup capacity). You achieve 100% Read-Your-Writes accuracy without ever threatening Primary stability!
3. **Primary Outbound WAL Bandwidth Math**:
   - At 1,500 writes/s × 2.5 KB average WAL record (heap tuple + B-tree index deltas) = **$3.75\text{ MB/s}$ per replica**.
   - Across 5 streaming replicas + 1 S3 archive stream (6 streams): $6 \times 3.75\text{ MB/s} = \mathbf{22.5\text{ MB/s}}$ ($180\text{ Mbps}$)—under 2% of a 10 Gbps NIC. This proves replica lag spikes rarely stem from network bandwidth; they almost always stem from **single-process WAL startup replay contention or long-running `SELECT` queries blocking MVCC vacuum/replay conflicts on the replica**.

## Failure Modes: What Happens When You Skip This

### Consistency Anomaly Failure Matrix

| Failure Mode | Violated Guarantee | Blast Radius | Architectural Fix |
|---|---|---|---|
| **Revoked Token Still Works** | Linearizability on AuthZ | Ex-employee downloads data for 2m post-termination | Authoritative Primary / sync revocation-set check |
| **Lag Health-Check Stampede** | Primary Capacity Isolation | `60,000` read RPS dumped onto Primary → total outage | Token-bucket cap on Primary fallback (`<= 5,000 RPS`) |
| **Stale Cache-Aside Refill** | Monotonic Cache Coherence | `20 ms` replica lag frozen into a `2-hour` stale price | Versioned Redis Lua CAS or WAL CDC cache population |
| **Deposed Primary Local Reads** | Leader Quorum Lease | Dual-primary double-spends during AZ partition | Hardware watchdog lease fencing / Raft `ReadIndex` |

### Detailed Cascade Walkthroughs

- **Security Revocation Bypass via Eventual Cache & Lagging Replicas**:
  - *Trigger*: An enterprise security admin terminates a compromised contractor (`UPDATE users SET active = false`), which commits on Primary. However, API Gateway pods cache JWT user-active flags in local pod RAM for 120 seconds, and document downloads query async replicas lagging by 2 seconds.
  - *Exact Cascade*: The attacker's automated exfiltration script downloads thousands of sensitive customer files for two full minutes *after* the admin's UI displayed `"Access Terminated"`.
  - *Architectural Fix*: Access revocations, role demotions, MFA changes, and spend limits must check an **authoritative linearizable/primary store** (or a single-truth Redis revocation set pushed synchronously before returning `200 OK` on revocation), never un-invalidated local pod TTL caches.
- **All-Traffic Primary Failover Stampede When Replicas Lag**:
  - *Trigger*: An engineer configures HAProxy to mark any PostgreSQL read replica `DOWN` if `replication_lag > 1 second`, routing traffic to remaining replicas—and falling back to Primary if all replicas are `DOWN`. A heavy migration creates 1.5 seconds of lag across all 5 replicas simultaneously.
  - *Exact Cascade*: HAProxy marks all 5 replicas `DOWN` at the exact same instant and dumps all **60,000 read RPS** onto the single 32-vCPU Primary! Primary CPU hits 100%, PgBouncer queues saturate, writes halt, and a harmless 1.5-second staleness blip turns into a **total site blackout**.
  - *Architectural Fix*: Never automatically dump 100% of eventual-tolerant read traffic onto the Primary! Protect Primary fallback with a strict token-bucket concurrency limit (e.g., max `5,000 fallback RPS`), isolate analytical queries onto dedicated offline replicas, and serve 2-second-stale public directory reads rather than crashing the Primary.
- **Cache-Aside Poisoning From a Lagging Read Replica**:
  - *Trigger*: Writer updates Item #42's price from `$100` to `$150` on Primary and deletes `cache:item:42` in Redis. Eight milliseconds later, a browsing request misses Redis, queries **Lagging Replica #3** (which still holds `$100`!), and populates `cache:item:42 = $100` into Redis with a **2-hour TTL**!
  - *Exact Cascade*: A transient 20-millisecond replication lag permanently freezes into a **2-hour stale `$100` price bug** across every user!
  - *Architectural Fix*: Include the monotonic `version` / WAL `lsn` inside cached values and use an atomic Redis Lua `SET-IF-HIGHER-VERSION` script (or populate Redis sequentially from the Primary's WAL CDC / [Outbox](/architecture/40-outbox-and-consumer-inbox) stream rather than racing read-replica cache fills right after invalidation).
- **Split-Brain Partitioned Old Primary Serving Stale Linearizable Reads**:
  - *Trigger*: Network partition isolates `Primary A` in AZ-1 while Patroni/Sentinel promotes `Replica B` in AZ-2 to become the new Primary. `Primary A` still has 15 API pods in AZ-1 connected to it and continues serving `SELECT balance` queries from local memory for 20 seconds before noticing its consensus lease died.
  - *Exact Cascade*: API pods in AZ-1 approve withdrawals against stale pre-partition balances while AZ-2 also approves withdrawals on `Primary B`—classic double-spend!
  - *Architectural Fix*: Enforce bounded leader leases backed by hardware/kernel watchdog fencing (so `Primary A` halts before `Primary B` can accept traffic) or use true consensus `ReadIndex` quorum verification (CockroachDB / Spanner / etcd).

## 💡 Tips & Tricks

- **Latency**: Scope `X-Min-LSN` tokens **per session or mutated resource**, never globally! If every write updated a single global Redis `"latest_cluster_lsn"` key required by all readers, 100% of users would chase the bleeding edge of the Primary WAL and defeat your read replicas completely.
- **Operations**: On user-facing PostgreSQL read replicas, tune `max_standby_streaming_delay = 5s` (instead of `30s` or `-1`) and route long BI queries to a separate dedicated reporting replica. Otherwise, a single 40-second query on a user-facing replica stalls WAL replay across *every table* on that replica to prevent MVCC snapshot conflicts!
- **Clarity**: Keep **ACID Isolation** (concurrent multi-statement transaction visibility *within one node*, like `REPEATABLE READ` vs `SERIALIZABLE`) distinct in your head from **Replication Consistency** (single-object freshness *across distributed copies*, like Linearizable vs Eventual). `SERIALIZABLE` on Primary paired with async replica reads still serves stale reads!
- **Debug**: Track `replica_lsn_gate_fallbacks_total` by endpoint in Prometheus. When fallback percentage rises from `0.5%` to `15%`, you get an early warning that replica replay saturation has crossed human click latency before customers notice sluggish pages.
- **Cost**: In multi-region deployments (e.g., Primary in `us-east-1`, local read replicas in `eu-central-1` and `ap-southeast-1` with `90–180 ms` speed-of-light WAL lag), store a tiny `session_write_lsn` key in regional Redis or an encrypted cookie for `5 seconds` after a user edits data—letting European browsers read local `2 ms` Frankfurt replicas 99.5% of the time and only pay the `90 ms` transatlantic Primary read RTT immediately after their own `POST`!

## ⚠️ Edge Cases & Gotchas

- **`synchronous_commit = on` Still Allows Stale Reads on the Sync Standby**: By default in PostgreSQL, `synchronous_commit = on` only waits for the standby to **flush WAL bytes to disk**, *not* to replay them into shared memory! A `SELECT` routed to that exact synchronous standby 2 milliseconds later can still return the old row unless you set `synchronous_commit = remote_apply` or check `pg_last_wal_replay_lsn()`.
- **Last-Write-Wins (LWW) Wall-Clock Skew Silent Data Loss**: In leaderless quorum systems (Cassandra / Dynamo-style LWW), concurrent updates are ordered by coordinator wall-clock timestamp. If `Node 1`'s NTP clock drifts +120 ms ahead of `Node 2`, `Node 1`'s write at `10:00:00.200` permanently shadows and discards `Node 2`'s causally *later* write executed 50 ms afterward (stamped `10:00:00.130`). Use explicit version vectors, CRDTs, or consensus CAS when concurrent edits matter.
- **Cross-Service Eventual Pipeline Race**: User uploads a PDF to `DocumentService` (metadata written to Document Primary DB), which publishes `DocumentUploaded` to Kafka. Five milliseconds later, `IndexingWorker` consumes the Kafka message and calls `GET /documents/99` on `DocumentService`—which hits a lagging read replica and gets `404 Not Found`! Always pass the producer's `min_lsn` / `entity_version` inside async Kafka event headers so downstream consumers request sufficient freshness!
- **Load Balancer Sticky Sessions Break Monotonicity on Pod/Replica Restart**: Pinning a user's IP to `Replica 2` provides Monotonic Reads *only while `Replica 2` stays healthy*. The moment `Replica 2` restarts or scales down, the load balancer shifts the user to `Replica 4`—which may lag 1.5 seconds behind what the user already saw on `Replica 2`! Always carry the client's observed revision token (`X-Min-LSN`) rather than trusting TCP stickiness alone.
- **Negative Cache Poisoning (`404` Cached Before Replica Sees New Row)**: User creates `org/acme-corp` on Primary (`t = 0ms`) and immediately shares the link in Slack. A coworker clicks the link at `t = 15ms`, misses Redis, hits a lagging replica (`0 rows`), and your cache-aside code writes `org:acme-corp = NOT_FOUND` into Redis with a `5-minute negative-cache TTL`! Keep negative-cache TTLs ultra-short (`1–3 seconds`) or verify `NOT_FOUND` against Primary/LSN before negative-caching mutable namespaces.

## 🧠 Spot the Architecture Flaw

A live English-style collectible auction site runs hot 60-second countdown finales (`POST /auctions/{id}/bids` and `GET /auctions/{id}`):
- Database tier: **1 Primary MySQL 8.0** node + **4 Async MySQL Read Replicas** across 3 AZs (peak finale replication lag: **350 ms**).
- Write path (`POST /bids`, **80 accepted bids/second** during a hot finale): Runs `SELECT high_bid ... FOR UPDATE` on Primary MySQL, validates `incoming_bid > high_bid`, commits, and sets a session cookie `last_my_gtid` **only for the user who just submitted that bid** to give them Read-Your-Writes.
- Read path (`GET /auctions/{id}`, **12,000 viewer RPS**): Users *without* a brand-new `last_my_gtid` cookie are served through Cloudflare CDN (`Cache-Control: public, max-age=2`) backed by the 4 Async MySQL Read Replicas.

During the final 10 seconds of every major auction, 90% of bidders trying to bid `"displayed price + $10"` angrily receive `409 Conflict: Bid lower than current high bid`, and viewers see the final winning price jump upward 2 seconds *after* the countdown clock hits `00:00`! Explain why Read-Your-Writes failed here and how to redesign the read/fan-out path.

<details>
<summary>Check your reasoning</summary>

1. **Wrong Consistency Model for Shared Real-Time Contention**:
   - **Read-Your-Writes** only ensures *Alice* sees *Alice's own* last bid—it gives **zero freshness guarantee regarding Bob, Carol, and 500 other competing bidders**!
   - With `2,000 ms` public CDN caching + `350 ms` MySQL replica lag (**2.35 seconds total staleness**) at **80 bids/second**, up to $80 \times 2.35 = \mathbf{188\text{ newer bids}}$ have already committed on Primary MySQL while viewers stare at a 2.35-second-old price!
   - Every human bidding `$10` above that stale displayed price immediately fails Primary MySQL's linearizable `FOR UPDATE` check (`409 Conflict`), and when the clock hits `00:00`, the CDN continues serving a 2-second-stale penultimate bid before expiring and jumping to the true final winner!
2. **The Architectural Fix**:
   - Primary MySQL (`FOR UPDATE` or optimistic CAS) stays the **linearizable source of truth** for accepting bids, stamping each winning bid with a strictly monotonic `bid_seq` (`101, 102, 103...`).
   - Remove the 2-second CDN cache and lagging SQL replicas from active finale state! On every committed bid, publish `(auction_id, bid_seq, high_bid, bidder, ends_at)` synchronously to an authoritative **Redis key + WebSocket / Server-Sent Events pub/sub fan-out tier** (with client-side `if (incoming.bid_seq > local.bid_seq)` monotonic filtering). That serves all **12,000 viewer RPS** with **< 15 ms end-to-end freshness** and zero load on MySQL!

</details>
