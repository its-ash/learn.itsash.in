---
title: "Trading and market data"
description: "Separate high-rate quotes from durable order decisions."
section: "Design challenges"
tags: ["design challenges", "market feed", "sequence check", "order engine", "execution log"]
---

# Trading and market data

During an emergency central bank rate announcement, a trading venue sees top-of-book price quotes explode to **250,000 updates/second** across 2,000 instruments while tens of thousands of algorithmic and retail traders fire limit orders, market orders, and panicked cancellations simultaneously. Naive systems shove both live price ticks and customer order fills through the same HTTP/JSON microservices and relational database tables. Within seconds, slow mobile WebSocket readers back up TCP send buffers until market-data gateways OOM-crash, database row locks on popular symbols stall order matching for hundreds of milliseconds, and an unhandled stream sequence gap causes a risk engine to miscalculate a trader's net margin and liquidate a profitable account.

### Quotes Versus Execution Logs

A Principal Architect draws an unbreakable line between **ephemeral, coalescable market quotes** and **strictly sequenced, zero-loss order & execution logs**. Quotes describe the latest market snapshot—if a slow browser misses three intermediate bid/ask ticks within 20 milliseconds, overwriting stale ticks with the newest price is a feature, not a bug. Execution reports (`NEW`, `PARTIAL_FILL`, `FILLED`, `CANCELED`), by contrast, mutate real money and legal positions: every single transition must pass through a deterministic, single-writer sequenced log per instrument partition, halt immediately on a sequence gap, and coordinate pre-trade buying-power reservations before touching the matching book.

### Design Challenge Brief

Design a multi-asset trading and market-data platform supporting **2,000 active instruments**, **100,000–250,000 quote ticks/second**, **30,000 peak order/cancel commands/second**, and **80,000 concurrent trader sessions**:

- **Dual Traffic Semantics**: Top-of-book and L2 depth quotes can be coalesced for slow UI clients, whereas every accepted order, cancel request, and execution fill requires a deterministic sequence number and auditable durable log.
- **Cross-Instrument Buying Power**: A trader with `$10,000` free margin cannot simultaneously buy `$10,000` of `AAPL` on Partition 1 and `$10,000` of `NVDA` on Partition 4.
- **Gap Detection & Recovery**: Network packet drops or consumer restarts must never allow positions or order books to apply sequence `10,405` while missing `10,404`.
- **Dependency Removal Exercise**: Sketch both the order write path and market-data fan-out path, identify the authoritative owner of buying power vs order-book state, calculate bandwidth and memory requirements, and remove one downstream dependency (such as the historical ClickHouse/QuestDB candlestick writer or retail WebSocket quote tier) to prove matching continues safely and recovers cleanly.

### Quick Thought Experiment

Before looking at the architecture, ask yourself: **If a downstream portfolio service misses Execution Report `#841` on `BTC-USD`, may it use a newer market quote tick (`BTC-USD = $94,200`) to catch up and finalize the trader's account balance?**

<details>
<summary>Check your reasoning</summary>

Never! A market quote only describes the **current public bid/ask price of the market**—it tells you nothing about whether your specific trader's resting order `#841` just bought 2 BTC at `$94,150`, was canceled, or remained unfilled. Applying subsequent quotes or fills without recovering Execution Report `#841` corrupts the trader's cash balance and position quantity permanently. Execution history must always be replayed losslessly by sequence number before finalizing positions.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Separate replaceable quotes from durable execution reports.|Pause dependent processing when a sequence gap appears.|Process each instrument in order with coordinated reservations.|Persist every execution before updating downstream positions." actions="Check,Process,Append,Recover" fork="2" branch="Gap recovery" reason="Request missing reports" steps="Market feed/Sequence check/Order engine/Execution log"}
::

::scale-bars{title="Retail order rate limits per account class in Chapter 85" bars="Retail accounts,0.05,50 orders-s via token bucket|Liquidity providers,100,1500 orders-s via token bucket|Matching engine cores,100,exec_seq kept fully contiguous"}
::

### Reference Architecture Walkthrough

