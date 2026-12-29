---
title: "Polling vs webhooks"
description: "Deliver changes across unreliable boundaries."
section: "Communication"
tags: ["communication", "producer", "delivery queue", "receiver", "inbox"]
---

# Polling vs webhooks

Imagine you operate a global logistics and payments API serving **80,000 merchant integrations**. Every merchant wants to update their storefront the moment a parcel clears customs or a bank payout settles—an event that fires maybe five times a day for a boutique shop and eighty times a second for a national retailer.

### The 80,000-merchant stress test

If you instruct all 80,000 merchants to poll `GET /v1/shipments` every 5 seconds, your API and read replicas drown under **16,000 requests per second (`1.38 billion` requests/day)** where `99.98%` of responses burn TLS, auth, and database CPU just to say *"nothing changed."*

So your team builds outbound HTTP webhooks instead—firing a synchronous `POST` to each merchant's URL right inside your shipment-update handler.

Within 72 hours, one enterprise partner's misconfigured firewall starts black-holing packets (hanging sockets for 30 seconds each) and exhausts every worker thread in your fleet, while another partner goes down for 3 hours of weekend database maintenance and wakes up angry that 9,000 missed status updates vanished forever.

A Principal Architect designs cross-company integrations around one hard reality: **external network boundaries are untrusted, unordered, and intermittently unreachable in both directions**.

Pure short-interval polling wastes enormous compute when events are sparse; pure push webhooks fail silently across partner downtime, packet drops, and retry reordering unless backed by isolated durable queues and self-healing reconciliation. World-class API platforms (like Stripe, Shopify, and GitHub) always pair **asynchronous signed webhook push** (for sub-second real-time delivery) with a **cursor-paginated `/v1/events` polling feed** (so receivers can deterministically recover any gap).

Quick thought experiment: your platform emits `order.packed` (`version: 1`) at `12:00:01` and `order.shipped` (`version: 2`) at `12:00:04` for Order `#9042`. Even if your internal outbox publishes them in strict chronological order, how can a completely healthy partner receiver still process `order.shipped` *first* and `order.packed` *eleven seconds later*—corrupting the shipped order backwards to "packed"?

<details>
<summary>Check your reasoning</summary>

HTTP webhook deliveries execute across concurrent worker pools and independent TCP connections over the public internet! If the `12:00:01` (`packed`) HTTP `POST` hits a transient BGP hiccup or brief `502` on one of the partner's pods, your dispatcher schedules Retry #1 for `12:00:15`. Three seconds later at `12:00:04`, the `order.shipped` HTTP `POST` lands on a healthy partner pod and succeeds in `40 ms`. At `12:00:15`, the retried `order.packed` webhook arrives **11 seconds after `shipped`**! Unless the receiver guards updates with a monotonic `WHERE resource_version < :incoming_version` check (or treats webhooks as thin hints to `GET /v1/orders/9042`), retries routinely overwrite newer state with stale snapshots.

</details>

::request-flow{notes="Publish a versioned event with a stable identifier.|Retain the event until delivery succeeds or expires.|Verify the sender and reject malformed payloads.|Persist the event before acknowledging receipt." actions="Publish,Deliver,Record,Retry" fork="2" branch="Retry queue" reason="Receiver unavailable" steps="Producer/Delivery queue/Receiver/Inbox"}
::

::scale-bars{title="80k merchants: what each delivery strategy costs" bars="Poll every 5s. 100. 16k req-s day and night|Push plus a 10-15m reconcile sweep. 1. 88.9 req-s = 180x less load|Healthy partner share at peak. 95. 285 of 300 deliveries-s|Down partners on a 5s timeout. 64. 75 of 118 sockets stuck|Down partners on a 30s timeout. 91. 450 of 493 sockets stuck"}
::

## Production Topology & Component Wiring

A resilient B2B event integration requires disciplined engineering on **both** sides of the wire—an isolated, SSRF-hardened **Outbound Producer Pipeline** and a fast-acknowledge, idempotent **Inbound Receiver Pipeline**:

### 1. Producer Core Commit → Transactional Outbox → Partitioned Delivery Queue
- Inside your core domain service, updating a shipment or invoice writes the business row (`version = 2`) and an immutable `outbox_events` record (`evt_01J9X8...`) inside the **exact same local PostgreSQL ACID transaction** (see [Outbox and consumer inbox](/architecture/40-outbox-and-consumer-inbox)).
- **Never make an outbound HTTP webhook call inside an API request handler or open DB transaction!** Doing so holds database row locks across untrusted external internet round trips and loses events if the HTTP call fails after commit.
- A dedicated CDC / relay worker streams committed outbox rows into partitioned delivery queues (SQS / Kafka / RabbitMQ), physically separating **Tier-0 first-attempt live queues** from **delayed retry queues** so retry backlogs never stall fresh events.

### 2. Outbound Webhook Dispatcher Fleet → SSRF-Blocking Egress Proxy
- Stateless async dispatcher workers dequeue delivery tasks while enforcing **per-endpoint concurrency limits** (e.g., max `10` concurrent in-flight HTTP requests per `endpoint_id`) and **per-endpoint [circuit breakers](/architecture/45-circuit-breakers-and-graceful-degradation)**.
- Each dispatcher signs `timestamp + "." + raw_utf8_body` using **HMAC-SHA256** (`X-Webhook-Signature: t=1735250000,v1=<hex>`), sets strict timeouts (`connect = 2s`, `total = 5s`, **HTTP redirects disabled**), and routes outbound connections through a hardened DMZ egress proxy (`smokescreen`-style custom TCP dialer) that blocks RFC 1918 private subnets, loopback, and cloud metadata IPs (`169.254.169.254`) *after* DNS resolution.
- Any non-`2xx` status (note: `410 Gone` immediately disables the endpoint without retrying!) or `> 5s` timeout schedules truncated exponential backoff with jitter across a **72-hour retry schedule** (`15s → 1m → 5m → 30m → 2h → 6h...`); endpoints failing 100% of deliveries continuously for 72 hours are auto-paused with an alert email to the merchant.

### 3. Receiver Fast-Acknowledge Ingress (`< 100 ms`) → Durable Idempotent Inbox
- On the partner's side, the `/webhooks/provider` HTTP handler performs **zero business side effects** synchronously. It executes only three fast steps:
  1. Reads the **exact raw request bytes** (capped at e.g. `256 KB` body limit), verifies the constant-time `HMAC-SHA256` signature, and asserts `|now - t| <= 300 seconds` (blocking replay attacks).
  2. Persists `(event_id, received_at, raw_payload)` into a durable PostgreSQL `webhook_inbox` table (`INSERT ... ON CONFLICT (event_id) DO NOTHING`) or pushes straight to an internal SQS/Kafka queue.
  3. Immediately returns **`202 Accepted`** in `< 50 ms`.
- Background inbox workers then process queued events asynchronously—enforcing `WHERE version < :event_resource_version` optimistic guards (see [Ordering and late events](/architecture/41-ordering-and-late-events)) before mutating local tables.

### 4. Self-Healing Reconciliation Polling API (`GET /v1/events?starting_after=evt_01J9W...`)
- Alongside push webhooks, the producer exposes an indexed, cursor-paginated `/v1/events` endpoint retaining 30 days of immutable events.
- Receivers run a lightweight jittered background poll every **10–15 minutes** advancing from their highest durably processed cursor (and replay immediately on boot after any maintenance outage), guaranteeing **100% eventual completeness** even if their webhook ingress was dark for 48 hours.

## Technology Choices & Critical Parameters

