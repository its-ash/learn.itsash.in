---
title: "Idempotency and retries"
description: "Make repeated attempts safe after ambiguous outcomes."
section: "Distributed systems"
tags: ["distributed systems", "client key", "durable operation", "effect", "stored response"]
---

# Idempotency and retries

A customer taps **Pay $140.00** while standing on a subway platform. Their phone transmits `POST /v1/charges` over LTE, your API pod receives the packet, captures `$140.00` through your banking partner, commits the ledger row to PostgreSQL—and 12 milliseconds later, as the train enters a tunnel, the TCP connection drops before the `HTTP 200 OK` bytes reach the phone!

From the phone's perspective, a socket timeout *after* your server committed is **100% indistinguishable** from a packet dropped *before* ever reaching your load balancer.

If your mobile SDK refuses to retry, flaky wireless networks abandon completed checkouts and leave users stuck; if your SDK—or an Envoy proxy, or an anxious human tapping the button three times—*does* retry without server-side idempotency, you charge the customer **`$420.00` for a single `$140.00` cart**.

A Principal Architect pairs **every retry policy** with a durable, caller-scoped **Idempotency State Machine** (`Client Key + Canonical Request Hash + Atomic Recovery Points`) and strict **retry budgets with exponential backoff and full jitter**—turning ambiguous network failures into safe, single-execution outcomes without unleashing cascading retry storms.

::request-flow{notes="Reuse one key for identical attempts.|Claim the key and compare request fingerprints.|Pass the same operation identity to the external system.|Return the saved outcome to a repeated request." actions="Claim,Execute,Record,Reuse" fork="2" branch="Prior result" reason="Recognize a repeat" steps="Client key/Durable operation/Effect/Stored response"}
::

::mask-matrix{title="Retry decisions per HTTP outcome (same key)" columns="Timeout or 503 gateway. 409 in-flight. 200 success. 402 declined" rows="Retry the same key. good;exponential backoff + full jitter. warn;honor Retry-After = 2. idle;already done. bad;re-tempts a declined card|Stored key state. warn;stay STARTED — effect may be in flight. warn;lease still held by the first pod. good;COMPLETED — replay in 2 ms. good;sealed — retry replays the decline"}
::

**Quick thought experiment** · An engineer implements idempotency middleware by running `SELECT response_body FROM idempotency_keys WHERE key = $1` at the top of the HTTP handler, executing the bank charge if `0 rows` come back, and running `INSERT INTO idempotency_keys ...` right before returning `HTTP 200`. Why does this **still double-charge customers** in production?

<details>
<summary>Check your reasoning</summary>

It suffers from a textbook **Time-Of-Check to Time-Of-Use (TOCTOU) race condition** *and* an **unprotected crash window**:
1. **Concurrent Race**: If a user double-taps on web (or an impatient proxy fires a retry at `t = 1.5s` while the bank call takes `1.8s`), **both HTTP requests run the initial `SELECT` before either finishes, both see `0 rows`, and both charge the bank concurrently!**
2. **Crash Window**: Even sequentially, if the pod crashes (or PgBouncer drops) *after* the bank captures `$140` and *before* the final `INSERT INTO idempotency_keys`, the client's next retry sees `0 rows` and charges `$140` a second time!

You must **atomically claim and lock the key (`STARTED` state) via a `UNIQUE` database constraint *before* executing any side effect**.

</details>

## Production Topology & Component Wiring

Stripe-grade idempotency advances a durable record through **Atomic Recovery Points** (`STARTED` → external effect with derived key → `COMPLETED` / pruned on transient pre-effect error):

1. **Client Minting & Business-Intent Scoping**:
   - The **originating caller** (mobile checkout screen, web cart state, or upstream workflow activity) mints a `UUIDv7` or `UUIDv4` **`Idempotency-Key`** *once when the user's intent is created*—for example, persisted in mobile local storage when entering checkout for Cart Revision #4, **never** inside the HTTP retry loop!
   - Every retry attempt for that exact purchase sends `Idempotency-Key: idk_01J9Z8...`. If the buyer edits their cart quantities, the app increments Cart Revision #5 and mints a fresh key.