1. **Pre-Trade Risk & Buying-Power Reservation**: Inbound order commands hit a low-latency Order Gateway (FIX 4.4 / binary WebSocket) and route by `hash(account_id)` to a single-writer **Account Risk & Margin Shard**. Before an order ever reaches an instrument matching book, the account shard verifies available margin and atomically locks a worst-case reservation (`limit_price_ticks × qty_lots + max_taker_fee`) under the client-assigned `clOrdId`.
2. **Single-Writer Sequenced Matching Engine**: Once reserved, the command appends to a durable Raft/Aeron/Kafka command log partitioned by `instrument_id`. A pinned single-threaded matching loop per instrument shard processes commands in strict monotonic sequence order against an in-memory price-time priority (FIFO) limit order book—zero mutexes, zero database locks on the hot path—and emits contiguous `exec_seq = 1, 2, 3...` Execution Reports.
3. **Strict Sequence Verification & Gap Replay**: Downstream position keepers, clearing ledgers, and institutional L2 book builders track `expected_seq = last_seq + 1` per instrument shard. If `exec_seq = 842` arrives when `841` was expected, the consumer freezes mutations for that instrument immediately and pulls missing range `[841..841]` from the Execution Replay Store (or reloads a verified snapshot `S` + delta tail `> S`).
4. **Dependency Removal & Recovery (Removing ClickHouse Candle Store or Retail Quote Fan-Out)**:
   - **Failure Detection**: If the ClickHouse OHLCV candlestick cluster or a retail Quote Fan-Out node crashes, consumer offset lag (`kafka_consumer_group_lag`) and quote gateway heartbeat alarms fire within `2 seconds`.
   - **Blast Radius Control**: Because the Matching Engine writes exclusively to the replicated Execution/Market-Data log (`Aeron / Kafka`) without waiting on analytics or WebSocket clients, matching latency (`<2 ms`) and institutional FIX order fills experience **zero degradation**.
   - **Verified Recovery**: Reconnecting retail WebSockets pull the latest symbol snapshot (`last_applied_md_seq`) from an in-memory Snapshot Service and resume live coalesced ticks; ClickHouse replays raw trade prints from its last committed `(instrument_id, exec_seq)` offset using idempotent `ReplacingMergeTree` deduplication.

</details>

## Production Topology & Component Wiring

### 1. Order Ingress Gateways (FIX 4.4 Gateways & Envoy/WebSocket Edge)
- Institutional market makers connect via dedicated TCP **FIX 4.4 / Simple Binary Encoding (SBE)** sessions; retail mobile/web traders connect via TLS WebSockets on an isolated trading subdomain (`ws-trade.venue.com`).
- Gateways verify Ed25519/HMAC signatures, enforce per-account token-bucket rate limits (`50 orders/sec` retail, `1,500 orders/sec` registered liquidity providers), deduplicate `clOrdId` values inside a 24-hour ring index, and route commands to the trader's Account Risk Shard.

### 2. Account Risk & Buying-Power Reservation Shards
- **16 stateful shards** own disjoint ranges of `account_id`, keeping active cash, margin collateral, open order reservations, and net per-symbol positions in L3-cache-friendly memory structures backed by a synchronous replicated command journal (`Aeron Cluster` or `Kafka acks=all`).
- Rejecting an under-margined order happens in `<250 µs` in RAM without ever touching the busy `BTC-USD` or `NVDA` order book.

### 3. Matching Engine Partitions (32 Pinned Instrument Shards)
- The `2,000` instruments map across **32 single-threaded CPU-pinned matching cores** (`isolcpus`), isolating ultra-hot instruments (`BTC-USD`, `ETH-USD`, `SPY`, `NVDA`) onto dedicated 1-symbol shards while grouping long-tail instruments across shared shards.
- Each shard executes a deterministic single-threaded event loop (LMAX Disruptor / Aeron state machine):
  1. Reads next sequenced command (`NEW_ORDER`, `CANCEL`, `MODIFY`).
  2. Matches against pre-allocated off-heap flat/tree price levels and doubly linked FIFO order queues.
  3. Appends resulting **Execution Reports** (`exec_seq`) and **L2 Book Deltas** (`md_seq`) to the durable replicated log *before* releasing external acknowledgments.

### 4. Dual Downstream Distribution Planes
- **Authoritative Execution Plane (Zero-Loss)**: Streams `exec_seq` events back to Account Risk Shards (converting worst-case limit reservations into exact fill prices + releasing canceled margin), to PostgreSQL/CockroachDB Clearing & Settlement tables, and to immutable S3 Object Lock (WORM) regulatory audit buckets.
- **Market-Data Fan-Out Plane (Coalescable)**: Broadcasts raw L1/L2 deltas over internal multicast/NATS to **16 Edge WebSocket Market-Data Gateways** (`ws-quotes.venue.com`). Each gateway maintains a Last-Value Cache (LVC) per symbol and flushes dirty watchlists to retail sockets every `50 ms` (`20 Hz`) with a strict `64 KB` per-socket outbound buffer cap.