| Integration Pattern | Latency & Idle Overhead | Network / Firewall Direction | Critical Operational Knobs | Exact Failure When Misconfigured |
|---|---|---|---|---|
| **Short-Interval Polling** (`GET /v1/events` every `5–30s`) | Average lag = `interval / 2`; extreme wasted QPS when data rarely changes | **Client → Server outbound only** (works behind NAT, mobile, locked corporate LANs) | Mandatory client jitter (`±20%`), cursor pagination (`starting_after`), `ETag` / `304 Not Modified`, `429` + `Retry-After` | Unjittered `*/1 * * * *` cron jobs across 30,000 clients create a **40× top-of-minute QPS spike** at `:00.000` every minute! |
| **HTTP Long Polling** (`GET /v1/events?wait=25s`) | Sub-100 ms push-like latency; holds 1 open HTTP request per active poller | **Client → Server outbound only** (ideal for CLI tools, on-prem agents behind firewalls) | Server hold timeout **`25s`** (`< 60s` ALB/proxy idle cutoff), instant re-poll with cursor on `200`, jittered backoff on `5xx` | Setting server hold `wait=65s` behind a `60s` AWS ALB idle timeout causes **100% spurious `504 Gateway Timeout` errors** every minute! |
| **Push Webhooks + Cursor Reconciliation** | `50–250 ms` push latency with **zero idle polling waste** + guaranteed gap recovery | Requires **Server → Partner inbound public HTTPS** endpoint with valid CA TLS cert | Producer `timeout = 5s`, `follow_redirects = false`, `max_inflight_per_url = 10`, `HMAC-SHA256` (`±300s` replay window), 72h backoff | `timeout = 30s` on a shared worker pool lets **1 dead partner firewall freeze 100% of outbound workers** for all healthy tenants! |
| **Thin-Notification Webhooks** (`{ event_id, resource_url, version }`) | `100–350 ms` (1 push + 1 callback `GET` by receiver) | Inbound HTTPS push → followed by authenticated outbound `GET` by receiver | Minimal PII-free payload; receiver calls `GET /v1/orders/{id}` using standard OAuth/API key | Eliminates out-of-order stale state overwrites *and* keeps sensitive financial/medical PII out of webhook delivery logs! |

### Designing a Bulletproof Webhook Contract (Headers, Retries & Schema Versioning)

If you are publishing webhooks to external developers, standardize five contract fields from day one (modeled on the Standard Webhooks specification):

1. **Deterministic Headers on Every Attempt**:
   - `Webhook-Id: evt_01J9X8K4M2...` (globally unique immutable event ID; **remains identical across all 15 retry attempts** so receivers deduplicate cleanly!).
   - `Webhook-Timestamp: 1735250000` (Unix epoch seconds of *this specific delivery attempt*, included inside the HMAC signed payload so stolen packets expire in 300 seconds).
   - `Webhook-Signature: v1,<base64_hmac_old> v1,<base64_hmac_new>` (space-delimited versioned HMAC digests over `"{Webhook-Id}.{Webhook-Timestamp}.{raw_body}"` supporting zero-downtime secret rotation).
2. **Pinned API Schema Version Per Endpoint**:
   - Never add breaking payload shape changes to live merchant endpoints! Pin each registered webhook URL to the API version active when it was created (e.g., `2026-10-01`), transforming internal domain events into that endpoint's pinned contract version before signing.
3. **Explicit HTTP Status Semantics for Retry Control**:
   - `200` / `201` / `202` / `204`: **Delivered** — mark complete immediately.
   - `410 Gone`: **Permanent Decommission** — partner intentionally retired the endpoint; disable immediately without wasting 72 hours of retries!
   - `429 Too Many Requests` (with `Retry-After: 60`): **Partner Backpressure** — pause deliveries to this endpoint for 60 seconds and reduce per-endpoint concurrency via AIMD.
   - `400` / `401` / `404` / `500` / `502` / `503` / `504` / Timeout: **Retryable Fault** — partners frequently deploy bad auth configs or broken routes during an incident and fix them 20 minutes later; retry on exponential backoff across the full 72-hour window!

## Capacity & Sizing Math

Let us calculate the exact compute, socket concurrency, and database impact for **80,000 integrated merchants** generating **4,320,000 business events per day** (`50 events/s` average, **`250 events/s` peak afternoon burst**):

### 1. Comparing Pure 5-Second Polling vs Push Webhooks + 15-Minute Reconciliation
- **Naive 5-Second Polling**:
  - Baseline arrival rate 24/7 (even at 03:00 AM with zero parcel movement): `80,000 merchants / 5 s =` **`16,000 req/s`** (`1.382 billion requests/day`!).
  - If 25,000 merchants trigger top-of-minute cron scripts at `XX:00:00`, peak 1-second burst hits **`> 35,000 req/s`**, requiring ~45 API pods + multiple read replicas doing 99.98% empty index scans.
- **Webhook Push + Jittered 15-Minute (`900 s`) Reconciliation Poll**:
  - Steady reconciliation polling load: `80,000 merchants / 900 s =` **`88.9 req/s`** (**180× fewer polling requests!**).