2. **L7 Proxy & Ingress Guardrails (NGINX / Envoy)**:
   - Configure NGINX (`proxy_next_upstream`) and Envoy cluster retry policies to **never auto-retry mutating `POST / PATCH` requests on upstream `read_timeout` or `5xx`** unless an `Idempotency-Key` header is verified present! (Retrying purely on `connect_timeout`—before a TCP handshake completes and zero request bytes left the proxy—is safe, whereas retrying after sending HTTP body bytes requires end-to-end idempotency.)
3. **Atomic Key Claim & Payload Fingerprint Gate (Primary PostgreSQL)**:
   - The API server computes a SHA-256 `request_hash` over `(HTTP method, route, canonicalized request JSON)` and executes one atomic claim scoped strictly to `(tenant_id, user_id, route, idempotency_key)`:
     `INSERT INTO idempotency_records (tenant_id, key, request_hash, state, locked_until) VALUES ($1, $2, $3, 'STARTED', now() + interval '60 seconds') ON CONFLICT (tenant_id, key) DO NOTHING RETURNING *`.
   - **Branch 1 — Claim Succeeded (`1 row returned`)**: First execution! Proceed to step 4.
   - **Branch 2 — Key Already Exists (`0 rows returned`, fetch existing record)**:
     - **Parameter Mismatch Check**: Compare `existing.request_hash == incoming.request_hash`. If the client mistakenly reused `idk_01J9Z8...` for a `$290` payload instead of `$140`, reject immediately with **`HTTP 422 Unprocessable Entity`** (`IdempotencyKeyPayloadMismatch`).
     - **Already Finished (`state == 'COMPLETED'`)**: Replay the stored `http_status`, headers (adding `Idempotent-Replayed: true`), and `response_body` straight from PostgreSQL in 2 milliseconds—touching zero downstream systems!
     - **Still Running Concurrently (`state == 'STARTED'` and `locked_until > now()`)**: Another pod is actively executing this exact request right now! Return **`HTTP 409 Conflict`** with `Retry-After: 2` (or await a brief 1–2s Redis pub/sub completion signal) instead of launching a parallel execution.
     - **Abandoned Crash Recovery (`state == 'STARTED'` and `locked_until <= now()`)**: The original pod died mid-flight! Atomically take over the lease (`UPDATE ... SET locked_until = now() + interval '60s' WHERE locked_until <= now()`) and resume from the last recorded recovery checkpoint.
4. **Atomic Local Commit vs External Key Propagation**:
   - **Pure Local Database Mutation** (e.g., internal wallet transfer): Execute the domain ledger writes *and* `UPDATE idempotency_records SET state = 'COMPLETED', response_body = $1` **inside the exact same PostgreSQL ACID transaction**!
   - **External Non-Transactional Call** (e.g., Stripe, Adyen, Twilio, FedEx): Commit the `STARTED` state + local `payment_attempt_id` first, then call the external provider passing a deterministic derived downstream idempotency key: `HMAC_SHA256(secret, tenant_id + ":" + key + ":psp_charge")`. Even if Pod 1 gets `SIGKILL`ed 1 millisecond *after* Stripe charges the card, Pod 2's lease takeover sends the **exact same derived key** to Stripe, receives Stripe's cached `ch_9912` receipt without double-charging, and seals `state = 'COMPLETED'`!

### Client + Server End-to-End Retry Decision Table

| Observed Failure or HTTP Code | Should Client Retry Same Key? | Server Idempotency State Action |
|---|---|---|
| **Socket Timeout / TLS Reset / `HTTP 502, 503, 504`** | **Yes** — exponential backoff + full jitter | Keep `STARTED` if external call may be in flight; delete/unlock row *only* if error occurred locally *before* any external call began! |
| **`HTTP 409 Conflict` (`RequestInFlight`) or `429 Rate Limited`** | **Yes** — honor `Retry-After` header strictly | `409`: first attempt still holds active lease. `429`: rejected at gateway before claiming key. |
| **`HTTP 200 / 201` (Success)** | **No** (done!) | Sealed as `COMPLETED` with full serialized response body for 48–72 hours. |
| **`HTTP 400, 401, 403, 404` or Business Decline (`402 Card Declined`)** | **No!** Retrying a declined card or bad schema cannot succeed and triggers card-network fraud blocks | Seal deterministic business outcomes (like `402 Card Declined`) as `COMPLETED` so accidental retries replay the cached decline without hitting Visa twice! |
| **`HTTP 422 IdempotencyKeyPayloadMismatch`** | **No!** Client bug reused an old key for different arguments | Leave original record untouched; alert client telemetry. |