### Write Ownership Summary

| State Artifact | Single Authoritative Writer | Storage / Runtime | Loss & Ordering Policy |
| :--- | :--- | :--- | :--- |
| **Buying-Power Reservation** | Account Risk Shard (`hash(account_id)`) | Pinned RAM + Replicated Command WAL | Zero loss, serialized per trader |
| **Resting Limit Order Book** | Instrument Matching Shard (`instrument_id`) | Off-heap pre-allocated slab + 60s CoW snapshots | Zero loss, strict price-time FIFO |
| **Execution Log (`exec_seq`)** | Instrument Matching Shard | Aeron Raft Quorum / Kafka `acks=all` + S3 WORM | Zero loss, contiguous monotonic `1..N` |
| **Retail Quote Stream** | Edge Market-Data WS Gateway | In-memory Last-Value Ring (`50 ms` coalesced) | Latest-wins coalescing allowed under slow link |
| **1m / 1h Candlestick Bars** | Market Analytics Consumer | QuestDB / ClickHouse (`ReplacingMergeTree`) | Asynchronous replayable projection |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Command & Exec Sequencer** | Aeron Cluster (sub-ms bare metal) or Apache Kafka (sub-10ms cloud) | 3-node Raft quorum on local NVMe; or Kafka `acks = all`, `min.insync.replicas = 2`, `enable.idempotence = true`, `linger.ms = 0` | Unsequenced retries reorder `NEW` and `CANCEL` commands, violating fair price-time priority and exchange regulations. |
| **Matching Memory Layout** | Rust / C++ / Java Off-Heap Slab Pool | Pre-allocated `20M` resting order slots (`64 bytes` each), zero GC heap allocation on hot loop, 64-bit integer `price_ticks` & `lot_units` | Stop-the-world JVM GC pauses (`80–300 ms`) freeze matching mid-crash; IEEE-754 floats create unmatchable `$100.01000000002` ticks. |
| **Retail Quote Gateways** | Custom Rust/Go WS Fleet or Centrifugo | `5,000` conns/node, `max_outbound_bytes = 65536`, `50ms` (`20 Hz`) tick coalescing, `15s` app ping, separate socket from order entry | Unbounded per-client queues during volatility buffer `5+ MB` per stalled mobile user, OOM-killing the entire gateway fleet in `<5s`. |
| **Book Snapshot & Replay** | In-Memory Snapshot Service + Ring Log | Full L2 snapshot every `10,000` deltas stamped with `last_applied_md_seq`; `1,000,000` delta ring retained in RAM | Snapshots lacking exact `last_applied_md_seq` cause reconnecting book builders to double-apply or drop resting liquidity levels. |
| **OHLCV Time-Series DB** | QuestDB or ClickHouse | Partitioned by `(trading_day, instrument_bucket)`, async micro-batches (`200ms` or `10,000` prints), idempotent dedup key `(instrument_id, exec_seq)` | Synchronous single-row SQL inserts at `75,000 fills/sec` saturate disk IOPS and backpressure live execution pipelines. |

## Capacity & Sizing Math

Let us size every tier for **2,000 instruments**, **200,000 peak quote updates/s**, **30,000 peak order/cancel commands/s**, and **80,000 concurrent trader sessions**:

| Sizing Dimension | Formula & Multiplier Breakdown | Concrete Production Target |
| :--- | :--- | :--- |
| **In-Memory Limit Order Book** | `5M` active resting orders (`20M` pre-allocated cap) × `64 bytes/order` + hash lookup tables across 32 shards | **`320 MB` active / `3.2 GB` pre-allocated RAM total** |
| **Durable Execution Stream** | `30,000 peak cmds/s × 2.5 events/cmd` = `75,000 events/s` × `128B` SBE binary (`× 3` replication) | **`9.6 MB/s` primary (`28.8 MB/s` replicated WAL)** |
| **Daily Audit Storage (8h core)** | `30,000 avg events/s × 28,800s × 128B` (retained 30d NVMe + 7yr S3 Object Lock) | **`110.6 GB/day` raw binary (`~38 GB` Zstd compressed)** |
| **Raw Institutional Feed** | `2,000 instruments × 100 updates/s × 120B` = `24 MB/s` (`× 10` full firehose subscribers) | **`24 MB/s` ingress / `240 MB/s` (`1.92 Gbps`) to 10 desks** |
| **Uncoalesced Retail Disaster** | `80,000 users × 25 watched symbols × 100 ticks/s × 120B` (why naive push fails!) | **`24 GB/s` (`192 Gbps`) & `200M frames/s` (Unsustainable)** |
| **Coalesced Retail Fan-Out (`20 Hz`)** | `80,000 users × 25 symbols × 20 Hz × 50% active duty × ~48B` batch-compressed delta | **`~960 MB/s` (`7.7 Gbps`) across `16` Go/Rust WS nodes** |
| **Per-Gateway WS Node RAM** | `5,000 sockets/node × (28 KB TLS/conn + 64 KB max buffer)` + `150 MB` local L2 book mirror | **`~610 MB` active → `16 × 8 GB` (`c7g.2xlarge`) gateways** |

### Worked Sequence & Reservation State Walkthrough

Suppose Trader `acct_42` holds `1,000,000` USD cents (`$10,000.00`) in free cash and submits a limit buy for `100` shares of `NVDA` at `$95.00` (`9,500` integer cent-ticks) with `10 bps` (`$9.50` = `950` cents) worst-case taker fee under `clOrdId = "ord-2026-9001"`:

| Pipeline Step | Authoritative Owner | State Mutation | Sequenced Output |
| :--- | :--- | :--- | :--- |
| **1. Reserve Margin** | `AccountRiskShard[acct_42 % 16]` | `free_cash: 1,000,000 → 49,050` (`reserved = 950,950`) | `RiskApproved(clOrdId="ord-2026-9001")` |
| **2. Immediate Partial Match** | `MatchingShard[NVDA]` | Crosses resting `40 @ $94.50` ask (`price improvement!`), rests `60 @ $95.00` | `exec_seq=7710: PARTIAL_FILL(40 @ 9450)` |
| **3. Settle Fill & Surplus** | `AccountRiskShard[acct_42 % 16]` | Releases `40 × ($95.00 - $94.50) = +$20.00` improvement back to `free_cash`; adds `+40 NVDA` | `position[NVDA]=+40, reserved=570,570` |
| **4. Trader Cancels Remainder** | `MatchingShard[NVDA]` | Pulls remaining `60 @ $95.00` from price-level FIFO queue | `exec_seq=7718: CANCELED(leavesQty=0)` |
| **5. Release Remaining Hold** | `AccountRiskShard[acct_42 % 16]` | Releases full `570,570` unused reservation back to `free_cash` | `free_cash = 621,622` (`$6,216.22`) |

Notice why `exec_seq = 7710` and `7718` can **never** be skipped or replaced by public quote ticks: only those two sequenced execution records carry the exact fill price improvement (`$94.50` vs `$95.00`) and terminal cancellation proof required to unlock `acct_42`'s reserved `$5,705.70` buying power!

### End-to-End Order Placement Latency Budget (Cloud Colocated Tier)

- **Edge FIX / Binary WS Decode & Signature Verify**: `0.25 ms`
- **Account Risk Shard Margin Check & Reservation WAL**: `0.65 ms`
- **Instrument Sequencer Log Commit (`3-AZ` or local placement group Raft)**: `0.80 ms`
- **In-Memory Price-Time Matching Loop (`O(1)` best bid/ask match)**: `0.02 ms`
- **Execution Report Emit Back to Gateway**: `0.28 ms`
- **Total Internal Turnaround (`Wire-to-Wire`)**: **`~2.0 ms` p99** (compared to `45–250 ms` on row-locked SQL order books).

## Failure Modes: What Happens When You Skip This

### 1. Uncoordinated Cross-Symbol Margin Double-Spend
- **Trigger**: A trader with `$5,000` free cash fires two simultaneous `$5,000` market buy orders—one for `BTC-USD` (Instrument Shard 1) and one for `ETH-USD` (Instrument Shard 2)—from two parallel threads.
- **Exact Cascade**: If each Instrument Shard checks a read-only cash cache independently without serializing through an Account Risk Shard first, both read `$5,000 >= $5,000`, both execute immediately against resting asks, and the trader holds `$10,000` of filled assets with `-$5,000` cash—sticking the exchange with uncollateralized market loss.
- **Architectural Fix**: Force every order creation and order increase through the single-writer **Account Risk Shard** (`hash(account_id)`) *before* routing to the Instrument Matching Shard so buying-power reservation is strictly atomic per account.