### 2. Outbound Webhook Dispatcher Concurrency Math (Why Slow Partners Dominate Capacity!)
Suppose at peak (`250 fresh events/s` + `50 retries/s` = **`300 deliveries/s`** total):
- **95% of partner endpoints (`285 deliveries/s`)** are healthy and respond `202 Accepted` in **`150 ms` (`0.150 s`)**.
- **5% of partner endpoints (`15 deliveries/s`)** are down or dropping packets behind a broken firewall, hanging until your dispatcher timeout fires.

Apply **Little's Law (`L = λ × W`)** under a strict **`5.0 s` timeout** versus a careless **`30.0 s` timeout**:

| Traffic Cohort | Arrival Rate (`λ`) | Concurrent Sockets (`5.0 s` Timeout) | Concurrent Sockets (`30.0 s` Timeout) | Insight |
|---|---|---|---|---|
| **95% Healthy Partners (`W = 0.15s`)** | 285 / s | `285 × 0.15 =` **`42.8` sockets** | `285 × 0.15 =` **`42.8` sockets** | Fast deliveries barely occupy any workers! |
| **5% Dead/Hung Partners (`W = timeout`)** | 15 / s | `15 × 5.0 =` **`75.0` sockets** (64% of pool) | `15 × 30.0 =` **`450.0` sockets** (**91% of pool!**) | **5% broken endpoints eat 91% of a 30s worker pool!** |
| **Total Fleet Concurrency Needed** | 300 / s | **`118` concurrent sockets** | **`493` concurrent sockets** | Tight `5s` timeouts + async I/O cut worker memory 4×. |

- **Fleet & Storage Provisioning**:
  - **Dispatcher Compute**: **3 stateless Go/Node async pods** (`2 vCPU, 2 GB RAM` each, effortlessly supporting `500` non-blocking outbound sockets/pod) with a Redis/in-memory semaphore capping each `endpoint_id` at `10` concurrent sockets.
  - **30-Day Retained `/v1/events` Store**: `4.32M events/day × 30 days × 1.5 KB (compressed JSON + B-tree index) =` **`194.4 GB`** stored in weekly range-partitioned PostgreSQL tables (dropping week-5 partitions in `O(1)` milliseconds with zero `VACUUM` bloat).

## Failure Modes: What Happens When You Skip This

### 1. Noisy-Neighbor Head-of-Line Queue Starvation
- **Trigger**: All 80,000 merchants share **one single FIFO delivery queue** drained by 150 synchronous worker threads (`timeout = 30s`). At 14:00, one large marketplace receiving 80 events/s experiences an AWS region outage where its load balancer hangs TCP connections silently.
- **Exact Cascade**: Within **1.9 seconds** (`150 threads / 80 events/s`), **all 150 workers** are blocked waiting 30 seconds on that single dead marketplace! Deliveries for the other **79,999 healthy merchants stall completely** behind a growing 100,000-event backlog—turning one customer's downtime into a platform-wide SEV-1 outage for everyone.
- **Architectural Fix**: Enforce **per-endpoint in-flight concurrency caps** (`max_inflight = 10` per `endpoint_id`; excess events for that endpoint park in a delayed per-tenant queue), separate **Tier-0 fresh delivery queues** from **retry backoff queues**, use **shuffle sharding** across worker queues so any noisy tenant touches at most 2 of `N` shards, and trip an **endpoint circuit breaker** (fast-routing straight to delayed retry without burning a socket) after 30 consecutive timeouts.

### 2. Receiver Synchronous Work Triggering Retry Loops & Duplicate Fulfillment
- **Trigger**: A merchant's `/webhooks` endpoint validates your signature and synchronously renders a PDF receipt, charges a secondary fee, and calls an external warehouse SOAP API (`total duration = 6.4 seconds`) before returning `200 OK`.
- **Exact Cascade**: Your dispatcher's `5.0 second` timeout fires at `5.000 s`, closing the client socket and marking the attempt `FAILED_TIMEOUT`—even though the merchant's server kept running for another `1.4 s` and **actually shipped the physical box**! Fifteen seconds later, your dispatcher sends Retry #1 (and Retry #2, #3...), shipping **4 duplicate boxes** because the receiver didn't record `event_id` in an idempotent inbox before side effects!
- **Architectural Fix**: Publish clear receiver SLA docs (`< 5s` hard timeout, target `< 200 ms`): receivers **must write `event_id` to a unique durable inbox table/queue and return `202 Accepted` immediately**, running slow workflows asynchronously with idempotency keys.