## Technology Choices & Critical Parameters

Where you store idempotency keys—and how you bound retry budgets across microservice hops—separates bulletproof systems from self-inflicted DDoS outages:

| Component / Policy | Production Recommendation | Critical Operational Parameters | Failure Mode When Misconfigured |
|---|---|---|---|
| **Idempotency Ledger** | **Primary PostgreSQL** (co-located with domain tables) | Retention `48h–72h` ($\ge$ max webhook/queue retry lifetime + 24h); **6-hour range partitions** dropped via `DROP TABLE`; lease `locked_until = 60s` (> upstream socket timeout!) | Storing idempotency keys *only* in Redis (`allkeys-lru` or async replica failover) breaks atomicity with Postgres: an evicted or un-replicated Redis key lets a retry create a duplicate Postgres order! |
| **Backoff Algorithm** | Capped Exponential Backoff + **Full Jitter** | `delay = random_uniform(0, min(30s, 200ms * 2^attempt))`; `max_attempts = 3` (user interactive) or `10` (background webhook) | Un-jittered backoff (`1s, 2s, 4s`) keeps 50,000 reconnecting clients synchronized in lockstep waves, hammering the recovering server every $2^k$ seconds! |
| **Service Mesh / RPC Retries** | **Single Retry Layer** + **20% Retry Budget** + Deadline Propagation | Envoy `retry_budget: 20%`, `per_try_timeout < total_request_deadline`, propagate `grpc-timeout` / `X-Deadline-Epoch-Ms`; `max_retries = 0` on inner tiers when outer tier retries! | Nested retries across 4 microservice hops (`3 retries` each = $4^4$) amplify **1** slow database query into **256** backend calls! |
| **Schema Uniqueness Defense** | Natural domain `UNIQUE` constraints | `UNIQUE (order_id)` on `captures`, `UNIQUE (invoice_id, billing_period)` | Last line of defense: even if an engineer bypasses middleware on an internal gRPC route, Postgres refuses to write duplicate domain entities. |

## Capacity & Sizing Math

Let us work through both **48-Hour Idempotency Storage Sizing** and **Multi-Tier Retry Storm Math**:

| Sizing / Amplification Metric | Formula & Workload Inputs | Resulting Production Numbers |
|---|---|---|
| **48-Hour Distinct Key Count** | `2,500 POST RPS avg × 86,400 s/d × 2 days` | **`432,000,000` active keys** |
| **Per-Record Storage Size** | `84B key/hash/tenant + 24B state + 580B JSON + 112B tuple/index` | **`~800 bytes` per record** |
| **Total 48h Cluster Disk** | `432M rows × 800 B` (across 8 Postgres shards) | **`345.6 GB` total** (`43.2 GB/shard`) |
| **Hot Active B-Tree Index in RAM** | 6-hour active time partition (`54M rows × 100B PK entry / 8 shards`) | **`675 MB` hot index RAM per shard** (`DROP TABLE` pruning = `0` vacuum bloat!) |
| **Naive 4-Hop Nested Retries** | `4 attempts (SDK) × 4 (Gateway) × 4 (Order) × 4 (Payment)` | **`256×` worst-case load amplification!** (`5k RPS → 150k+ QPS` meltdown) |
| **Single-Layer + 20% Retry Budget** | Outer SDK retries only + `20%` token-bucket cap at `5,000 RPS` | **Max `6,000 RPS` (`1.2×` bounded ceiling)**—database survives & recovers cleanly |