### 2. Ambiguous Cancel Timeout (`SENT_UNCERTAIN` Double Exposure)
- **Trigger**: A market maker sends `CANCEL order_991`, hits a `40 ms` network timeout on a congested link, assumes the cancel succeeded, and immediately places a fresh replacement order `order_992`.
- **Exact Cascade**: `order_991` actually matched and filled 1 millisecond *before* the cancel arrived (`CancelReject: TOO_LATE_TO_CANCEL`), or the cancel packet dropped in transit and `order_991` fills 2 seconds later alongside `order_992`—doubling the market maker's inventory risk!
- **Architectural Fix**: Never release reserved margin or treat an order as dead on client timeout. Hold orders in explicit `PENDING_CANCEL` state until the Matching Engine emits an authoritative sequenced `CANCELED` or `FILLED` report, and enforce **Cancel-On-Disconnect (COD)** session heartbeats (`3s` timeout) for liquidity providers.

### 3. Silent Market-Data Gap Producing a Crossed Local Order Book
- **Trigger**: An algorithmic subscriber drops one UDP/stream packet carrying `md_seq = 50,112` (which deleted a resting ask at `$100.00`) and immediately applies `md_seq = 50,113` (which adds a bid at `$100.05`).
- **Exact Cascade**: The subscriber's local L2 book displays an impossible **crossed book** (`Best Bid $100.05 > Best Ask $100.00`), causing automated trading strategies to fire thousands of toxic orders at a phantom `$100.00` price level.
- **Architectural Fix**: Include `(prev_seq, curr_seq)` on every book delta. Whenever `prev_seq != local_seq`, immediately transition the symbol state to `STALE_HALTED`, buffer incoming live deltas, fetch a fresh L2 snapshot (`snapshot_seq = S`), discard buffered deltas `<= S`, and resume strictly from `S + 1`.

### 4. Stalled Subway Mobile Sockets OOM-Crashing the Feed Tier
- **Trigger**: During a volatile market open, 1,000 mobile users per WebSocket pod ride into cellular dead zones (`TCP ZeroWindow` / unacknowledged packets) while subscribed to 25 fast-ticking symbols.
- **Exact Cascade**: Naive WebSocket servers append every raw JSON tick into per-connection user-space heap queues waiting for TCP ACKs; within 3–4 seconds, heap usage spikes past container `memory.max`, triggering the Linux OOM-killer and disconnecting 4,000 healthy traders sharing that pod!
- **Architectural Fix**: Use a fixed-size per-connection dirty-symbol map (**Last-Value Coalescing**) that overwrites unsent quote ticks in `O(1)` constant memory whenever `socket.bufferedAmount > 64 KB`, while isolating private Execution Reports on a sequenced stream that closes stalled sockets with `4008 Slow Consumer` for clean offset replay.

## 💡 Tips & Tricks

- **Integer Tick Arithmetic**: Store every price as `int64 price_ticks` (`$184.25` at `$0.01` tick size = `18425`) and every size as `int64 lot_units` (`0.001 BTC` = `100,000 satoshis`). Integer tick arrays eliminate floating-point drift and enable `O(1)` direct array indexing across active price levels near top-of-book.
- **Deterministic Replay**: Ban `System.currentTimeMillis()`, random UUID generation, and network calls inside the matching loop. Stamp ingress timestamps and IDs onto the sequenced input command *before* replication so any hot-standby matching replica produces the **exact byte-identical** execution stream.
- **Plane Separation**: Always host **Order Entry / Private Fills** (`ws-trade`) and **Public Market Quotes** (`ws-quotes`) on physically separate gateway deployments and load balancers so a viral news-chart traffic spike can never delay a trader's risk-reducing `CANCEL`.
- **Fast Cold Recovery**: Take periodic 60-second asynchronous memory snapshots of each matching shard stamped with exact input command offset `K`. Recovering a dead host loads `320 MB` from NVMe/peer RAM in `<150 ms` and replays only `60 seconds` of commands instead of 6 hours of morning order flow.
- **Kill Switch**: Expose a single-RPC **Mass Cancel (`CancelAll`)** command per `(account_id, optional_instrument_id)` that sweeps all 32 matching shards in `<3 ms` when a trader's risk threshold breaches.