### 3. Server-Side Request Forgery (SSRF) & DNS Rebinding via Custom Webhook URLs
- **Trigger**: Your developer portal lets users register any `https://` or `http://` webhook URL, runs a simple regex/DNS check when they click "Save" (`reject if host == localhost or 10.*`), and later dispatches webhooks from pods inside your production VPC.
- **Exact Cascade**: An attacker registers `https://hook.evil-domain.io/ingest`. When they click "Save," `hook.evil-domain.io` resolves to `93.184.216.34` (a normal public IP, `TTL = 1 second`), passing validation! Ten seconds later during live delivery—or via an HTTP `302` redirect—their authoritative DNS server **rebinds** `hook.evil-domain.io` to `169.254.169.254` (cloud IAM metadata service) or `10.0.12.8:8080` (your internal admin service), exfiltrating IAM credentials in webhook delivery response previews!
- **Architectural Fix**: Disable HTTP redirect following (`allow_redirects = false`), enforce TLS `https://` only, place webhook dispatchers in an **isolated egress-only DMZ subnet** with zero VPC routing to internal services, and perform **IP allow/block validation inside the custom TCP socket dialer at connect time** (checking the exact resolved IP right before `connect()` sends `SYN`—defeating DNS rebinding 100%).

### 4. Lost Events from Timestamp-Based Polling Cursors (`?updated_after=T`)
- **Trigger**: A poller queries `GET /v1/events?created_after=2026-12-27T10:00:00.000Z`, sees events up to `10:00:04.500Z`, and sets its next poll cursor to `created_after=10:00:04.500Z`.
- **Exact Cascade**: In PostgreSQL, Transaction A started at `10:00:04.200Z` (stamping `created_at = NOW()` = `10:00:04.200Z`), took 400 ms validating an index, and **committed to disk at `10:00:04.600Z`**—100 ms *after* the poller ran at `10:00:04.500Z`! Because the poller's next query asks for `created_at > 10:00:04.500Z`, Transaction A (`10:00:04.200Z`) is **permanently skipped forever**!
- **Architectural Fix**: Expose polling feeds ordered by a **commit-ordered monotonic sequence cursor** (or gap-safe outbox relay sequence ID `starting_after=evt_...` where sequence numbers are assigned sequentially by the single outbox publisher *after* commit), OR require timestamp pollers to **overlap lookback windows by 10 seconds** (`since = last_ts - 10s`) while deduplicating by `event_id`.

### 5. Self-Inflicted Retry Storm After Receiver Incident Recovery
- **Trigger**: A major partner suffers a 2-hour outage, accumulating **400,000 queued retry webhooks** on your side—all scheduled with a naive rounded retry interval (`+15 minutes` without random jitter). When their cluster comes back online at `16:00`, your retry scheduler flushes all 400,000 queued webhooks simultaneously at `15,000 req/s`.
- **Exact Cascade**: Your recovery blast immediately **DDoSes the partner's freshly booted pods right back offline** into a crash loop!
- **Architectural Fix**: Add **±25% random jitter** to every retry schedule timestamp **and** enforce a **per-endpoint token-bucket delivery rate cap** (e.g., ramping gradually via AIMD: start recovery at `20 req/s`, increase additively on `2xx`, halve immediately on `429`/`503`, and honor partner `Retry-After` headers!).

## 💡 Tips & Tricks