1. **Idempotency Table Disk, RAM Index & Partition Pruning Math**:
   - Workload: **2,500 mutating `POST` RPS** sustained average (**8,000 RPS peak**), retaining keys for a **48-hour retry window**.
   - Distinct keys stored across 48 hours:
     $$2,500\text{ req/s} \times 86,400\text{ s/day} \times 2\text{ days} = \mathbf{432,000,000\text{ records}}$$
   - Per-record footprint: `16B tenant_id + 36B key + 32B sha256_hash + 24B state/timestamps + 580B compressed JSON response + ~112B Postgres tuple & B-tree index entry` $\approx \mathbf{800\text{ bytes/record}}$.
   - Total 48-hour storage across cluster: $432\times 10^6 \times 800\text{ B} \approx \mathbf{345.6\text{ GB}}$ (~`43.2 GB` per shard across an 8-shard Postgres cluster).
   - *Why Time-Bucketed Partitioning Is Mandatory*: Running `DELETE FROM idempotency_records WHERE created_at < now() - interval '48h'` at `2,500 rows/second` generates **2,500 dead tuples/second**, doubling WAL write bandwidth and bogging down `AUTOVACUUM`! Instead, require `UUIDv7` (timestamp-prefixed) client keys validated to be within `[now() - 48h, now() + 5m]` and partition by **6-hour ranges** (`8 active partitions` of `~43 GB` total; only the **active 6h partition's B-tree index (~5.4 GB across 8 shards = 675 MB/shard)** stays hot in RAM!). Expiring 54 million 48-hour-old keys becomes an instant, zero-IOPS `DROP TABLE idempotency_records_p20261225_00`!
2. **Multi-Hop Retry Amplification Collapse Math**:
   - Architecture: `Mobile SDK` → `API Gateway` → `Checkout Service` → `Payment Service` → `Ledger DB`.
   - Suppose every team independently configures `"standard best practice: max_retries = 3"` (meaning `1 initial + 3 retries = 4 attempts` at each of the 4 callers!).
   - Under normal load (`5,000 user RPS`, `0.01%` errors), retries add negligible load (`< 2 RPS`).
   - Then `Ledger DB` hits a checkpoint I/O spike causing **25% of queries to time out** (`1,250 affected user RPS`):
     $$\text{Worst-Case Cascading Multiplier} = 4_{\text{mobile}} \times 4_{\text{gateway}} \times 4_{\text{checkout}} \times 4_{\text{payment}} = \mathbf{256\times\text{ amplification!}}$$
   - Even partial overlap easily drives **80,000 to 150,000 QPS** onto `Ledger DB` (which melted at `5,000 QPS`!)—locking the entire cluster in a **metastable failure state** where `Ledger DB` stays pinned at 100% CPU retrying dead requests *even after real humans close the app*!
   - *The Math Fix*: Set `max_retries = 0` on `Gateway`, `Checkout`, and `Payment` for timeouts (letting **only the outermost caller** retry end-to-end with Full Jitter, while inner hops only allow `1` fast retry on `ECONNREFUSED` before bytes are sent) *plus* a **20% token-bucket Retry Budget** capping extra cluster retries to at most $5,000 \times 0.20 = \mathbf{1,000\text{ RPS}}$!

## Failure Modes: What Happens When You Skip This

### Idempotency & Retry Failure Matrix

| Failure Mode | Root Mistake | Production Consequence | Architectural Fix |
|---|---|---|---|
| **Cross-Tenant PII Leak** | Global `UNIQUE (key)` without `tenant_id` | Tenant B gets Tenant A's cached invoice JSON | Composite PK `(tenant_id, user_id, route, key)` |
| **Wedged Checkout (`Cached 503`)** | Saving transient `5xx` as `COMPLETED` | Every retry replays `503` forever after recovery | Only seal `2xx` & deterministic `4xx`; unlock `5xx` pre-effect |
| **Premature Lease Takeover** | `locked_until (5s) < bank_latency (6s)` | Retry steals lease at `5.1s` & double-wires money | Lease TTL (`60s`) > hard socket timeout (`15s`) + heartbeat |
| **Lockstep Thundering Herd** | Exponential backoff with `jitter = 0` | `30,000` clients slam gateway on identical `2s, 4s` ticks | Full Jitter `random(0, min(cap, base * 2^attempt))` |

### Detailed Cascade Walkthroughs

- **Cross-Tenant Data Leak From Unscoped Global Keys**:
  - *Trigger*: Database constraint is `UNIQUE (idempotency_key)` globally instead of `UNIQUE (tenant_id, user_id, route, idempotency_key)`. Merchant A sends `Idempotency-Key: inv-001` (`$500` payout to Alice), and 20 minutes later Merchant B sends `Idempotency-Key: inv-001`!
  - *Exact Cascade*: Without request-hash validation, **Merchant B receives Merchant A's cached JSON response containing Alice's bank details**! Even *with* request-hash validation, Merchant B suffers mysterious `422 Payload Mismatch` failures whenever their key string collides with any other tenant on Earth.
  - *Architectural Fix*: Always namespace the primary key with authenticated identity: `(tenant_id, principal_id, endpoint_id, idempotency_key)`.
- **Permanently Caching Transient `503 Service Unavailable` Responses**:
  - *Trigger*: A generic HTTP response-capturing wrapper blindly saves *every* response status code (`200`, `400`, `500`, `503`) into `idempotency_records` as `COMPLETED`. During a 2-second PgBouncer restart, Checkout #44 gets a `503` saved under its `Idempotency-Key`.
  - *Exact Cascade*: The mobile app retries faithfully at `+2s`, `+6s`, and `+14s` after PgBouncer is 100% healthy—and your server replays the saved `503 Service Unavailable` forever, permanently breaking that customer's purchase!
  - *Architectural Fix*: Never seal transient `5xx` or `429` errors as terminal `COMPLETED` outcomes! If a transient infrastructure failure aborts execution *before* any external side effect could have fired, **delete/release the `STARTED` row** in your `finally`/rollback path so the next retry runs cleanly.
- **Lease Timeout Shorter Than Downstream Execution Time**:
  - *Trigger*: `locked_until` on the `STARTED` record is set to `5 seconds`, Envoy's per-try timeout is `3 seconds`, and an external bank wire API degrades to **`6 seconds`** during afternoon settlement.
  - *Exact Cascade*: `Pod 1` calls the bank at `t = 0s`. Retry #1 arrives at `t = 3s` (rejected with `409 In-Flight` because `locked_until = 5s`). Retry #2 arrives at **`t = 5.2s`**—sees `locked_until <= now()`, assumes `Pod 1` crashed, steals the lease, and fires a **second bank wire** right as `Pod 1`'s first bank wire succeeds at `t = 6.0s`!
  - *Architectural Fix*: In-flight lease TTL (`locked_until`, e.g., `60s`) must be **strictly greater than the hard downstream socket/statement timeout** (e.g., `15s` hard abort) plus active worker heartbeats, ensuring `Pod 1`'s socket is guaranteed dead *before* `Pod 2` can ever take over the lease!
- **Thundering Herd Synchronization After Network Blip**:
  - *Trigger*: A 4-second cloud load-balancer VIP switch drops 30,000 active requests simultaneously. Client SDKs retry at deterministic `2.0s`, `4.0s`, `8.0s` intervals (`jitter = none`).
  - *Exact Cascade*: All 30,000 clients strike at the exact same 10-millisecond tick (`t = +2.00s`), exceeding connection-accept queues (`somaxconn`), causing 80% drops that strike again in unison at `t = +6.00s`!
  - *Architectural Fix*: Always apply **Full Jitter** (`sleep = random(0, min(cap, base * 2^attempt))`), flattening a 30,000-request spike into a gentle uniform stream.

## 💡 Tips & Tricks

- **Observability**: Stamp replayed responses with `Idempotent-Replayed: true` and increment `idempotency_hits_total{outcome="replayed"|"in_flight_409"|"hash_mismatch_422"}`. A sudden spike in `in_flight_409` immediately tells on-call engineers that downstream latency has crossed client retry patience!
- **Latency**: Propagate **end-to-end absolute deadlines** (`X-Deadline-Epoch-Ms` or gRPC `grpc-timeout`) through every internal hop and SQL `SET LOCAL statement_timeout`. If the mobile client gives up after `4,000 ms` and `3,900 ms` have already elapsed, starting a heavy `500 ms` database query wastes scarce capacity on a dead request.
- **Idiom**: Distinguish **transport-level idempotency** (`Idempotency-Key` header covering a 48-hour retry window for API calls) from **permanent business deduplication** (natural unique constraints like `UNIQUE (employee_id, pay_period)` on payroll runs that must never repeat even 30 days later!). Implement *both*.
- **Safety**: Reject missing `Idempotency-Key` headers with `HTTP 400 Bad Request` on every non-idempotent financial or state-creating `POST` endpoint from Day 1. Optional safety headers are inevitably omitted by the exact partner script that later loops infinitely over a timeout.
- **Cost**: Compress stored JSON response bodies above `1 KB` (via `zstd` or `lz4` in application code before writing `response_bytes BYTEA`) when persisting large order/invoice receipts inside `idempotency_records`—cutting 48-hour NVMe storage and WAL replication volume by 65–75%.

## ⚠️ Edge Cases & Gotchas

- **Generating `randomUUID()` Inside the Retry Helper**: The #1 real-world idempotency bug in code reviews! Putting `headers['Idempotency-Key'] = uuid()` inside `axiosRetryInterceptor` or `fetchWithRetry()` mints a brand-new key on every single retry—giving the illusion of compliance while double-charging on every timeout! Mint the key **at the UI action / domain command creation layer** and pass it into the retry transport as a required immutable parameter.
- **JSON Serialization Non-Determinism Breaking Request Hash Checks**: Hashing raw request bytes fails with spurious `422 Payload Mismatch` errors when a mobile retry library or edge proxy re-orders JSON keys (`{"amount":100,"currency":"USD"}` vs `{"currency":"USD","amount":100}`) or embeds a per-attempt `sent_at` timestamp inside the JSON body. Canonicalize JSON (RFC 8785 JCS sorted keys) and keep per-attempt telemetry in HTTP headers (`X-Attempt-Number`), never inside the hashed business body.
- **Queue / Webhook Retry Horizon Exceeding Server Key TTL**: Stripe, Shopify, and enterprise webhook senders often retry failed webhooks for **up to 72 hours**, while a naive consumer purges its idempotency table after **24 hours**. If an ambiguous timeout occurred at Hour 0 and a delayed retry arrives after a weekend recovery at Hour 30, the purged key executes a **second time**! Always set server retention $\ge$ max caller retry window + 24 hours.
- **Assuming `PUT` and `DELETE` Need No Protection**: `DELETE /v1/subscriptions/sub_99` sounds naturally idempotent until the first call cancels the subscription, refunds the prorated unused month, and returns `200 OK`—and a timed-out retry either fires a *second* prorated refund event or hits `404 Subscription Not Found` (causing the caller's Saga to think cancellation failed!). Give mutating `DELETE` / `PUT` workflows proper idempotency records or state-machine transition guards (`WHERE status != 'CANCELLED'` returning the stored cancellation receipt).
- **Hedged Requests Without Idempotency Keys**: Tail-latency hedging (firing a backup request to a second server if the first server hasn't replied within p95 latency, e.g., `40 ms`) is awesome for read-only queries, **but catastrophic on un-keyed writes**—guaranteed to double-execute 5% of all mutations! Never enable hedging on write RPCs unless strict atomic `STARTED` lock claiming is active.

### Production Idempotency & Retry Pre-Launch Checklist

- **Composite Principal Scoping**: Confirm `UNIQUE (tenant_id, user_id, route_id, idempotency_key)` is enforced in Primary transactional storage—never an unscoped global key or volatile LRU cache.
- **Lease vs Socket Timeout Inequality**: Verify `idempotency_lease_ttl (60s) > hard_downstream_socket_timeout (15s)` + active heartbeat so no second pod can ever take over a key while the first pod's socket is still live.
- **Single Retry Layer + Full Jitter**: Confirm Envoy/NGINX `max_retries = 0` on mutating `POST` routes where client SDKs retry, Full Jitter is active on all SDK backoff loops, and a `20%` retry budget circuit breaker protects internal RPCs.
- **Zero-Vacuum Partition Expiry**: Partition `idempotency_records` by 6-hour or daily windows (`retention >= max_caller_retry_window + 24h`) and expire old windows via `DROP TABLE` rather than row-by-row `DELETE`.

## 🧠 Spot the Architecture Flaw

A B2B payout platform (`POST /v1/payouts`) initiates instant merchant bank wires at **400 RPS** steady state:
- Call chain: `Merchant SDK` (timeout `4.0s`, `max_retries = 3`, fixed `1.0s` delay, no jitter) → `Envoy Ingress` (`max_retries = 2` on `502,503,504,gateway-timeout`, `per_try_timeout = 2.0s`) → `Payout API Pods` → `Partner Bank Wire API` (no native `Idempotency-Key` header; p50 = `350ms`, degrades to **`2,600ms`** during 2:00 PM clearing peaks).
- `Payout API` idempotency logic:
  1. Checks `SET idemp:{key} "RUNNING" NX EX 5` in **Redis** (`allkeys-lru`, **5-second TTL**). If `NX` fails and value is `"RUNNING"`, returns `503 Busy, Try Again`.
  2. Calls `Partner Bank Wire API` (which executes the wire in `2,600ms` and returns `wire_tx_id`).
  3. Inserts row into PostgreSQL `payouts` table and writes `SET idemp:{key} {json} EX 86400` to Redis.

At 2:01 PM when `Partner Bank Wire API` latency shifts from `350ms` to **`2,600ms`**, two disasters strike immediately: **merchants receive duplicate bank wires**, and incoming traffic to `Payout API` explodes **12× to 4,800 RPS**, knocking over the entire cluster. Walk through the exact timeline and parameter math causing both failures!

<details>
<summary>Check your reasoning</summary>

1. **Guaranteed Duplicate Bank Wires (Timeout < Bank Latency + `5s` Redis Lock < Retry Window)**:
   - At `t = 0.0s`, `Pod 1` sets `idemp:{key} = "RUNNING"` in Redis (`EX 5` → expires at **`t = 5.0s`**) and calls `Partner Bank Wire API` (which takes `2.6s` and *will* wire the funds!).
   - At **`t = 2.0s`**, Envoy hits `per_try_timeout = 2.0s`, cancels `Pod 1`'s HTTP stream (or `Pod 1` stays blocked on the bank socket), and fires **Envoy Retry #1** (`Pod 2` sees `"RUNNING"` and returns `503`—which Envoy explicitly retries on!), firing **Envoy Retry #2**!
   - At **`t = 4.0s`**, `Merchant SDK` hits its `4.0s` timeout, waits fixed `1.0s`, and fires **Merchant Retry #1 at `t = 5.0s`**!
   - If `Pod 1` hit any Postgres pool queue delay pushing total execution to `5.1s` (or crashed at `t = 2.7s` right after the bank wired money and before step 3 wrote to Redis/Postgres, *or* Redis `allkeys-lru` evicted the key under memory pressure!), **at `t = 5.0s` the Redis `EX 5` lock has expired**! `Pod 3` acquires `SET ... NX` fresh and calls the non-idempotent `Partner Bank Wire API` **a second time**!
2. **12× Nested Retry Amplification Storm (`400 RPS → 4,800 RPS`)**:
   - Because Envoy returns `504 / 503` on every `2.0s` timeout (and `Payout API` foolishly returns `503` instead of non-Envoy-retried `409` on `"RUNNING"`!), `Merchant SDK` makes **4 total attempts** (`1 + 3 retries`) and Envoy multiplies *each* attempt by **3 total attempts** (`1 + 2 retries`) = **$4 \times 3 = 12\times$ amplification (`4,800 RPS`)** arriving in synchronized `1.0s` waves!
3. **The Architectural Fix**:
   - Disable Envoy retries (`max_retries = 0`) on `POST /v1/payouts` and add **Full Jitter** + `15s` timeout (`> bank p99`) in `Merchant SDK` + a 20% SDK retry budget.
   - Move idempotency state out of `allkeys-lru` Redis into **Primary PostgreSQL** (`UNIQUE (merchant_id, idempotency_key)`) with a `60s` heartbeated lease (`> hard 12s bank socket timeout`) and return `HTTP 409 Conflict` (never `503`!) while in-flight.
   - Before calling the non-idempotent Bank API, persist a deterministic `client_wire_ref` in Postgres so any crash-recovery takeover calls `GET /bank/wires?ref={client_wire_ref}` to check if the wire already landed before ever initiating a new wire!

</details>
