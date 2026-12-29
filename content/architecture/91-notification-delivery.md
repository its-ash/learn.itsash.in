---
title: "Notification delivery"
description: "Control duplicate sends and provider outages."
section: "Design challenges"
tags: ["design challenges", "event", "preference check", "channel queue", "provider"]
---

# Notification delivery

Imagine an airline operating 4,000 daily flights during a winter storm, while simultaneously sending 20 million promotional fare alerts. A gate change occurs 18 minutes before boarding, triggering urgent SMS and push notifications to 180 passengers—right as a marketing blast dumps 10 million emails into the pipeline, an upstream SMS aggregator experiences a regional timeout after silently accepting messages, and dozens of annoyed travelers tap "Unsubscribe from SMS" while their delayed notifications are still sitting in a worker backlog.

A naive setup pushes every notification into a single shared queue and calls SendGrid, Twilio, or Apple Push Notification service (APNs) directly from a background worker with blind automatic retries. Within minutes, bulk promotional traffic starves urgent gate-change alerts, network timeouts trigger retry loops that text passengers five duplicate messages at 2:00 AM, and late queue drains violate opt-out laws by texting users twenty minutes after they unsubscribed.

A Principal Architect designs notification delivery around **strict lane isolation, just-in-time consent re-verification, two-phase provider state tracking, and deterministic idempotency keys**. You never trust a consent check performed at enqueue time, you never mix transactional and bulk workloads in the same broker topic or worker pool, and you treat "provider socket timeout" as an *unknown delivery state* requiring reconciliation—not a blind resend.

### Design Challenge Brief

Design a multi-channel notification platform supporting transactional and marketing messages across Email, Push (APNs/FCM), and SMS:
- **Peak load**: 50,000 urgent transactional events/s (OTP codes, fraud alerts, flight changes) alongside 25 million bulk marketing reminders scheduled within a 15-minute window.
- **Hard constraints**: A user can opt out while a reminder is queued; an external SMS/email provider can time out *after* accepting a payload; urgent OTPs must dispatch within 2 seconds at p99 regardless of marketing backlog.
- **Architectural task**: Sketch the request path, identify the authoritative owner of each write, estimate peak demand across queues and storage, choose one synchronous dependency to remove from the critical path, and explain how you detect provider brownouts, limit blast radius, and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Identify the recipient and business event.|Check channel consent again immediately before sending.|Reserve separate capacity for urgent and bulk messages.|Record provider acceptance separately from final delivery." actions="Check,Enqueue,Send,Skip" fork="2" branch="Suppressed" reason="Respect opt-out" steps="Event/Preference check/Channel queue/Provider"}
::

::scale-bars{title="Peak dispatch load vs provider ceilings: deliveries/s" bars="Combined peak dispatch,97,77777 deliveries-s|Push worker in-flight,84,1350 requests|Email worker in-flight,84,3360 requests|SMS vendor short-code cap,31,2500 MPS ceiling"}
::

Create an immutable notification intent per `(business_event_id, recipient_id, channel)`. Route urgent and bulk intents into physically isolated Kafka topics and worker pools. Re-verify current user consent from a low-latency cache/replica immediately before external dispatch, stamp a deterministic idempotency key on the provider request, and record `ACCEPTED` separately from webhook-confirmed `DELIVERED`. Drop expired intents whose `expires_at` deadline has passed before dispatch.

**Dependency removed from critical path** · Remove synchronous third-party provider HTTP calls and template rendering from the upstream business transaction via a transactional outbox feeding Kafka, ensuring checkout or flight-ops services never stall when Twilio or SES slows down.