- **Architecture**: Prefer **Thin Webhooks** (`{ "event_id": "evt_882", "type": "payout.updated", "resource_id": "po_441", "version": 5 }`) for regulated financial or healthcare domains; when the receiver fetches authoritative state via `GET /v1/payouts/po_441`, out-of-order deliveries naturally converge to version `5` and zero sensitive PII ever transits unauthenticated webhook logs.
- **Zero-Downtime Secret Rotation**: Format signature headers to carry **multiple versioned HMAC digests simultaneously** (`X-Signature: t=1735250000,v1=<hmac_old>,v1=<hmac_new>`); when a merchant rotates a compromised signing secret, keep signing with both secrets during a 24-hour grace window before expiring the old key.
- **Signature Correctness**: Always compute and verify HMACs against the **exact unparsed raw HTTP request body byte buffer** using constant-time comparison (`crypto.timingSafeEqual` / `hmac.compare_digest`); parsing JSON into a dict/object first and re-stringifying changes whitespace, float formatting, or key order and breaks valid signatures!
- **Developer Experience**: Build a self-service **Webhook Inspector & One-Click Replay** UI storing the last 7 days of delivery attempts (HTTP status, latency, response snippet); letting partner engineers inspect their own `500` errors eliminates 80% of integration support tickets.
- **Client Adaptive Polling**: When a browser or mobile app must poll an async job (`POST /exports` → `202 Accepted` + `Location: /jobs/99`), use **jittered progressive intervals** (`1s → 2s → 4s → 8s → cap 15s`) or switch to [Server-Sent Events](/architecture/32-websockets-vs-server-sent-events) rather than hammering at fixed 500 ms intervals.
- **mTLS for High-Value Financial Partners**: For Tier-1 banking and clearinghouse webhooks, complement HMAC payload signing with **Mutual TLS (mTLS)** client certificates so the partner's edge firewall drops spoofed botnet floods at the TLS handshake before touching application CPU.

## ⚠️ Edge Cases & Gotchas

- **Missing Timestamp in HMAC Enables Eternal Replay Attacks**: Signing `HMAC(secret, raw_body)` *without* prepending the Unix timestamp (`HMAC(secret, timestamp + "." + raw_body)`) and enforcing `|now - timestamp| <= 300s` allows an attacker who intercepts a `"credit_wallet": 100` packet once to replay that exact valid payload+header if `event_id` TTLs ever expire from your dedup store!
- **HTTP `301`/`302` Silent `POST → GET` Body Stripping**: If a partner changes `https://co.com/webhook` to `https://co.com/webhook/` (trailing slash!) and their web server emits a `301 Moved Permanently`, standard HTTP libraries follow `301`/`302` by **converting `POST` into a bodiless `GET`**—causing baffling empty-body signature failures on the partner server! Always disable automatic redirects and report `3xx` clearly in your webhook logs.
- **Response-Body Tar-Pit Attacks Against Webhook Dispatchers**: A malicious or broken partner endpoint can return `200 OK` and then stream **10 GB of infinite random garbage bytes** at 10 KB/s into your dispatcher's HTTP response reader! Always cap the maximum response bytes read from a partner webhook (`io.LimitReader(resp.Body, 16384)` = **16 KB max**) before closing/draining the socket!
- **Synchronized Partner Cron Bursts (`:00` Second Cliff)**: Third-party cron jobs overwhelmingly fire at second `00` of every minute/hour. When issuing API keys or SDK polling helpers, return a deterministic per-tenant jitter hint (`Retry-After` or `X-Recommended-Poll-Offset-Sec`) to flatten top-of-minute spikes evenly across all 60 seconds.
- **Clock Skew Rejecting Valid Webhooks**: Enforcing an overly tight `±10 second` timestamp window breaks legitimate partners whose NTP daemon drifted by 18 seconds (or when an outbound queue blip delayed first-attempt dispatch by 12 seconds after signing). Stamp `Webhook-Timestamp` **at the exact moment of each HTTP dispatch attempt** (not when queued!), and allow a standard **`±300 second` (5-minute)** clock-skew tolerance paired with unique `Webhook-Id` inbox storage.
- **Unbounded Retry Storms Against Dead Startups**: Half of churned developer sandbox accounts leave broken `ngrok` or deleted Heroku URLs registered forever! Auto-disable webhook endpoints that fail continuously for **72 hours** (after sending warning emails at 6h and 24h) so your retry queues don't accumulate millions of zombie jobs over months.

### Key Takeaways for Production Reviews
1. **Combine both patterns**: Push **asynchronous signed webhooks** for low-latency updates, and expose a **commit-ordered cursor `/v1/events` polling API** so partners reconcile missed events cleanly after downtime.
2. **Isolate noisy partners** on the producer side with a **Transactional Outbox**, `5s` strict timeouts, per-endpoint concurrency caps (`<= 10`), separate retry queues, disabled redirects, `16 KB` response-read caps, and a connect-time **SSRF-blocking DMZ egress dialer**.
3. **Fast-acknowledge on the receiver side**: Verify `HMAC(secret, id + "." + ts + "." + raw_bytes)` within `±300s`, persist `event_id` into an idempotent inbox (`202 Accepted` in `< 50 ms`), and guard async state updates with monotonic `resource_version` checks.
4. **Prevent recovery retry storms**: Add `±25%` random jitter to every retry schedule and ramp recovered endpoints gradually via AIMD rate limiters while honoring `410 Gone` and `429 Retry-After` responses.
5. **Pin webhook payload schemas per registered endpoint** and support dual-key HMAC headers so partners can rotate compromised secrets and upgrade API versions with zero downtime.

