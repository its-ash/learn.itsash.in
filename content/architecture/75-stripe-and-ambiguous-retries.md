---
title: "Stripe and ambiguous retries"
description: "Keep one business intent across network failures."
section: "Case studies"
tags: ["case studies", "client operation", "key registry", "payment attempt", "recorded result"]
---

# Stripe and ambiguous retries

A customer clicks **"Pay $1,450.00"** to book a non-refundable international flight. Your checkout microservice opens a TLS socket to the payment gateway, transmits the charge payload, and awaits the HTTP response. At millisecond `840`, an intermediate cellular carrier NAT table resets — or your Envoy ingress proxy hits `timeout = 2.0s` and drops the connection with `504 Gateway Timeout`.

Now confront the fundamental impossibility of asynchronous networks (the Two Generals' Problem in production): **Did the customer's credit card get charged $1,450.00 or not?**

From a network timeout alone, **it is physically impossible to tell**:
- **Scenario A**: A router dropped the TCP packet *before* it reached the payment processor. `$0.00` was charged. If you refuse to retry, you abandon a `$1,450` sale and leave the customer stranded without a ticket.
- **Scenario B**: The payment processor received the request, captured `$1,450.00` over the Visa network, committed the ledger entry, and a switch dropped the `200 OK` packet *on the way back*. If you retry naively without an operation identity, you charge the customer's card **$2,900.00** — triggering chargeback penalties, support escalations, and regulatory scrutiny!

[Stripe's foundational engineering architecture on idempotency](https://stripe.com/blog/idempotency) establishes the gold-standard pattern for taming network ambiguity across financial APIs, order pipelines, and distributed sagas: **mint and durably persist a client-side `Idempotency-Key` per business intent *before* sending byte 1 over the wire**, enforce **atomic key claiming, parameter fingerprinting, and short-lived database phases ("atomic recovery points")** inside an ACID transactional registry, and guarantee that arbitrary retries execute **at-most-once financial side effects** while replaying **deterministic responses**.

> **Quick Thought Experiment**: Suppose Attempt #1 (`Idempotency-Key: order_99_v1`, `amount: $50.00`) times out on the client's Wi-Fi. Before retrying, the user adds express shipping in another tab, changing the cart total to `$65.00`. Should the checkout service reuse `Idempotency-Key: order_99_v1` with `amount: $65.00`?
>
> <details>
> <summary>Check your reasoning</summary>
>
> **Never!** Changing `$50.00` to `$65.00` represents a **different business mutation**. If Attempt #1 actually succeeded on the server for `$50.00` and the server didn't fingerprint request parameters, silently replaying the `$50.00` `200 OK` for a `$65.00` request under-collects `$15.00` without warning! Conversely, executing `$65.00` on top of an ambiguous `$50.00` double-charges `$115.00`. A compliant idempotency server stores a **SHA-256 fingerprint of canonicalized request parameters** on first claim and immediately rejects mismatched parameter reuse with **`422 Unprocessable Entity / Parameter Mismatch`**, forcing the caller to first reconcile the `$50.00` outcome before issuing a `$15.00` incremental capture or new intent!
>
> </details>

::request-flow{notes="Save an operation ID before sending the request.|Compare a repeated request with the original parameters.|Retain a reference for reconciliation after a lost response.|Return a known result or explicitly indicate uncertainty." actions="Claim,Submit,Store,Reuse" fork="2" branch="Stored result" reason="Prevent a duplicate attempt" steps="Client operation/Key registry/Payment attempt/Recorded result"}
::

::scale-bars{title="DB hold during a 1500-ms bank call" bars="Lock held across the bank RPC,100,66 RPS pool cap,1500 ms held open|Phase 1 key claim,0.1,2 ms,of the 1500-ms call|Phase 2 ledger seal,0.2,3 ms,of the 1500-ms call|Lease TTL beyond socket,50,15s of 30s,crash-recovery fence"}
::

## Production Topology & Component Wiring

An industrial-grade idempotent payment engine coordinates **four crisp transactional boundaries** — explicitly engineered so slow external banking rails (`800 ms – 3,000 ms`) *never* hold database locks or exhaust connection pools:

### 1. Caller-Side Intent Persistence (Before the First Network Packet!)
**Checkout Client / Merchant Backend → Caller's Own PostgreSQL `payment_intents` Row**
- Idempotency fails completely if the caller keeps `idempotency_key` only in volatile process RAM!
- Before opening a TCP connection to Stripe or an internal payment service, the merchant backend writes a durable row (`intent_id`, `order_id`, `amount_cents = 145000`, `idempotency_key = UUIDv4`, `status = 'SUBMITTING'`) to its own database and commits.
- Even if the merchant pod gets OOM-killed 200 milliseconds into the payment call, a background outbox/reconciliation worker boots up, reads that exact persisted `idempotency_key`, and safely retries until a terminal outcome is confirmed.

### 2. Edge Gateway & Atomic Phase 1 (Key Claim + Parameter Hash)
**Envoy Edge Proxy → Stateless Payment API → PgBouncer (`transaction` mode) → Sharded Primary PostgreSQL**
- Envoy terminates TLS, validates API credentials, **forbids proxy-level `POST` retries unless `Idempotency-Key` header is present**, and forwards `POST /v1/charges` to a stateless Payment Worker.
- **Atomic Phase 1 (`~2 ms` total DB transaction time!)**: The worker canonicalizes the JSON payload (RFC 8785 sorted keys), computes `params_sha256`, mints a deterministic downstream **`processor_ref_id`** (for acquiring-bank reconciliation), and runs one atomic SQL upsert against `idempotency_keys` (`UNIQUE (merchant_id, endpoint, idempotency_key)`):
  1. **Brand-New Key**: Inserts `state = 'IN_PROGRESS'`, `params_sha256`, `processor_ref_id`, `lease_expires_at = now() + 30s`, and **immediately `COMMIT`s Phase 1** — returning the database connection straight back to PgBouncer!
  2. **Key Exists + `params_sha256` Mismatch**: Immediately returns **`422 Idempotency Key Parameter Mismatch`**.
  3. **Key Exists + `state = 'COMPLETED'`**: Immediately replays the stored `http_status` (`e.g., 200 Approved` or `402 Card Declined`) and serialized `response_body` with header **`Idempotent-Replayed: true`** — zero downstream bank traffic!
  4. **Key Exists + `state = 'IN_PROGRESS'` (`lease_expires_at > now()`)**: Attempt #1 is *currently* waiting on Visa right now! Rather than launching a racing second Visa call, immediately return **`409 Conflict` (`Retry-After: 1` with jitter)** (or subscribe briefly to a Redis PubSub completion signal for `500 ms`).

### 3. Lock-Free External Side-Effect Execution
**Stateless Payment Worker (Zero DB Connections Held!) → Card Network / Acquiring Bank**
- Holding **zero PostgreSQL locks and zero PgBouncer connections**, the worker calls the external acquiring bank over mTLS (`timeout = 15s`), passing **`processor_ref_id`** as the bank-level correlation reference.
- Why is `lease_expires_at` set to `30 seconds` when the HTTP socket timeout is `15 seconds`? Because a **`15-second` safety buffer** guarantees that Worker #1's bank socket is 100% closed and dead *before* any crash-recovery worker is ever allowed to take over an expired lease!

### 4. Atomic Phase 2 (Seal Ledger & Cached Response) + Ambiguous Crash Reconciliation
**Stateless Payment Worker / Sweeper → PgBouncer → Primary PostgreSQL (`~3 ms` commit)**
- **Normal Completion**: When the bank replies with a **definitive business result** (`200 Approved` OR `402 Insufficient Funds / Expired Card`), the worker opens a second `3 ms` ACID transaction on the merchant's database shard: inserting immutable double-entry ledger postings and updating `idempotency_keys` to `state = 'COMPLETED'` with the exact serialized JSON response.
- **Ambiguous Crash / Bank Timeout Recovery**: What if Worker #1 crashed with `SIGKILL` at `t = 4s` while waiting on Visa, leaving the row stuck in `IN_PROGRESS` past `lease_expires_at` (`t > 30s`)? When Retry #2 (or the background **Zombie Lease Sweeper**) claims the expired lease, it sees `processor_ref_id` already exists! Instead of blindly charging Visa again, it **first queries `GET /acquirer/transactions/{processor_ref_id}`**:
  - If Visa captured the funds $\rightarrow$ seals Phase 2 ledger + `COMPLETED` and returns `200 OK`!
  - If Visa confirms `NOT_FOUND` $\rightarrow$ safely issues a fresh bank attempt under a new rotated `processor_ref_id` (persisted first via CAS) or marks terminal retryable failure!

## Technology Choices & Critical Parameters

| Component / Layer | Production Stack Choice | Critical Operational Parameters | Failure / Misconfiguration Behavior |
| :--- | :--- | :--- | :--- |
| **Authoritative Key Registry** | **Sharded Primary PostgreSQL** (`synchronous_commit = on` to quorum standby) or **CockroachDB / Spanner** — *NEVER* standalone async Redis! | `UNIQUE (tenant_id, route, idempotency_key)`; **Hourly Range Partitioning**; retention **`72 hours`** (`DROP TABLE` pruning); `statement_timeout = 2s` | Using async-replicated **Redis Master-Replica** loses recently claimed keys during a primary crash (`5–50 ms` replication window): the promoted replica accepts `SET NX` again and **double-charges the customer**! Running `DELETE` instead of `DROP PARTITION` bloats Postgres MVCC WAL and stalls writes. |
| **Connection Multiplexer** | **PgBouncer** (`pool_mode = transaction`) | Postgres `max_connections = 300`; PgBouncer `default_pool_size = 100` per shard; **strictly 0 external RPCs inside `BEGIN...COMMIT`!** | Holding an open SQL transaction across a `1,500 ms` acquiring-bank HTTP call caps a 100-connection DB pool to **`66 RPS` max**, crashing the entire database whenever one bank network slows down! |
| **Lease vs Socket Timeout Guard** | **Monotonic Lease Fence (`lease_expires_at`)** | External bank HTTP timeout **`15s`**; DB lease TTL **`30s`** (`lease >= socket_timeout + 15s`); atomic fencing counter `attempt_epoch` | Setting `lease_ttl (10s) < bank_http_timeout (20s)` lets Worker #2 steal the lease at `t = 11s` and start a second charge while Worker #1's first charge is still executing at the bank! |
| **Outcome Classification Policy** | **Domain Result vs Transport Fault Classifier** | Seal & replay: `2xx`, `400`, `402 Card Declined`, `422`; Do **NOT** seal permanently: upstream bank `502 / 503 / 504` or local DB/DNS transient faults | Caching an internal `500 / 503` outage response as `COMPLETED` permanently poisons that `Idempotency-Key` for 72 hours — every merchant retry gets replayed `503` even after the outage is fixed! |
| **Client Retry Backoff** | **Exponential Backoff + Full Jitter** | `delay = random(0, min(8s, 250ms * 2^attempt))`; client timeout `>= 20s` (strictly `> server bank timeout 15s`) | Client timeout (`2s`) shorter than normal p99 bank latency (`3s`) causes false timeouts and `409 Conflict` storms on thousands of healthy slow bank authorizations. |

## Capacity & Sizing Math

Let us size the database shards, **PgBouncer connection pools (proving why split-phase commits are mandatory!)**, reconciliation worker fleet, and 72-hour partitioned storage for a payment gateway handling **8,000 unique payment intents/sec** at peak (`350,000,000 transactions/day`).

### Step-by-Step Connection Pool & Partition Pruning Math

1. **Applying Little's Law ($L = \lambda \times W$) Across Slow External Rails**:
   - In any synchronous RPC pipeline, average concurrency $L$ equals arrival rate $\lambda$ multiplied by holding duration $W$.
   - Acquiring banks and card networks routinely average `1,200 ms` (`W = 1.2 s`) and spike to `3,000 ms` (`W = 3.0 s`) during holiday peaks.
   - At $\lambda = 8,000\text{ RPS}$, **$9,600$ to $24,000$ payment attempts are simultaneously in flight**!
   - Holding 24,000 lightweight user-space goroutines/async tasks in 60 stateless Go/Rust API pods consumes barely **`~96 MB` of total cluster RAM (`4 KB/goroutine`)** — effortless!
   - Holding **24,000 open PostgreSQL backend processes** (`~10 MB` RSS + snapshot lock table iteration per connection!) **destroys PostgreSQL completely**. That is why splitting DB access into **Phase 1 (`2 ms`)** and **Phase 2 (`3 ms`)** with **zero DB connection held during the `1,200 ms` bank call** is the single most important operational rule in payment engineering:

| Metric / Subsystem | Worked Math & Little's Law ($L = \lambda \times W$) | Production Provisioned Target |
| :--- | :--- | :--- |
| **Peak Registry Ingress (With Retries)** | `8,000` unique intents/sec + `2.5%` normal mobile retries (`200/s`) + `15% × 2` bank-brownout retry surge (`2,400/s`) | **`10,600 Phase-1 claims/replays per sec`** (downstream bank calls stay capped at `<= 8,000/s`!) |
| **Naive Single-Transaction DB Connections (BROKEN)** | Holding DB transaction open across `1.2 s` avg (`3.0 s` brownout) bank call: $8,000\text{ RPS} \times 1.2\text{ s}$ ($24,000$ during brownout!) | **`9,600 to 24,000 concurrent Postgres connections` $\rightarrow$ Total PostgreSQL meltdown!** |
| **Split-Phase DB Connections (PRINCIPAL DESIGN)** | Phase 1 (`2 ms` SQL): $10,600 \times 0.002\text{ s} = 21.2$ active conns. Phase 2 (`3 ms` SQL): $8,000 \times 0.003\text{ s} = 24.0$ active conns. External `1.2 s` wait uses **0 DB conns** (`9,600` idle Go goroutines = `~40 MB` RAM total!) | **`45.2` active DB connections globally!** Across **8 Postgres shards** = **`< 6 active connections/shard`** (`pool_size = 50` gives `8×` headroom!) |
| **Ambiguous Crash Reconciliation Load** | `0.2%` pod/network mid-flight drop rate at `8,000 RPS` = **`16 ambiguous rows/sec`** expiring past `30s` lease | **4 lightweight sweeper workers** polling `16 GET /acquirer/status` reconciliations/sec (`< 500` queued rows even during rolling deploy!) |
| **Per-Key Storage Row Size** | `tenant_id` (`16 B`) + `key` (`64 B`) + `params_sha256` (`32 B`) + `state/lease/processor_ref` (`72 B`) + Zstd-compressed JSON response (`~900 B`) + Postgres tuple & unique B-tree index overhead (`~240 B`) | **`~1.32 KB / idempotency record`** |
| **72-Hour Registry Disk Footprint** | $350,000,000\text{ tx/day} \times 3\text{ days} = 1.05 \times 10^9\text{ keys} \times 1.32\text{ KB}$ | **`1.39 TB` total** $\rightarrow$ **`~174 GB` per Postgres shard** (`72` hourly child tables × `~2.4 GB` each; `DROP TABLE` hourly costs **`0` vacuum IOPS**!) |

Look closely at the Little's Law comparison in rows 2 and 3: decoupling external network wait time from SQL transaction duration drops active PostgreSQL connections at `8,000 RPS` from **`9,600` down to `45`** — a **`212×` scalability unlock** without sacrificing a single bit of ACID safety!

## Failure Modes: What Happens When You Skip This

### 1. Minting a Fresh UUID *Inside* the Retry Function
- **Trigger**: A backend developer wraps `paymentClient.charge()` inside a `retry(3)` helper where `headers['Idempotency-Key'] = crypto.randomUUID()` executes **inside the retry callback** (or a React frontend generates a new UUID inside the `"Pay Now"` button's `onClick` listener without disabling/binding the key to the cart checkout session).
- **Exact Cascade**: Attempt #1 sends `Key-111`, captures `$1,450.00` at the bank, and drops on cellular packet loss. Three hundred milliseconds later, `retry()` invokes the callback a second time, mints brand-new `Key-222`, sails straight past the server's idempotency table as a "new intent," and **charges the customer's credit card `$2,900.00`**!
- **Architectural Fix**: Tie the idempotency key deterministically to the **business entity and attempt state machine** (`checkout_{order_id}_seq_{declined_count}`, incrementing `seq` *only* when a previous attempt returned a confirmed terminal `402 Card Declined` and the user entered a new card!) and persist that key before transmitting Attempt #1.

### 2. Async-Replicated Redis Primary Crash Split-Brain
- **Trigger**: Wanting sub-millisecond latency without hitting PostgreSQL, a team implements idempotency purely in Redis Cluster (`SET idem:{key} IN_PROGRESS NX EX 86400`). Worker A claims `idem:tx_882` on Redis Primary 2, transmits a `$12,000` supplier payout to JPMorgan, and `6 milliseconds` later Redis Primary 2's host suffers an abrupt NVMe/kernel hang *before* the asynchronous replication stream reaches Replica 2B.
- **Exact Cascade**: Redis Cluster promotes Replica 2B to Primary. Replica 2B **does not have `idem:tx_882`**! When the upstream API gateway retries the interrupted HTTP call 1 second later, promoted Primary 2B replies `OK` to `SET NX`, and Worker B executes a **second `$12,000` wire payout**!
- **Architectural Fix**: Never store authoritative financial idempotency locks in an asynchronously replicated volatile store. Commit Phase 1 and Phase 2 inside the **same durable, synchronously replicated ACID database (`synchronous_commit = on`)** that holds your financial ledger. (Redis may only be used as an *optional read-only cache* in front of `COMPLETED` immutable DB rows!)

### 3. The GC-Pause Lease Theft Race (Missing Fencing Tokens on Phase 2)
- **Trigger**: Worker #1 claims key `K` (`attempt_epoch = 1`, `lease_expires_at = 12:00:30`) and prepares to call an internal downstream ledger/bank service, but suffers a `32-second` container CPU throttle / JVM pause (or frozen network socket) right before sending packets. At `12:00:31`, Worker #2 steals the expired lease (`attempt_epoch = 2`), checks the bank (`NOT_FOUND`), executes the charge under `processor_ref_v2`, and seals Phase 2! At `12:00:33`, Worker #1 unfreezes and transmits its delayed packet!
- **Exact Cascade**: Without **fencing token validation** and pre-reconciliation guards, zombie Worker #1 executes a duplicate side effect or overwrites Worker #2's `COMPLETED` row in Phase 2!
- **Architectural Fix**: Increment an integer **`attempt_epoch`** on every lease takeover; require Phase 2 updates to check **`WHERE idempotency_key = $1 AND attempt_epoch = $2`**; check `clock_monotonic() < local_lease_deadline - 3s` immediately before writing to any external socket; and only allow lease takeover *after* querying external status on `processor_ref_v1` (or passing the **exact same immutable `processor_ref`** if the external bank itself deduplicates on `processor_ref`!).

### 4. Global Unscoped Key Table Leaking Competitor Receipts
- **Trigger**: A multi-tenant SaaS payment platform defines `PRIMARY KEY (idempotency_key)` without scoping to `merchant_account_id`. Merchant A (a coffee shop using sequential integers `Idempotency-Key: 10042`) charges `$6.50` for Alice (`card_last4: 4242, email: alice@gmail.com`). Two hours later, Merchant B (or a malicious tenant enumerating `"10001".."99999"`) sends a request with `Idempotency-Key: 10042`.
- **Exact Cascade**: If parameter fingerprinting wasn't run before returning `COMPLETED` (or if an attacker crafts matching dummy amount `$6.50`), the registry replays Merchant A's stored `200 OK` JSON response — **exfiltrating Alice's PII, receipt URL, and card metadata across tenant boundaries**!
- **Architectural Fix**: Composite primary key **`(authenticated_tenant_id, http_method, canonical_route, idempotency_key)`** is mandatory — `Idempotency-Key` namespaces are strictly private per authenticated tenant and endpoint.

## 💡 Tips & Tricks

- **Database Operations**: Use **PostgreSQL Declarative Hourly Range Partitioning** (`PARTITION BY RANGE (created_at)`) on `idempotency_keys` (keeping `(tenant_id, idempotency_key, created_at)` or checking the active 72-hour partition window / global hash-sharded 24h rotating ring tables). Dropping a 73-hour-old partition (`DROP TABLE idem_p20261224_00`) reclaims gigabytes of SSD instantly in `5 ms` with **zero `AUTOVACUUM` CPU or WAL amplification**!
- **External Correlation**: Always generate and commit the external **`processor_ref_id`** in **Phase 1 (before the external HTTP call)** — never in memory right before calling the bank! If the pod vanishes mid-flight, Phase 1's committed `processor_ref_id` is your sole lifeline to ask Visa/ACH *"Did you receive `processor_ref_id`?"* during crash recovery.
- **Multi-Step Atomic Phases**: When an endpoint performs 3 sequential external actions (`1. Reserve Inventory` $\rightarrow$ `2. Charge Card` $\rightarrow$ `3. Issue Airline PNR`), record each step's completion checkpoint (`recovery_point = 'INVENTORY_RESERVED'`, `'CARD_CHARGED'`, `'COMPLETED'`) to the database row immediately after it succeeds. A retry after a Step-3 airline timeout resumes *directly at Step 3* without re-reserving inventory or re-charging the card!
- **Observability**: Separate **`attempts_total`**, **`unique_intents_total`**, **`idempotent_replays_total`**, and **`in_flight_409_conflicts_total`** in Prometheus/Datadog. If `in_flight_409_conflicts` suddenly spikes `20×`, an upstream mobile SDK or NGINX proxy was misconfigured with an impatient timeout shorter than your p99 bank latency!
- **API Ergonomics**: Stamp replayed responses with **`Idempotent-Replayed: true`** (and original `Date` / `X-Original-Request-Id` headers) so merchant webhook/analytics wrappers know immediately that this HTTP `200` is a replay of an earlier charge rather than a brand-new conversion.

## ⚠️ Edge Cases & Gotchas

- **Canonical JSON Hash Instability (`422` False Positives)**: In Python, Go, Ruby, or JavaScript proxies, re-serializing `{ "amount": 1000, "currency": "usd" }` on a retry may reorder keys to `{ "currency": "usd", "amount": 1000 }` or format `1000` vs `1000.0` or add whitespace. Hashing raw HTTP body bytes causes legitimate retries to fail with `422 Parameter Mismatch`! Always parse and hash **RFC 8785 Canonical JSON** (excluding volatile tracing headers like `X-Request-Id` or `User-Agent`).
- **402 Card Declined MUST Be Cached, 503 Bank Down MUST NOT**: Beginners either cache *nothing* on non-200 status codes or cache *everything*. If a card is declined (`402 insufficient_funds`), re-hitting the Visa network 10 times on retry racks up card-network retry penalty fees (`$0.10–$0.25` per excessive retry!) and triggers issuer fraud blocks — **`402` is a final business outcome and MUST be cached and replayed**! Conversely, an upstream `503` or local DB deadlock is an infrastructure fault — **never seal `5xx` as permanent `COMPLETED`**.
- **Late Dead-Letter Queue Replay Past the 72-Hour TTL Window**: Suppose your idempotency table prunes keys after `72 hours`. On Friday evening, a Kafka/SQS consumer bugs out and parks 20,000 payment messages in a Dead-Letter Queue (DLQ). On Tuesday morning (`88 hours later`!), an engineer fixes the bug and replays the DLQ. Because all 20,000 idempotency keys were dropped at hour 72, any message that had already charged on Friday gets **double-charged on Tuesday**! **Defense**: Always pair short-TTL (`72h`) HTTP idempotency registries with a permanent **domain-level uniqueness constraint** (`UNIQUE (order_id)` where `status = 'PAID'` on the permanent `orders` / `ledger` table) AND reject commands carrying `created_at` older than the registry's `72h` retention horizon!
- **Reverse Proxy Silent `POST` Retries**: NGINX (`proxy_next_upstream error timeout http_502`) and Envoy can retry failed upstream connections automatically. If a client calls a legacy non-idempotent `POST /transfer` *without* an `Idempotency-Key` and Worker Pod 1 crashes right after submitting the bank wire, NGINX silently replays the `POST` to Worker Pod 2 and executes a duplicate wire! Configure L7 proxies to **never auto-retry `POST/PATCH` unless `Idempotency-Key` is verified present**.

## 🧠 Spot the Architecture Flaw

A ticket marketplace processes **4,000 ticket purchases/sec** during stadium on-sales across **60 Java Spring Boot pods** connected directly to a single **Primary PostgreSQL server (`max_connections = 300`, no PgBouncer)**. External credit-card processor latency averages **`800 ms`** under normal load and degrades to **`2,500 ms`** during stadium drops.

To implement idempotency, each Spring Boot `@Transactional` controller method:
1. Opens a PostgreSQL transaction (`BEGIN`), executes `INSERT INTO idempotency_keys ...` (or `SELECT ... FOR UPDATE`), and holds the transaction open.
2. Calls `cardProcessor.charge()` synchronously over HTTPS (`800 ms – 2,500 ms`).
3. If `cardProcessor.charge()` throws `HttpServerErrorException (503 Service Unavailable)`, catches the exception, writes `status = 'COMPLETED', http_code = 503` into `idempotency_keys`, and commits (`COMMIT`)!
4. Every night at `02:00 UTC`, a cron job runs `DELETE FROM idempotency_keys WHERE created_at < now() - interval '3 days'` (deleting `~90,000,000` rows in one SQL statement).

**Use Little's Law to prove the exact RPS at which this system hits total connection collapse, and explain the two severe production outages hidden in Steps 3 and 4.**

<details>
<summary>Check your reasoning</summary>

1. **Database Connection Starvation at `375 RPS` Normal / `120 RPS` Peak (`33×` Below `4,000 RPS` Target!)**:
   - Holding an `@Transactional` SQL connection open across an `800 ms` (`0.8 s`) external HTTPS call requires $4,000\text{ RPS} \times 0.8\text{ s} = \mathbf{3,200\text{ concurrent PostgreSQL connections}}$ (`10,000` connections when the processor slows to `2.5 s`!).
   - With `max_connections = 300`, PostgreSQL exhausts 100% of its connection slots at just **$300 \div 0.8\text{ s} = 375\text{ RPS}$** (and drops to **$300 \div 2.5\text{ s} = 120\text{ RPS}$** during the stadium drop!), throwing connection-pool timeout exceptions across the entire site! (Even adding PgBouncer wouldn't help until `@Transactional` is split into two fast `2 ms` phases outside the HTTPS call!)
2. **Step 3 Outage — Permanently Sealing Transient `503` Errors Poisoned Customer Keys**:
   - Writing `status = 'COMPLETED', http_code = 503` when the external card processor has a 5-second `503` hiccup caches that `503` failure permanently! Every valid retry from the user's app with the same `Idempotency-Key` replays `503 Service Unavailable` for the next 3 days, locking fans out of buying tickets even after the card processor recovers!
3. **Step 4 Outage — `90-Million-Row DELETE` Nightly WAL & MVCC Vacuum Freeze**:
   - Running a single `DELETE` across 90 million rows holds row locks, generates over `100+ GB` of WAL replication lag in minutes, leaves 90 million dead MVCC tuples in heap/B-tree pages, and triggers aggressive `AUTOVACUUM` disk thrashing.

**The Fix**:
- Split into **Phase 1 (`2 ms` claim + commit `processor_ref`) $\rightarrow$ External HTTPS call (`0` DB connections held!) $\rightarrow$ Phase 2 (`3 ms` ledger + seal)** behind **PgBouncer (`transaction` mode)** across sharded PostgreSQL (`4,000 RPS × 0.005s = 20 active DB connections total!`).
- **Never** seal `5xx` transport/infrastructure errors as `COMPLETED` — mark them `RECOVERY_NEEDED` (reconciling `processor_ref` on retry) while sealing only deterministic domain outcomes (`200`, `400`, `402`, `422`).
- Replace nightly `DELETE` with **hourly declarative range partitions** pruned instantly via **`DROP TABLE`**.

</details>

### Idempotency State Machine Reference

| Incoming Request State | Parameter Hash Match? | Registry Row Status | Exact Server Response & Side-Effect Action |
| :--- | :--- | :--- | :--- |
| **First Arrival** | N/A (New Row) | Inserted `IN_PROGRESS` (`lease = +30s`, `epoch = 1`) | Commit Phase 1 $\rightarrow$ Call Acquirer with `processor_ref` $\rightarrow$ Seal Phase 2 |
| **Retry With Altered Amount/Card** | **No (`SHA-256 !=`)** | Any (`IN_PROGRESS` or `COMPLETED`) | **`422 Unprocessable Entity`** (`Idempotency-Key` reuse with different parameters forbidden; `0` bank calls) |
| **Impatient Concurrent Duplicate** | Yes | `IN_PROGRESS` (`lease_expires_at > now()`) | **`409 Conflict` (`Retry-After: 1`)** (`0` duplicate bank calls while Worker #1 is live!) |
| **Retry After Crash / Bank Timeout** | Yes | `IN_PROGRESS` (`lease_expires_at < now()`) or `RECOVERY_NEEDED` | Bump `attempt_epoch` via CAS $\rightarrow$ **Query Acquirer by `processor_ref` first** $\rightarrow$ Reconcile & seal |
| **Normal Retry After Lost `200 / 402`** | Yes | `COMPLETED` | Replay exact cached HTTP status (`200` or `402`) + body + `Idempotent-Replayed: true` (`0` bank calls) |

### Production Checklist Before Accepting Live Payments

- **Persist Before Wire**: Generate and commit `idempotency_key` on the caller's order record *before* sending byte 1, and commit `processor_ref_id` on the server in Phase 1 *before* calling external banking rails.
- **Zero RPCs Inside SQL Transactions**: Release database connections back to PgBouncer between Phase 1 (`2 ms`) and Phase 2 (`3 ms`) so slow acquiring banks never starve PostgreSQL `max_connections`.
- **Tenant-Scoped Composite Keys**: Enforce `UNIQUE (tenant_id, http_method, route, idempotency_key)` with RFC 8785 canonical JSON parameter hashing and monotonic `attempt_epoch` fencing tokens.
- **Outcome Hygiene & Partition Pruning**: Cache terminal business outcomes (`200`, `400`, `402`, `422`), never permanently cache transient `5xx` outages, and prune 72-hour history via hourly `DROP TABLE` partitions.

**Related lessons** · [Distributed transactions and sagas](/architecture/38-distributed-transactions-and-sagas) · [Idempotency and retries](/architecture/39-idempotency-and-retries) · [Connection pools](/architecture/47-connection-pools) · [Banking and payment ledgers](/architecture/84-banking-and-payment-ledgers)