### Reference Architecture Trade-Offs & Design Rationale
- **Write Ownership**: Upstream domain services own the business event (`outbox_events`); the Intent Router owns `intent_id` creation; Dispatch Workers own lease transitions (`DISPATCHING → ACCEPTED / DISPATCH_UNKNOWN`); Webhook Consumers own terminal delivery (`DELIVERED / PERMANENT_BOUNCE`) and global suppression list updates.
- **Why Not Direct Multi-Vendor Broadcast?**: Sending simultaneously to two SMS aggregators guarantees double delivery; instead, route by sticky carrier/country weights (`80%` Vendor A, `20%` Vendor B warm active-active so Vendor B's carrier connections and throughput quotas never go cold!) and shift weights automatically when per-carrier 60s DLR yield drops.
- **Why Redis `noeviction` + DB Fallback for Consent?**: Opt-out state is a legal invariant, not a best-effort performance cache. Isolating consent keys from general application caches guarantees a promotional burst can never evict an unsubscribe record.

</details>

### Quick Thought Experiment: The Midnight Timeout Dilemma

Your SMS worker sends a fraud-alert text to Twilio with a `4,000 ms` HTTP timeout. At `4,001 ms`, the socket times out with no HTTP response. Should your error handler immediately fail over and resend the text via your backup SMS provider (Infobip)?

<details>
<summary>Check your reasoning</summary>

**No—not immediately!** An HTTP read timeout *after* the TCP request payload flushed to the vendor socket means the vendor very likely accepted the message and handed it to the mobile carrier right before their HTTP response stalled. Immediately resending via a second vendor bypasses any first-vendor `Idempotency-Key`, delivering duplicate texts (and if applied to bulk reminders, doubling your SMS bill and triggering carrier spam blocks). Instead, mark the intent `DISPATCH_UNKNOWN`, await an incoming DLR webhook or query Vendor A's message-status endpoint by your client correlation reference after a short grace window (`15–30s` for urgent alerts, `90s` for reminders), and only fail over to Vendor B once Vendor A confirms `"not found"` or `"undelivered"`.

</details>

## Production Topology & Component Wiring

### 1. Upstream Services & Transactional Outbox
Order, Auth, and Flight services never call notification APIs synchronously on critical database transactions. Instead, they commit business state and an `outbox_events` row in the same local PostgreSQL transaction. Debezium CDC (or a polling publisher) tails the WAL and publishes events to **Apache Kafka** with `acks=all`.

### 2. Ingestion & Intent Router Fleet
Stateless Go/Rust router pods consume raw domain events, expand multi-channel fan-out rules (e.g., Fraud Alert → Push + SMS + Email), compute a deterministic `intent_id = SHA256(event_id + user_id + channel)`, and write the initial `CREATED` state to a partitioned **PostgreSQL** (via **PgBouncer** transaction pooling) or **ScyllaDB** `notification_ledger` table using a unique constraint on `intent_id` to deduplicate upstream replays.

### 3. Priority-Isolated Kafka Topics
The router publishes dispatch jobs into physically separate topics segmented by **channel AND priority tier**:
- `notif.sms.p0_critical` (OTPs, fraud alerts — `< 2s` dispatch SLA)
- `notif.sms.p1_transactional` (gate changes, shipping receipts — `< 30s` SLA)
- `notif.sms.p2_marketing` (promos, digests — scheduled token-bucket drain)

Mirrored lanes run independently across `.push` and `.email` so a 25-million marketing surge cannot delay a single P0 partition offset.

### 4. Preference & Rate-Limit Cache (Redis Cluster)
A 6-node **Redis** cluster (3 primaries, 3 replicas) caches user channel opt-outs (`pref:{user_id}` bitmask/hash) invalidated via CDC whenever a user updates preferences, plus per-user frequency-cap counters (`freq:{user_id}:{channel}:24h`) and per-provider token buckets (`quota:twilio:us`).

### 5. Channel Dispatch Worker Pools
Dedicated Kubernetes deployments per `(channel, priority)` pull from Kafka, check `now() > expires_at` (dropping stale OTPs or obsolete reminders), re-verify `pref:{user_id}` in Redis **immediately prior to the outbound socket call**, claim dispatch ownership via an atomic ledger transition (`CREATED → DISPATCHING` with a short lease), render localized templates, and call external providers over persistent HTTP/2 or TLS connection pools (`APNs`, `FCM`, `AWS SES`, `Twilio`, `Infobip`).

### 6. Webhook Ingress & Reconciliation Loop
An edge **Envoy** proxy terminates provider delivery receipts (DLRs), bounces, and spam complaints, validates HMAC signatures, and writes raw receipts directly to a `notif.webhooks` Kafka topic. Consumers update the ledger (`ACCEPTED → DELIVERED` or `PERMANENT_BOUNCE`) and automatically write hard bounces/STOP replies back to the authoritative User Preference PostgreSQL primary.

| State Transition | Authoritative Writer | Meaning & Retry Policy |
| :--- | :--- | :--- |
| `CREATED` | Intent Router | Deduplicated notification intent persisted; safe to enqueue. |
| `SUPPRESSED` | Dispatch Worker | Dropped pre-send due to opt-out, quiet hours, frequency cap, or `now() > expires_at`. |
| `DISPATCHING` | Dispatch Worker | Worker holds a 30s lease prior to opening external provider request. |
| `ACCEPTED` | Dispatch Worker | Provider returned `2xx` + `provider_message_id`; handed off to carrier/MTA. |
| `DISPATCH_UNKNOWN` | Dispatch Worker | Socket timed out post-write; held 90s for DLR webhook or status-API reconciliation. |
| `DELIVERED` | Webhook Consumer | Carrier/ISP confirmed final handset or mailbox receipt via signed DLR webhook. |
| `PERMANENT_BOUNCE` | Webhook / Worker | Hard `550` / `410 Gone` / `21610 STOP`; zero retries, triggers global suppression write. |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Event & Channel Queues** | Apache Kafka (3+ brokers, NVMe) | `acks=all`, `min.insync.replicas=2`, 32 partitions for P0 topics, 128 partitions for P2 bulk; `max.poll.interval.ms=120000` | Single shared topic causes head-of-line blocking: 25M marketing records stall OTPs for 40+ minutes. |
| **Notification Ledger** | ScyllaDB (or daily-partitioned PostgreSQL + PgBouncer) | ScyllaDB `LOCAL_QUORUM`, `TimeWindowCompactionStrategy` (30-day TTL); if Postgres: PgBouncer `pool_mode=transaction`, `default_pool_size=80`, `max_connections=300` | Unpartitioned Postgres table hits B-tree index bloat and autovacuum lock contention past 500M rows/month. |
| **Consent & Quota Store** | Redis 7 Cluster | `maxmemory-policy=noeviction` for opt-out/suppression cluster (or `volatile-lru` strictly on rate-limit keys); `repl-backlog-size=256mb`; AOF `everysec` | Using `allkeys-lru` on a shared Redis instance evicts opt-out flags under traffic spikes, causing illegal sends to unsubscribed users. |
| **Provider HTTP/2 Egress** | Envoy Egress / Dedicated Go Workers | `connect_timeout=1500ms`, `request_timeout=4000ms`, max 256 concurrent streams per APNs HTTP/2 connection, circuit breaker `max_pending_requests=1024` | Unbounded outbound sockets exhaust ephemeral NAT ports (`65,535` per egress IP), dropping all outbound provider TLS handshakes. |
| **Provider Failover Router** | Weighted Multi-Vendor Adapter (Twilio + Infobip; SES + Postmark) | Sliding-window error threshold: trip at `>15%` 5xx/timeouts over 30s (`minimum_requests=100`), half-open probe every 10s at `5%` traffic | Hair-trigger failover on 2 timeouts flaps 100% of SMS volume to secondary vendor before its carrier short-code throughput warms up. |

## Capacity & Sizing Math

Let's size for **50,000 P0/P1 transactional intents/s peak** plus a **25 million P2 bulk reminder campaign delivered within a 15-minute (900-second) SLA**:

### 1. Sustained Dispatch Throughput & Vendor MPS Limits
- Bulk rate required: `25,000,000 / 900 s = 27,778 deliveries/s`.
- Combined peak dispatch rate across all channels: `50,000 + 27,778 = 77,778 deliveries/s` (~`45,000 Push/s`, ~`28,000 Email/s`, ~`5,000 SMS/s`).
- **Carrier Short-Code Bottleneck**: If a single SMS provider contract caps throughput at `2,500 MPS` (messages per second), sending 3 million SMS reminders takes `3,000,000 / 2,500 = 1,200 s` (`20 minutes`)—breaching a 15-minute window unless traffic splits across two Tier-1 aggregators (`2,500 MPS` each) or pre-throttles bulk at admission.

### 2. Worker Concurrency (Little's Law: `Concurrency = Throughput × Latency`)
- **Push (APNs/FCM over HTTP/2)**: `45,000 req/s × 0.030 s avg RTT = 1,350 in-flight requests`. At `200` concurrent streams per HTTP/2 connection, workers need just `7` warm sockets per AZ—easily handled by `12` worker pods (2 vCPU each).
- **Email (SES HTTP API)**: `28,000 req/s × 0.120 s avg RTT = 3,360 in-flight requests`. With `150` async tasks per pod and `1.5×` headroom → `35` Email worker pods.
- **SMS (Twilio/Infobip REST)**: `5,000 req/s × 0.250 s avg RTT = 1,250 in-flight requests`. With `2×` timeout-absorption headroom → `25` SMS worker pods split across isolated P0 and P2 deployments.

### 3. Redis Preference & Frequency-Cap RAM Sizing
- **Preference & Quiet-Hours Dataset**: `50,000,000` active users × (`48-byte` key/hash payload for opt-out bitmask + quiet-hours timezone + `72-byte` Redis `dictEntry`/jemalloc metadata overhead) = `120 bytes/user × 50M = 6.0 GB` raw.
- **24-Hour Rolling Frequency Counters**: `20,000,000` daily contacted users × `110 bytes` (key + TTL pointer + jemalloc) = `2.2 GB`.
- **Total Provisioned Cluster RAM**: `8.2 GB` raw × `1.35` allocator fragmentation × `2.0` (Copy-on-Write `BGSAVE` fork + AZ failover headroom) = `22.1 GB` → deploy **3 shards × 16 GB primaries (`48 GB` primary RAM + `3 × 16 GB` replicas)**.

### 4. Notification Ledger & Kafka Retention Sizing
- **Kafka Buffer Capacity**: Buffering a 25M bulk campaign (`~600 bytes/msg` compact Protobuf) across 128 partitions takes `25,000,000 × 600 B = 15 GB` (`× 3` replication = `45 GB` broker NVMe—trivial for 3 NVMe brokers, draining in `< 15 minutes`).
- **ScyllaDB Ledger Growth**: `300 million` notifications/day × `450 bytes` per record (IDs, timestamps, status transitions, provider SID, error code) = `135 GB/day` raw → with `RF=3` and `1.25×` compaction overhead = `506 GB/day`, or **~15.2 TB for a 30-day hot retention window** before archiving cold summaries to S3 Parquet.

| Resource Pool | Sizing Driver | Raw Requirement | Provisioned Production Footprint |
| :--- | :--- | :--- | :--- |
| **Redis Consent Cluster** | `50M` prefs + `20M` daily caps + `72 B/key` overhead | `8.2 GB` raw | `3 × 16 GB` Primaries + `3 × 16 GB` Replicas (`noeviction`) |
| **Push / Email / SMS Workers** | `77.8k msg/s` × channel RTT (`30–250 ms`) | `5,960` total in-flight | `72` stateless pods across isolated `(channel, priority)` pools |
| **Kafka Dispatch Brokers** | `77.8k msg/s` (`~47 MB/s` ingress, `RF=3`) | `141 MB/s` disk write | `6` brokers (`i4i.2xlarge` NVMe), 72-hour retention |
| **ScyllaDB Status Ledger** | `300M rows/day × 450 B × RF=3 × 30 days` | `12.15 TB` replicated | `9` nodes × `3.84 TB` NVMe (`34.5 TB` raw, `TWCS` TTL) |

## Failure Modes: What Happens When You Skip This

### 1. Provider Post-Accept Timeout → Midnight SMS Storm
- **Trigger**: Twilio accepts an HTTP `POST /Messages`, hands the SMS to the carrier, and stalls for 4.5 seconds before returning `201 Created`. Your worker times out at `4,000 ms`.
- **Exact Cascade**: A naive worker treats socket timeout as "not sent" and retries 5 times with short backoff. Because no `Idempotency-Key` was passed (or the vendor endpoint lacks native POST idempotency), the recipient receives 6 identical texts. Multiply by 200,000 queued reminders during a carrier brownout and you burn $15,000 in SMS fees and trigger mass carrier spam blocking.
- **Architectural Fix**: Stamp vendor-supported idempotency headers (`Idempotency-Key: intent_id`) wherever supported. Where unsupported, move timed-out dispatches to state `DISPATCH_UNKNOWN`, hold retries for a 90-second reconciliation window awaiting incoming DLR webhooks or query the provider's `GET /Messages?DateSent=...` status API by client reference tag before allowing a secondary vendor retry.

### 2. Enqueue-Time Consent Check → Regulatory Opt-Out Violation
- **Trigger**: Marketing enqueues 10 million promos at 09:00 AM after filtering out unsubscribed users at SQL query time. Queue drain takes 18 minutes. At 09:04 AM, a user replies `STOP` to an earlier SMS.
- **Exact Cascade**: Because consent was baked into the queued payload at 09:00 AM, the worker at 09:14 AM blindly sends another promotional SMS 10 minutes after the `STOP` confirmation—violating TCPA/GDPR rules and risking statutory fines or carrier short-code suspension.
- **Architectural Fix**: Treat enqueue-time filtering purely as a bandwidth optimization. Mandate a **just-in-time hard check** against the Redis suppression/preference store inside the worker `<50 ms` before opening the provider request, and process inbound `STOP`/unsubscribe webhooks on the P0 critical queue so suppression caches update within 1 second.

### 3. Cross-Channel Automatic Fallback on Timeout → Cost & Consent Explosion
- **Trigger**: APNs push gateway returns elevated latency; an engineer configures automatic instant fallback (`if push times out → send SMS`).
- **Exact Cascade**: Push notifications actually arrived on user phones 3 seconds late, *and* 500,000 free push alerts suddenly convert into 500,000 billable SMS messages—saturating your 2,500 MPS SMS carrier quota, starving genuine 2FA login codes, and texting users who consented to app push but never consented to SMS.
- **Architectural Fix**: Never fall back across channels on ambiguous timeouts. Only permit cross-channel fallback when (a) the business template explicitly authorizes fallback (e.g., high-value fraud alert), (b) the primary channel returns a definitive terminal failure (`UnregisteredDevice` / `410 Gone`) or misses a confirmed delivery receipt past a strict SLA window, and (c) SMS consent is independently verified.

### 4. Retry Queue Poisoning on Permanent Bounces → IP & Domain Blacklisting
- **Trigger**: A batch import contains 8% invalid or recycled email addresses. Workers retry `550 5.1.1 User Unknown` responses alongside `421` transient throttling errors.
- **Exact Cascade**: Repeatedly hitting Gmail and Yahoo MX servers with hard-bouncing recipients pushes your domain bounce rate past `3–5%`, causing ESPs (AWS SES) to pause your entire sending account—taking down password resets for the whole company.
- **Architectural Fix**: Classify provider error codes strictly into **Transient** (`429`, `503`, `421` → exponential backoff + jitter within `expires_at`) vs **Permanent** (`550`, APNs `410 Unregistered`, SMS `21610 Unsubscribed` → zero retries, write immediately to global `suppression_list`), and isolate marketing vs transactional sending across separate subdomains and dedicated sending IPs (`mail.promo.example.com` vs `mail.auth.example.com`).

### Operational Health, Brownout Detection & Recovery Verification
- **Detecting Silent Provider Brownouts**: Track **DLR Delivery Confirmation Lag** (`time(DELIVERED) - time(ACCEPTED)`) per carrier (`AT&T`, `Verizon`, `Vodafone`) alongside HTTP `2xx` rates. Aggregators frequently return HTTP `202 Accepted` in `80 ms` while an upstream SS7/SMPP carrier link is blackholing messages! Trip automated vendor failover if confirmed 60-second DLR yield drops below `65%` on P0 OTP traffic.
- **Verifying Recovery**: Probe the degraded vendor via canary synthetic phone/inbox heartbeats (`5%` half-open traffic) and confirm end-to-end handset receipt latency returns `< 5 seconds` for 3 consecutive minutes before ramping P0/P1 weights back to `100%`.

## 💡 Tips & Tricks

- **Operations**: Stamp an explicit `expires_at` wall-clock timestamp on every notification intent at creation (`+5 min` for 2FA OTPs, `+2 hours` for gate changes, `+12 hours` for daily digests). If a 3-hour provider outage recovers, workers discard expired OTPs in microseconds instead of flooding users with useless stale codes.
- **Deliverability**: Segregate sending reputation completely—never share an AWS SES IP pool, subdomain, or SMS short code/sender ID between marketing campaigns and password-reset OTPs.
- **Sizing**: Pre-shape bulk campaigns at the scheduler using a token bucket set to `70%` of your contracted provider MPS limit, leaving `30%` instant headroom for unscheduled transactional spikes without complex mid-flight preemption.
- **Latency**: Maintain long-lived HTTP/2 connections to APNs and FCM; opening a new TLS + client-certificate handshake per push notification drops worker throughput by 20× and triggers Apple connection-rate throttling.
- **Cost**: Deduplicate and coalesce chatty upstream events using a short hold-down window for non-urgent updates (e.g., 15 rapid comment replies in 60 seconds collapse into a single `"Alex and 14 others replied"` push notification).

## ⚠️ Edge Cases & Gotchas

- **Quiet-Hours Timezone Drift**: Scheduling `"9:00 AM local time"` using a user's billing address timezone fails when they travel across continents; prefer last-known device timezone with a fallback to profile locale, and re-evaluate quiet hours at dispatch time when delayed queues spill past 9:00 PM.
- **Recycled Phone Numbers**: Carriers reassign disconnected mobile numbers after 45–90 days. Sending banking alerts to a recycled number leaks PII unless you subscribe to carrier number-deactivation feeds and invalidate SMS bindings on SIM/number-change signals.
- **Unicode SMS Segment Tripling**: A single emoji or smart curly quote (`’`) switches SMS encoding from GSM-7 (`160 chars/segment`) to UCS-2 (`70 chars/segment`), silently tripling carrier segment costs and 3×-ing your effective MPS quota consumption. Sanitize smart punctuation in templates automatically.
- **Ghost Retries Across Worker Rebalance**: If a Kafka consumer takes 140 seconds struggling through degraded provider timeouts when `max.poll.interval.ms=120000`, the broker revokes its partition and assigns the same batch to another pod while the first pod is still mid-loop—causing parallel duplicate sends unless each worker atomically claims a ledger row lease (`status='DISPATCHING', lease_until=...`) before calling the provider.
- **Device Token Churn**: Users with 4 devices (iPhone, iPad, old phone, web browser) accumulate dead push tokens; always fan out per active `device_id` at the worker layer and purge tokens immediately upon receiving HTTP `410 Gone` from APNs/FCM.

## 🧠 Spot the Architecture Flaw

A fintech startup processes **1,500 login OTPs/s** and runs a nightly **6:00 PM portfolio summary SMS** to **1.8 million opted-in users**. Both flows publish to a single Kafka topic `sms-outbound` (24 partitions) consumed by 24 Node.js pods calling a single SMS aggregator capped at **2,000 MPS**. Worker HTTP timeout is set to `2,000 ms` with `3` immediate retries on timeout, and user opt-out flags are cached in a shared 4 GB Redis instance configured with `maxmemory-policy=allkeys-lru` alongside 12 GB of product catalog cache.

At 6:00 PM sharp, what exact chain of failures unfolds, and what three changes fix it?

<details>
<summary>Check your reasoning</summary>

**The Exact Failure Cascade**:
1. **Queue Starvation (15+ minute OTP outage)**: Dumping `1,800,000` portfolio SMS jobs into the single `sms-outbound` topic behind a `2,000 MPS` cap (while `1,500/s` OTPs are also arriving, totaling `3,500/s` demand against `2,000/s` capacity) creates an instant `900+ second` (15+ minute) FIFO backlog across all 24 partitions. Login OTPs expire after 5 minutes, locking every customer out of the app.
2. **Timeout Retry Amplification**: Pushing 24 workers unrestricted against a `2,000 MPS` aggregator triggers vendor `429` throttling and queuing latency `>2,000 ms`. The 3 immediate retries multiply outbound traffic `4×` (to `14,000 req/s`), causing duplicate SMS charges and prolonged rate-limit lockouts.
3. **Opt-Out Cache Eviction**: Because `allkeys-lru` shares 4 GB RAM with a 12 GB product catalog working set, Redis evicts opt-out keys, causing workers to fail open (or slam the primary DB) and text users who opted out.

**The Three Architectural Fixes**:
1. **Split Kafka topics & worker pools by priority** (`sms.p0_otp` vs `sms.p2_digest`) and throttle `sms.p2_digest` workers via a Redis token bucket capped at `400 MPS` (draining the 1.8M digest cleanly over 75 minutes while leaving `1,600 MPS` guaranteed headroom for instant OTPs), plus drop any OTP with `now() > expires_at`.
2. **Isolate preference/suppression data** onto a dedicated Redis cluster with `maxmemory-policy=noeviction` (backed by DB fallback if a key is uncached—never fail open on missing cache state).
3. **Replace blind timeout retries** with vendor `Idempotency-Key` headers, client-side rate limiting *before* socket dispatch, exponential backoff with jitter on `429/503`, and `DISPATCH_UNKNOWN` DLR reconciliation on post-send socket timeouts.

</details>

**Related lesson** · [Distributed databases](/architecture/26-distributed-databases)