## ⚠️ Edge Cases & Gotchas

- **Cancel/Replace Queue Priority Rules**: Modifying an existing limit order downward in quantity (`100 → 40` shares at `$50.00`) must **preserve** its original FIFO timestamp queue position, whereas **increasing quantity (`100 → 150`) or changing price** must lose priority and move to the tail of the price level—violating this breaks regulated exchange fairness audits.
- **Self-Trade Prevention (STP)**: Two sub-strategies belonging to the same firm can cross their own resting bid and ask, creating illegal wash trades. Check `maker.stp_entity_id == taker.stp_entity_id` inside the matching loop (`CANCEL_OLDEST`, `CANCEL_NEWEST`, or `DECREMENT_AND_CANCEL`) before emitting a public trade print.
- **Price-Improvement Margin Surplus**: If a buyer reserves `$1,000` for a `10 @ $100.00` limit buy and immediately crosses a resting ask at `$98.00`, the Account Risk Shard must compute margin release against the **original reserved `$100.00` limit price** while debiting actual cash at `$98.00`—otherwise `$20` stays permanently locked as ghost reserved margin!
- **Snapshot + Delta Bootstrap Race**: Fetching a REST L2 snapshot *before* opening the WebSocket delta stream leaves a 30 ms blind gap where missed deltas corrupt the book forever. Always **subscribe and buffer the WebSocket delta stream first**, fetch the REST snapshot (`snapshot_seq = S`), discard buffered messages with `curr_seq <= S`, and verify the first applied message has `prev_seq == S`.
- **Post-Halt Auction Uncrossing Spike**: Reopening an instrument after a 5-minute volatility circuit-breaker halt requires a **Call Auction uncrossing algorithm** (computing the single equilibrium clearing price that maximizes matched volume across crossed resting orders) rather than naive continuous FIFO matching, which would execute wildly mispriced market orders against stale book edges.

## 🧠 Spot the Architecture Flaw

An engineering team builds a crypto trading gateway serving **50,000 concurrent mobile traders** across **10 Node.js WebSocket pods** (`5,000` connections/pod, `4 GB` RAM container limit per pod). To guarantee "real-time accuracy," every pod subscribes to the raw Redis Pub/Sub market feed (`40,000 messages/second` across 200 pairs, `250 bytes` JSON each) and pushes every tick directly into `ws.send(json)` for each subscribed user (average **15 pairs watched per user** = `3,000 msgs/sec` per socket). During a flash crash, 20% of mobile users (`1,000 users/pod`) experience cellular packet loss that stalls their TCP receive windows for **4 seconds**.

Calculate what happens to each pod's memory during those 4 seconds, and state the exact architectural fix.

<details>
<summary>Check your reasoning</summary>

- **The Math**: Each stalled mobile socket accumulates `3,000 msgs/sec × 250 bytes = 750 KB/sec` of unacknowledged payload (easily `~1.5 MB/sec` including V8 string/object wrapper and `ws` frame buffer overhead). Over just **4 seconds**, `1,000` stalled users on a single pod buffer `1,000 × 1.5 MB/sec × 4 sec = 6.0 GB` of heap memory—smashing straight through the pod's `4 GB` container limit in under 3 seconds! As pods OOM-crash one by one, Kubernetes shifts the 50,000 reconnecting users onto the remaining pods, triggering a total cascading fleet blackout.
- **The Fix**: Replace raw per-tick `ws.send()` and lossy Redis Pub/Sub fan-out with **per-symbol Last-Value Coalescing (`50–100 ms` flush tick)** plus a strict **per-socket `bufferedAmount` cap (`64 KB`)**. For replaceable quote data, overwrite the latest dirty price in a fixed 15-entry map per client instead of queueing historical ticks when `bufferedAmount > 64 KB`; for durable private execution fills, isolate them on a separate sequenced channel backed by Kafka/Aeron offsets so slow sockets can be disconnected cleanly (`4008`) and resume from `last_exec_seq`.

</details>

**Related lesson** · [Google Spanner and global writes](/architecture/72-google-spanner-and-global-writes)
