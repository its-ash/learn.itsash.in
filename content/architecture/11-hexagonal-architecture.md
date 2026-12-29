---
title: "Hexagonal architecture"
description: "Replace external dependencies without rewriting policy."
section: "Architecture patterns"
tags: ["architecture patterns", "cli adapter", "use case", "delivery port", "email adapter"]
---

# Hexagonal architecture

Imagine a high-growth fintech platform sending 2FA login codes, card-swipe fraud alerts, and wire-transfer receipts. Over two years of rapid shipping, developers imported SendGrid and Twilio SDK types straight into core order and security services—checking `if resp.StatusCode == 202`, inspecting `"SG_RATE_LIMIT_EXCEEDED"` strings, and storing vendor-proprietary `sendgrid_template_id` columns directly inside core business tables.

Then two crises hit in the same week: the primary email vendor suffers a 5-hour regional outage during market open, and enterprise compliance mandates multi-vendor active-passive failover across Amazon SES and Postmark within 30 days. Flipping delivery providers *should* be a single configuration switch at the infrastructure edge. Instead, because external vendor wire quirks leaked deep into core domain rules, engineers must rewrite and re-verify 42 critical auth and payment files under fire.

**Hexagonal architecture** (Alistair Cockburn's **Ports and Adapters**) prevents vendor lock-in and models external ambiguity honestly: the inner application defines **Ports** strictly in domain language, while interchangeable **Driving Adapters** (HTTP, CLI, Kafka) and **Driven Adapters** (Postmark, AWS SES, Twilio, PostgreSQL, local fakes) translate the messy outside world at the perimeter.

::request-flow{notes="Translate terminal arguments into a delivery request.|Choose the recipient and content under business rules.|Expose accepted, rejected and uncertain outcomes.|Translate vendor responses without leaking vendor codes into policy." actions="Invoke,Send,Deliver,SMS" fork="3" branch="SMS adapter" reason="Select another delivery channel" steps="CLI adapter/Use case/Delivery port/Email adapter"}
::

::mask-matrix{title="Vendor wire event to Port outcome" columns="Accepted, TransientRejected, PermanentRejected, Uncertain" rows="HTTP 200 or 202,good;receipt id returned,idle,idle,idle|Connect timeout or DNS miss,idle,good;fail over in under 50 ms,idle,idle|HTTP 429 or 503,idle,good;honors Retry-After 12 s,idle,idle|HTTP 422 hard bounce,idle,idle,good;escalate critical alert to SMS,idle|Read timeout 2000 ms after write,idle,idle,idle,good;reconcile by message id"}
::

<details>
<summary>Check your reasoning: When your Email Adapter times out after 2,000 ms waiting on an HTTP response from AWS SES, should it return `Rejected` across the Delivery Port?</summary>

**No—never map a post-write read timeout to `Rejected`!** Once TCP transmits the HTTP POST request bytes to SES, a read timeout means the real-world state is **ambiguous (`Uncertain` / `Unknown`)**: SES very likely accepted the email and queued delivery `15 ms` after your socket timed out. Returning `Rejected` tricks your Use Case into immediately firing an uncoordinated duplicate send over a second vendor! A production Outbound Port must model explicit outcome semantics: **`Accepted`**, **`TransientRejected`** (known safe non-execution, e.g., TCP connect timeout or explicit HTTP `429`/`503` refusal), **`PermanentRejected`** (invalid email/unsubscribed), and **`Uncertain`** (reconcile by message ID before cross-vendor retry).

</details>

## Production Topology & Component Wiring

In production, Hexagonal architecture structures **compile-time dependency inversion** (every arrow points *inward* toward the Hexagon) alongside **live multi-vendor failover wiring**:

1. **Driving Adapters (Primary / Inbound Perimeter)**
   - **REST API Adapter (`Envoy → HTTP Handler`)**, **Event Consumer Adapter (`Kafka security.events.v1`)**, and **Operations CLI Adapter (`ops-cli notify --user 881`)** live outside the left wall of the Hexagon.
   - Each adapter handles its own transport authentication, flag/JSON parsing, and rate-limiting, then invokes an **Inbound Port** interface owned by the core (`AlertDispatchPort.RequestDispatch(DispatchAlertCommand)`). The core Use Case cannot tell whether it was triggered by an iPhone over HTTPS, a Kafka partition, or an SRE's terminal.
2. **The Application Hexagon (Use Cases + Pure Domain Policy)**
   - Owns **100% of business policy**: user channel preferences, quiet-hours deferral, regulatory opt-out enforcement, priority routing (OTP codes bypass marketing queues), and escalation policy (*"If email returns `PermanentRejected` due to hard bounce, escalate critical fraud alert immediately to `SMS` channel"*).
   - Renders vendor-neutral templates (or resolves abstract domain template keys) inside the Hexagon and invokes an **Outbound Port** owned by the domain: `DeliveryPort.Deliver(MessageEnvelope) → DeliveryResult{ Outcome, ProviderReceipt, RetryAfter }`.
3. **Driven Adapters (Secondary / Outbound Perimeter)**
   - **`PostmarkEmailAdapter` & `SESEmailAdapter`**: Implement `DeliveryPort`. Manage isolated persistent HTTP/2 connection pools, sign vendor HMAC/SigV4 headers, embed the domain's `MessageID` in vendor metadata headers, and translate 30+ quirky vendor HTTP status codes and JSON error bodies into the Port's 4 canonical outcomes.
   - **`CircuitBreakingFailoverAdapter` (Decorator Adapter)**: Also implements `DeliveryPort`! Wraps Primary (`PostmarkEmailAdapter`) and Secondary (`SESEmailAdapter`) behind a sliding-window circuit breaker—automatically shifting live email traffic to AWS SES in `< 50 ms` when Postmark returns `503` or connect timeouts, with **zero changes inside `AlertUseCase`**.
   - **`TwilioSMSAdapter`** & **`PostgresDispatchLedgerAdapter`**: Implement sibling outbound ports (`SMSDeliveryPort`, `DispatchRepositoryPort` via PgBouncer → Primary PostgreSQL) to record state transitions (`PENDING` → `DISPATCHING` → `ACCEPTED` / `UNCERTAIN`) outside external network transactions.
4. **Reconciliation Driving Webhook Adapter**
   - Vendor delivery/bounce webhooks (`POST /webhooks/postmark`, `POST /webhooks/ses`) verify vendor cryptographic signatures at the edge and invoke Inbound Port `AlertDispatchPort.ReconcileOutcome(MessageID, FinalState)`, resolving `UNCERTAIN` deliveries deterministically.

### Vendor Failure Translation Matrix (Inside a Driven Adapter)

| Raw Network / Vendor Wire Event | Executed Remotely? | Canonical `DeliveryPort` Outcome | Core Use-Case Policy Action |
|---|---|---|---|
| HTTP `200` / `202` with receipt ID | **Yes** | `Accepted(receiptID)` | Mark ledger `SENT`; emit telemetry |
| DNS NXDOMAIN / TCP `SYN` Connect Timeout (`500 ms`) | **No (`0` bytes sent)** | `TransientRejected(retryAfter: 0)` | Immediate safe failover to Secondary Vendor Adapter |
| Vendor HTTP `429` (`Retry-After: 12`) or `503` | **No (refused at door)** | `TransientRejected(retryAfter: 12s)` | Fail over to Secondary Vendor or delay retry `12s` |
| Vendor HTTP `422` (`HardBounce` / `InvalidAddress`) | **No (permanent)** | `PermanentRejected(reason: InvalidRecipient)` | Do *not* retry email; escalate critical alert to `SMSAdapter` |
| Socket Read Timeout (`2,000 ms`) / Broken Pipe after write | **Ambiguous!** | `Uncertain(idempotencyKey)` | Persist `UNCERTAIN`; query vendor status API / wait for webhook before cross-vendor resend |

### Anatomy of the Three-Transaction Claim-Dispatch-Settle Lifecycle

Because a Driven Adapter crosses an unpredictable external network boundary (`80 ms` normal, `2,000 ms` degraded), a Principal Architect **never** holds a database transaction open while calling `DeliveryPort.Deliver()`. Instead, the Use Case coordinates `DispatchRepositoryPort` and `DeliveryPort` across three short, lock-free phases:

1. **Phase 1 — Local Claim Transaction (`2.0 ms` on Primary Postgres)**:
   - Inserts or transitions row `message_id = msg_0194...` to `state = 'DISPATCHING'`, `attempt = 1`, `next_reconcile_at = now() + interval '30 seconds'`, and **commits immediately**—releasing the PgBouncer connection back to the pool!
2. **Phase 2 — Pure Network Driven Adapter Call (`80 – 2,000 ms`, `0` DB connections held)**:
   - Calls `DeliveryPort.Deliver(envelope)`. Inside `CircuitBreakingFailoverAdapter`:
     - If `PostmarkEmailAdapter` hits a `500 ms` TCP connect timeout (or circuit is already `OPEN`), it fails over in memory immediately to `SESEmailAdapter` (`95 ms`) and returns `Accepted(sesReceiptID)`.
     - If `PostmarkEmailAdapter` transmits bytes and hits the `2,000 ms` read timeout, it returns `Uncertain(msg_0194...)` **without** calling SES.
3. **Phase 3 — Local Settlement Transaction (`2.0 ms` on Primary Postgres)**:
   - Checks out a PgBouncer connection for `2 ms` and updates `state = 'ACCEPTED'` (or `state = 'UNCERTAIN'`, leaving the row eligible for the background Reconciliation Worker to poll `PostmarkEmailAdapter.LookupByMetadata("msg_0194...")` at `t + 30s`).

### Directory & Dependency Inversion Layout

Notice how external SDKs live strictly on the outer ring while interfaces live inside the core:

| Package / Module Ring | Owns | Imports Allowed | External SDKs Present? |
|---|---|---|---|
| **`core/domain`** | `Alert`, `ChannelPolicy`, `DeliveryOutcome` enum, `DeliveryPort` interface | Stdlib value types only | **None (`0`)** |
| **`core/usecase`** | `DispatchAlertUseCase`, `ReconcileUncertainUseCase`, Inbound Port interfaces | `core/domain` | **None (`0`)** |
| **`adapters/driving/*`** | `HttpAlertHandler`, `KafkaAlertConsumer`, `OpsCliCommand`, `VendorWebhookHandler` | `core/usecase`, `core/domain`, HTTP/CLI libs | Transport libs only |
| **`adapters/driven/*`** | `PostmarkAdapter`, `SESAdapter`, `TwilioAdapter`, `FailoverAdapter`, `PostgresRepo` | `core/domain` (to implement Ports) + Vendor SDKs | **Isolated here (`aws-sdk`, `pgx`)** |
| **`cmd/server` (`main`)** | Dependency injection wiring (`NewDispatchUseCase(repo, failoverEmail, twilioSms)`) | All packages (composition root only) | Wiring config only |

## Technology Choices & Critical Parameters

Clean Port interfaces still fail under load if Driven Adapters share global socket pools, block DB transactions, or lack split timeouts:

| Adapter Boundary | Technology / Control | Production Parameter | What Happens at the Limit / Why It Matters |
|---|---|---|---|
| **Driven HTTP Transport** | Isolated `http.Transport` / Pool per Adapter | `MaxIdleConnsPerHost = 128`, `IdleConnTimeout = 90s` | Go's default `MaxIdleConnsPerHost = 2` forces hundreds of fresh TLS 1.3 handshakes/sec above `2` concurrent calls, exhausting ephemeral ports (`TIME_WAIT`)! |
| **Driven Socket Timeouts** | Split Connect vs Response Header Timeout | `connect = 500ms`, `tls_handshake = 500ms`, `read = 2000ms` | Separating `500ms` connect timeout lets you distinguish *safe unexecuted failures* from *ambiguous post-write read timeouts*. |
| **Failover Circuit Breaker** | Resilience4j / `gobreaker` | `min_calls = 20`, `error_rate >= 25%`, `open_duration = 15s` | Stops hammering a dead primary vendor (avoiding `2,000 ms` latency tax on every user login) and probes recovery every `15s` via half-open calls. |
| **Outbound DNS Resolution** | Runtime DNS Cache TTL + `MaxConnAge` | `networkaddress.cache.ttl = 30s`, `MaxConnAge = 5m` | Prevents JVM / HTTP2 pools from staying pinned forever to a retired AWS ALB IP address during vendor load-balancer rotation. |
| **Persistence Port (`Postgres`)** | Two-Phase Local State Commit (No Distributed Tx) | Tx 1 (`2ms`): `DISPATCHING` → HTTP Call (`0 DB conns`) → Tx 2 (`2ms`): `ACCEPTED` | Never holds a PgBouncer connection open across the `80–2,000 ms` external vendor HTTP round-trip! |
| **Adapter Verification** | Shared **Port Contract Suite** + WireMock | Run identical test suite against `SES`, `Postmark`, & `InMemoryFake` | Catches subtle vendor quirks (e.g., vendor returning HTTP `200 OK` with `{"ErrorCode": 406}` inside JSON body!). |

## Capacity & Sizing Math

Let us quantify both the **architectural maintenance math** and the **live worker/connection math** during a peak security-alert & 2FA login surge of **`300` notifications/second**:

### 1. Combinatorial Complexity Math (`M + N` vs `M × N`)
- With `M = 4` inbound triggers (Public Auth REST API, Fraud Kafka Stream, Ops Admin CLI, Scheduled Digest Cron) and `N = 5` external delivery adapters (Postmark, AWS SES, Twilio SMS, Vonage SMS, APNs/FCM Push):
- *Direct Coupled Integrations*: `4 × 5 = 20` cross-wired pathways.
- *Hexagonal Ports & Adapters*: `4` Driving Adapters + `1` Core Hexagon + `5` Driven Adapters = **`10` isolated, single-responsibility modules** (`50%` less integration code; adding a 6th WhatsApp adapter requires **`1` new Driven Adapter file** instead of editing 4 input services).

### 2. Worker Concurrency & Memory Under Primary Vendor Blackout
- **Normal Steady State (`300 RPS`, Postmark p50 = `80 ms` over keep-alive HTTP/2)**:
  - Active outbound HTTP concurrency (`L = λ × W`): `300 RPS × 0.080 s =` **`24` concurrent in-flight requests**.
  - Database PgBouncer concurrency (Two `2.0 ms` local state transactions *outside* the HTTP call): `300 RPS × (0.002 + 0.002) s =` **`1.2` active Postgres backends**!
  - Fleet sizing: **6 pods** (`2 vCPU / 2 GB RAM` each), running `24` worker goroutines/threads per pod (`144` fleet worker slots → operating at a relaxed **`16.7%` worker occupancy**).
- **Primary Vendor Blackout *Without* Split Timeouts / Circuit Breaker (`30s` default SDK timeout)**:
  - Postmark drops packets silently; required concurrency spikes to `300 RPS × 30.0 s =` **`9,000` concurrent blocked workers**!
  - All `144` fleet workers saturate in **`144 / 300 = 0.48 seconds`**! Login 2FA codes stall for 20+ minutes, locking every customer out of the fintech app.
- **Primary Vendor Blackout *With* Hexagonal `CircuitBreakingFailoverAdapter`**:
  - First `20` calls hit `connect_timeout = 500ms` (or `read_timeout = 2000ms`), tripping the circuit breaker **`OPEN` in `<= 2.0 seconds`**.
  - Subsequent `300 RPS` route directly to `SESEmailAdapter` (`95 ms` p50 → `300 × 0.095 = 28.5` active workers).
  - Peak transient worker occupancy during trip window: `28.5 + 20 stalled probes ≈` **`49` workers (`34%` of the 144-worker pool)**—zero queue backlog, zero dropped 2FA logins, and zero Core Use-Case code intervention!

### Outage Resilience Comparison (`300 Notifications/s` Peak)

| Operational Metric During Vendor Outage | Direct Vendor SDK in Domain (`30s` Default Timeout) | Hexagonal Split-Timeout + Circuit-Breaker Adapter |
|---|---|---|
| **Time to Exhaust `144` App Workers** | **`0.48 seconds`** (complete fleet freeze) | **Never exhausts** (`34%` peak worker occupancy) |
| **PostgreSQL Connections Blocked** | `144` (if wrapped in DB tx → full DB outage) | **`1.2` active connections** (`2 ms` claim + `2 ms` settle) |
| **2FA Login OTP Delivery Latency** | `15 – 45 minutes` delayed / timed out | `2.0s` for first 20 probes → **`95 ms` steady on AWS SES** |
| **Code Edits Needed to Add 3rd Vendor** | `40+` files across auth, orders, and billing | **`1` new Driven Adapter file** + `1` line in `main` wiring |

## Failure Modes: What Happens When You Skip This

### 1. Mapping Post-Write Read Timeouts to `TransientRejected` (Double-Payout / OTP Invalidation Disaster)
- **Trigger**: An engineer writes an adapter for an external Payment Disbursement or 2FA SMS gateway that catches `context.DeadlineExceeded` (`2,000 ms` read timeout) and returns `TransientRejected`, prompting the Use Case to fail over immediately to a backup provider with a fresh transaction reference.
- **Exact Cascade**: The primary provider was merely experiencing a `2.3-second` response lag while executing 100% of incoming requests. For payouts, recipients receive **double money** across two banking rails; for 2FA SMS where each newly generated OTP invalidates prior codes (or where two providers deliver identical messages 40 seconds apart), users enter confused retry loops while SMS carrier bills triple.
- **Architectural Fix**: Split `connect_timeout` (`500 ms` → `TransientRejected`) from post-write `read_timeout` (`2,000 ms` → `Uncertain`). For `Uncertain` non-idempotent external side effects, hold the record in `RECONCILING` state and query the primary vendor's status endpoint by your deterministic `MessageID` / `Idempotency-Key` before failing over to a second vendor!

### 2. Vendor Concepts Leaking Through the Port ("Hexagonal Theater")
- **Trigger**: A team creates clean folders named `ports/` and `adapters/`, yet defines `EmailPort.Send(to string, sendgridTemplateID string, sgPersonalizations map[string]any) (*sendgrid.Response, error)`.
- **Exact Cascade**: The architecture looks hexagonal on a whiteboard, but compile-time coupling to SendGrid's SDK and proprietary template engine remains 100% intact. During a SendGrid outage, `SESEmailAdapter` cannot render `d-98a7f6...` SendGrid cloud templates, making failover completely non-functional.
- **Architectural Fix**: Enforce the **Zero-Vendor-Import & Local-Fake Rule**: an Outbound Port signature may reference *only* types defined inside your own domain package, and you must be able to implement a working `LocalMailpitAdapter` (SMTP) and `InMemoryTestAdapter` with zero knowledge of any cloud vendor. Render HTML/text inside your Hexagon (or map canonical domain template enums inside each adapter's isolated configuration).

### 3. Holding Repository Transactions Open Across Outbound Port Calls
- **Trigger**: Inside `AlertUseCase`, a developer calls `repoPort.BeginTx()`, locks the user row, calls `deliveryPort.Deliver()` (`80 ms` normal, `2,000 ms` degraded), and then calls `tx.Commit()`.
- **Exact Cascade**: Clean interfaces hid dirty resource lifecycles! Under a vendor slowdown to `2,000 ms` at `300 RPS`, PgBouncer's `60`-connection database pool saturates in `200 milliseconds` (`300 × 2.0 = 600` connections demanded), crashing unrelated inbound reads and writes across the entire database.
- **Architectural Fix**: Never nest external I/O Ports inside a Persistence Port transaction! Use a **claim-transition state machine**: Transaction 1 (`2 ms`) transitions row `PENDING → DISPATCHING` and commits; call `DeliveryPort.Deliver()` with zero DB locks held; Transaction 2 (`2 ms`) records `ACCEPTED` or `UNCERTAIN`.

### 4. Global Shared HTTP Client Starvation Across Unrelated Driven Adapters
- **Trigger**: `PostmarkEmailAdapter`, `TwilioSMSAdapter`, and `KYCVerificationAdapter` all reuse a single global HTTP client pool capped at `max_connections = 100`.
- **Exact Cascade**: A bulk marketing digest saturates all `100` sockets waiting on email responses, queuing high-priority `TwilioSMSAdapter` 2FA login requests and `KYCVerificationAdapter` calls behind email sockets—turning a minor email queue burst into a cross-channel authentication outage.
- **Architectural Fix**: Instantiate an **isolated HTTP transport, connection pool, and circuit breaker per Driven Adapter** (bulkhead isolation), sizing each pool independently to its target vendor's RPS and latency SLA.

## 💡 Tips & Tricks

- **Import Linter Gate**: Add a 10-line CI rule (`depguard` in Go, `ArchUnit` in Java/Kotlin, `tach` in Python) asserting that `internal/domain/**` and `internal/usecase/**` **never** import `internal/adapters/**` or external vendor SDKs. Architecture stays clean permanently without relying on human code-review vigilance.
- **Contract Testing Over Mocks**: Instead of writing `mockDeliveryPort.ExpectSend().Return(Accepted)` in 50 unit tests (which only tests your own imagination of how adapters behave!), write **one reusable `VerifyDeliveryPortContract(t, adapter)` test suite** and run it against your `InMemoryFakeAdapter` *and* WireMock simulations of real SES/Postmark/Twilio error payloads.
- **Diagnostic Context Without Leakage**: Log full vendor request IDs (`x-amzn-RequestId`, `X-Postmark-Message-ID`), raw HTTP status codes, and latency histograms **inside the Driven Adapter** tagged with your OpenTelemetry `trace_id`, then return the clean domain `DeliveryResult` upward. Operators get instant vendor debugging while core business logic stays pure.
- **Chaos Adapter Injection**: Because `DeliveryPort` is a clean interface, wire a `ChaosDecoratorAdapter` in staging that randomly injects `2% Uncertain` socket drops and `5% TransientRejected (Retry-After: 3s)` responses—continuously verifying your reconciliation workers before real vendor incidents strike.
- **Cost Arbitrage Routing**: Implement a `CostAwareRoutingAdapter` behind `DeliveryPort` that routes urgent 2FA/fraud messages (`Priority == CRITICAL`) through low-latency transactional providers (`< 1s` delivery) while routing low-priority weekly summary emails through bulk AWS SES (`$0.10 / 1,000` emails), slashing messaging spend by 70% transparently.
- **Local Developer Velocity**: Wire `ADAPTER_PROFILE=local` to inject `MailpitSMTPAdapter` (`localhost:1025`), `LocalConsoleSMSAdapter`, and `InMemoryMetricsAdapter` so a new engineer can run the entire platform offline on an airplane in 3 seconds with zero cloud API keys!

## ⚠️ Edge Cases & Gotchas

- **HTTP `200 OK` Carrying Hidden Vendor Failures**: Several legacy SMS, banking, and carrier APIs return HTTP `200 OK` even when delivery is rejected, burying `"error_code": "INVALID_MSISDN"` or `"status": "FAILED"` inside the JSON/XML body! Always parse and validate vendor body status codes inside the Driven Adapter before returning `Accepted`.
- **Ignoring Vendor `Retry-After` Backoff Headers**: When a vendor returns HTTP `429 Too Many Requests` with `Retry-After: 30`, treating it as an instant retry hammers the vendor 50 ms later and triggers an automated **IP/API-key ban** for 24 hours! Parse `Retry-After` inside the Adapter, trip that vendor's circuit breaker for `max(openDuration, retryAfter)`, and route overflow to your secondary vendor adapter.
- **Over-Hexagonalizing Pure Memory Utilities**: Wrapping SHA-256 hashing, regex validation, or JSON serialization behind "Ports and Adapters" drowns your codebase in needless interfaces. Only create Ports for **true architectural boundaries**: network I/O, persistent storage, external vendors, and nondeterministic clocks/ID generators.
- **Webhook Arrival Before Synchronous HTTP Response Returns**: Occasionally, a fast vendor webhook (`POST /webhooks/postmark` confirming `DELIVERED`) arrives at Pod B **`5 ms` before** Pod A finishes reading the synchronous HTTP `200` response from `DeliveryPort.Deliver()`! Ensure your persistence state machine handles `DISPATCHING → DELIVERED` idempotently so Pod A's subsequent `ACCEPTED` update doesn't regress `DELIVERED` back to `SENT`!
- **Credential Rotation Downtime**: Hardcoding static vendor API tokens loaded once at process boot forces a full fleet restart when rotating compromised credentials—or fails mid-cutover. Load credentials via a hot-reloading secret provider inside the Driven Adapter and support dual active webhook signing keys (`current_secret`, `previous_secret`) on Driving Webhook Adapters during key rotation windows.

## 🧠 Spot the Architecture Flaw

A payroll fintech platform implements Hexagonal Architecture for contractor payouts (`50 wires/second` during Friday payroll runs, average payout **`$2,500`**). `PayoutUseCase` calls `WireTransferPort.ExecuteWire(WireCommand)` backed by `PrimaryBankAdapter` and `SecondaryBankAdapter`.

`PrimaryBankAdapter` configures `connect_timeout = 1.0s` and `read_timeout = 3.0s`. Inside `PrimaryBankAdapter`, *any* error from the HTTP client—including `read_timeout`—is caught and returned as `PortOutcome.TransientRejected`. Whenever `PayoutUseCase` sees `TransientRejected`, it immediately calls `SecondaryBankAdapter.ExecuteWire()` using a newly generated `wire_reference_uuid` to ensure compatibility with the secondary bank's schema.

At 09:00 Friday, `PrimaryBank`'s ledger experiences lock contention: it successfully commits incoming wires at **`3.4 seconds`** and returns HTTP `200 OK` at **`3.5 seconds`**. Calculate the exact financial damage after **60 seconds** of this slowdown and explain the exact architectural fix.

<details>
<summary>Check your reasoning</summary>

1. **The Timeout vs Remote Commit Mismatch**:
   - `PrimaryBank` commits 100% of incoming wires at `3.4s`, while `PrimaryBankAdapter` cuts off the socket at `read_timeout = 3.0s` (`400 ms` too early!) and falsely classifies an **ambiguous post-write timeout** as `TransientRejected` ("safe to retry elsewhere").
2. **Exact 60-Second Financial Blast Radius**:
   - `PayoutUseCase` immediately re-executes every single wire through `SecondaryBankAdapter` with a brand-new reference ID—so `SecondaryBank` *also* executes 100% of those wires!
   - Over **60 seconds** at `50 wires/second`: `50 × 60 = 3,000` payouts are sent twice across two independent banks:
   - **`3,000 duplicate wires × $2,500 = $7,500,000` in duplicate irreversible wire transfers in 60 seconds!**
3. **The Architectural Fix**:
   - Inside `PrimaryBankAdapter`, map **only pre-write errors** (DNS error, TCP `connect_timeout`, TLS handshake error, or explicit upstream HTTP `503` refusal where zero execution occurred) to `TransientRejected`.
   - Map any **post-write `read_timeout` or unexpected EOF** strictly to **`PortOutcome.Uncertain`**.
   - Persist `UNCERTAIN` in the payout ledger and run a reconciliation loop (`PrimaryBankAdapter.QueryWireStatus(deterministicIdempotencyKey)`): **only** after `PrimaryBank` explicitly returns an authoritative `NOT_FOUND / REJECTED` confirmation for that exact idempotency key may the state machine fail over to `SecondaryBankAdapter`!

</details>