### Quick Comparison Summary: Choosing the Right Cross-Boundary Mechanism
- **External SaaS → Partner Backend (Public HTTPS Available)**: Asynchronous Signed Webhooks + 15-minute Jittered Cursor Reconciliation Poll.
- **External SaaS → On-Premise Agent / CLI Behind Outbound-Only NAT Firewall**: HTTP Long Polling (`wait=25s`) or [Server-Sent Events](/architecture/32-websockets-vs-server-sent-events) with `Last-Event-ID`.
- **Browser / Mobile App Waiting on Short Async Export Job (`5–90s`)**: SSE stream over HTTP/2, or progressive jittered backoff polling (`1s → 2s → 4s → 8s → 15s`) with `ETag`.

## 🧠 Spot the Architecture Flaw

A B2B invoicing platform delivers payment notifications to **20,000 customer endpoints** using this pipeline:
1. Inside `POST /v1/payments/capture`, right after `db.commit()` succeeds in PostgreSQL, the API pod calls `redis.lpush("webhooks:global", job_json)`.
2. A pool of **60 Python worker threads** pops from `webhooks:global` and calls `requests.post(url, json=event, timeout=30, allow_redirects=True)`.
3. In the public docs, customers are instructed to verify webhooks with `hmac.new(secret, json.dumps(req.json).encode(), sha256).hexdigest() == req.headers['X-Sig']`, and then execute `UPDATE invoices SET status = :event_status WHERE id = :invoice_id`.

Identify **four severe production bugs** spanning data loss, multi-tenant availability, cloud security, and state corruption—and explain how to fix each one.

<details>
<summary>Check your reasoning</summary>

1. **Silent Lost Webhooks on Crash/Blip (Dual-Write Without Outbox)**: Calling `redis.lpush` *after* `db.commit()` loses the payment webhook permanently whenever the pod crashes, deploys, or encounters a transient Redis timeout in the millisecond gap between commit and `LPUSH`. **Fix**: Insert the webhook event into a PostgreSQL **Transactional Outbox** table inside the *same* `db.commit()` transaction, and relay asynchronously.
2. **Total Fleet Starvation + Cloud SSRF Takeover (`60 threads × 30s timeout` + `allow_redirects=True`)**: With a single shared FIFO list, 60 threads, and a `30s` timeout, **one single customer** receiving `2 payments/s` whose firewall drops packets ties up **all 60 threads within 30 seconds**, freezing webhooks for all 19,999 healthy customers! Worse, `allow_redirects=True` without a connect-time IP-filtering egress dialer lets any malicious customer endpoint respond `307 Temporary Redirect → http://169.254.169.254/latest/meta-data/iam/security-credentials/`, stealing AWS IAM keys via **SSRF**! **Fix**: Enforce `5s` total timeout, `allow_redirects=False`, per-endpoint concurrency caps (`<= 10`) + separate retry queues, and an SSRF-blocking DMZ egress dialer.
3. **Broken & Replayable HMAC Verification**: Re-serializing parsed `json.dumps(req.json)` alters whitespace and key ordering relative to wire bytes (failing legitimate signatures), uses timing-vulnerable `==` instead of `hmac.compare_digest`, and signs no timestamp—allowing eternal replay! **Fix**: Sign `timestamp + "." + raw_body_bytes`, verify in constant time, and reject `|now - t| > 300s`.
4. **Out-of-Order Retry Overwrites & Duplicate Side Effects**: Blindly running `SET status = :event_status` without an idempotent `webhook_inbox(event_id)` table and a `WHERE version < :incoming_version` guard allows a delayed retry of `invoice.pending` (`v1`) to overwrite `invoice.paid` (`v2`) backwards! **Fix**: Fast-insert `event_id` into a durable inbox (`202 Accepted`), apply updates guarded by `version`, and expose a cursor-paginated `/v1/events` reconciliation endpoint.

</details>
