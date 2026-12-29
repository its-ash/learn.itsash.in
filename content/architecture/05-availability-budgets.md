---
title: "Availability budgets"
description: "Turn a reliability goal into an operational limit."
section: "Foundations"
tags: ["foundations", "attempt", "result", "good event count", "budget"]
---

# Availability budgets

💡 **In plain English**: “Five nines” doesn't mean “we want to be reliable.” It's a strict arithmetic contract: if you promise four nines (99.99%) on 20 million monthly requests, you're allowed to fail exactly 2,000 requests per month — that's a single 40-second outage at 50 RPS. Error budgets are how you turn a reliability buzzword into a real release gate.

During an annual planning meeting, an executive writes **"Platform Reliability Target: 99.999% (Five Nines)"** on the slide deck—for a product running inside a single cloud region, deploying uncanaried releases twice a day, relying on manual DBA pager intervention for database failovers, and calling three synchronous third-party APIs that each promise only `99.9%`.

Two weeks later, two incidents occur:
- **Incident A**: A **6-minute** search outage at 12:05 PM during a flagship product launch drops **36,000 customer searches**.
- **Incident B**: A **40-minute** search outage at 3:20 AM Tuesday drops **240 automated health/night-owl searches**.

Under naive "minutes of uptime" reporting, Incident B looks nearly **7× worse** than Incident A (`40 min` vs `6 min`). In real customer pain and lost revenue, Incident A was **150× worse**!

Beginners treat "nines" as aspirational slogans and measure uptime by pinging `/healthz` once every 60 seconds—a vanity metric that reports `100% UP` while 30% of live customer checkouts fail under load. A Principal Architect defines a precise **request-based Service Level Indicator (SLI)**, verifies that downstream serial/parallel topology math actually supports the **Service Level Objective (SLO)**, and enforces the **Error Budget (`1 - SLO`)** through **Multi-Window, Multi-Burn-Rate (MWMBR)** alerting and automated release governance.

### Quick Prediction: Does 99.9% Always Mean 43.2 Minutes per Month?

Check this foundational distinction before inspecting the pipeline: **A search API promises `99.9%` availability over a 30-day rolling window (`43,200 minutes`, `10,000,000` eligible requests). Does the team always get 43.2 minutes of downtime before breaching their SLO?**

<details>
<summary>Check your reasoning</summary>

**No!** `43.2 minutes` (`43m 12s`) only applies to a **time-based SLI** (or perfectly flat 24/7 uniform traffic).

Under a **request-based SLI** (`good_requests ÷ eligible_requests ≥ 99.9%`), your budget is **`10,000` failed requests** across 30 days. If a noon flash sale drives **`1,000 RPS`**, a **10-second total outage** fails `10,000` requests—consuming **100% of your entire monthly error budget in 10 seconds**, not 43.2 minutes!

</details>

::request-flow{notes="Count one eligible operation under a documented rule.|Mark success only if the result meets the user promise.|Divide good events by all eligible events in the same window.|Subtract observed failures from the allowed failure count." actions="Observe,Count,Compare,Fail" fork="2" branch="Failed events" reason="Count failures separately" steps="Attempt/Result/Good event count/Budget"}
::

::mask-matrix{title="Downtime budget per month by availability target" columns="99.9, 99.99, 99.999" rows="Allowed downtime,warn;43.2 min,good;4.3 min,good;25.9 s"}

## Production Topology & Component Wiring

An availability budget only reflects reality when measurement occurs at the outermost edge and every lower-tier dependency is isolated from the critical user path:

1. **Edge L7 Telemetry & Black-Box Synthetic Probes (Cloudflare / Envoy + Multi-Region Synthetics)**
   Never compute your primary SLI inside application pod logs—when pods OOM-crash or Kubernetes networking misroutes traffic, pods log **zero requests and zero errors** while users stare at Cloudflare/NGINX `502 Bad Gateway` screens! Envoy access logs at the ingress edge classify every **eligible request** (`total_requests` minus malformed client `400/401/403/404` and blocked abusive bot `429`s) as a **good event** *only* when `status < 500` **AND** `response_latency ≤ threshold` (for example, `400 ms` for search). Simultaneously, external synthetic probes run `10 req/min` from 3 outside regions to catch DNS, BGP, or TLS-certificate blackholes that never even reach Envoy.
2. **Hard Critical Path vs Degradable Soft Dependencies (Stateless App + Circuit Breakers)**
   Every synchronous network call placed **in series** on a request path multiplies total failure probability. To sustain `99.95%` on checkout, only strictly mandatory state (local public-key JWT verification, Primary DB reservation, Payment capture) runs synchronously. Soft enhancements (Personalized cross-sells, Loyalty point badges, Fraud ML enrichment when a rule fallback exists) sit behind **Envoy / Resilience4j circuit breakers** (`120 ms` timeout → clean default fallback).
3. **Asynchronous Decoupling via Transactional Outbox (PostgreSQL Outbox → Kafka → Workers)**
   External vendors with lower availability (`99.5%` SMS gateways, `99.8%` email receipts, merchant ERP webhooks) are **never** called synchronously during a user click. The API commits an outbox row inside the same local ACID transaction and returns `200 OK` immediately; background workers retry vendor outages over minutes without burning a single point of user-facing SLO!
4. **Multi-AZ Redundancy & Consensus Failover (3-AZ Stateless Pods + Patroni/etcd Sync Standby)**
   Stateless pods spread evenly across 3 Availability Zones (`maxSkew: 1`) with N+1 zone capacity, while PostgreSQL replicates synchronously to at least 1 cross-AZ standby (`synchronous_commit = on`) with automated Patroni leader promotion (`< 20 seconds` total failover without waiting for a human pager wake-up).
5. **MWMBR Burn-Rate Engine & Rollout Gate (Prometheus + Alertmanager + Argo Rollouts)**
   Prometheus recording rules evaluate rolling fast-burn (`5m`/`1h`) and slow-burn (`30m`/`6h`, `6h`/`3d`) windows, automatically halting and rolling back canary deployments in Argo Rollouts whenever error-budget consumption crosses threshold.

## Technology Choices & Critical Parameters

Operationalizing an SLO requires concrete metric definitions, burn-rate thresholds, and automated blast-radius brakes:

| Reliability Mechanism | Role in Error Budget Protection | Critical Operational Parameters | What Breaks If Misconfigured |
|---|---|---|---|
| **Edge Request SLI (Envoy / Prometheus)** | Measures true user-perceived success & speed | Good event = `code !~ "5.."` **AND** `le="0.4"` (`≤ 400ms`); exclude `400,401,403,404` | Omitting a latency cutoff counts `25-second` hung pages as "100% available," blinding SREs to severe database brownouts. |
| **Google SRE MWMBR Alerting** | Pages only on budget-threatening burn; resets fast | **Page Critical**: `14.4×` burn in `1h` AND `5m` (`2%` budget/hr); **Page High**: `6×` in `6h` AND `30m` (`5%`/6hr); **Ticket**: `3×` in `24h` | Alerting on `5xx > 0.1% over 1m` fires dozens of false 3:00 AM pages on 10-second blips, causing on-call burnout. |
| **Automated Canary Gate (Argo Rollouts)** | Bounds bad-release blast radius to `1–5%` of traffic | Steps: `2% (3m) → 10% (5m) → 50% (5m) → 100%`; abort if canary SLI `< 99.5%` | Big-bang `100%` rolling deploys expose all peak users to a null-pointer bug, wiping out 30 days of budget in 45 seconds. |
| **Automated DB Failover (Patroni + etcd / Aurora)** | Keeps single-host failure below `25 seconds` | Patroni `ttl: 20s`, `loop_wait: 5s`; `synchronous_standby_names = 'FIRST 1 (*)'` | Relying on manual human pager failover (`15–25 min` MTTR) makes **`99.99%` (`4m 19s`/month) physically impossible**! |
| **Error Budget Governance Policy** | Pre-agreed engineering rule when budget hits `0%` | 30d remaining budget `≤ 0%` → freeze feature launches; ship only reliability/P0 security items + chaos fix | Without executive pre-commitment before an outage, velocity pressure overrides reliability every single quarter. |

### Matching SLI Types to Real System Shapes

Not every production subsystem is a synchronous HTTP API. Pick the exact SLI formula that captures what your user actually depends on:

| System Archetype | Wrong Vanity Metric | Principal-Grade SLI Formula | Typical SLO Target |
|---|---|---|---|
| **Interactive Request/Response API** | Average pod CPU `< 70%` or `/healthz` ping | `good_fast_requests (status < 500 ∧ lat ≤ 300ms) ÷ eligible_requests` | `99.90%` – `99.99%` |
| **Streaming / Async Event Pipeline** | Kafka broker uptime % | **Freshness SLI**: `events_processed_end_to_end_within_60s ÷ total_valid_ingested_events` | `99.9%` within `60s` |
| **Durable Storage / Object System** | Disk free space % | **Durability & Access SLI**: `intact_readable_objects ÷ total_committed_objects` + `GET` success rate | `99.999999999%` durability; `99.95%` read availability |
| **Scheduled Batch / Billing Settlement** | Cron exit code `0` | **Window Completion SLI**: `billing_runs_completed_accurately_before_06:00_UTC ÷ scheduled_days` | `99.5%` on-time daily window |

## Capacity & Sizing Math

### 1. The Economics & Physics Table of "Nines" (30-Day Window = `43,200 min` / `2,592,000 s`)

Every additional nine shrinks your allowed failure budget by **10×** and forces a qualitative leap in distributed architecture and cost:

| Target SLO | Error Budget (`1 - SLO`) | Equivalent Flat Downtime / 30d | Allowed Failures per `10,000,000` Requests | Max Peak Outage Duration at `1,000 RPS`! | Minimum Topology & Operational Cost Tier |
|---|---|---|---|---|---|
| **99.0%** | `1.000%` | `7h 12m 00s` | `100,000` failures | `100 seconds` | Single AZ, daily backups, standard CI/CD (`1×` baseline cost). |
| **99.9%** | `0.100%` | `43m 12s` | `10,000` failures | **`10.0 seconds`** | 3-AZ stateless pods, managed multi-AZ DB failover, basic canaries (`~1.8×` cost). |
| **99.95%** | `0.050%` | `21m 36s` | `5,000` failures | **`5.0 seconds`** | Zero-downtime expand/contract DDL, outbox decoupling, MWMBR paging (`~2.5×` cost). |
| **99.99%** | `0.010%` | `4m 19.2s` | `1,000` failures | **`1.0 second`!** | Sub-15s automated failover, cellular blast-radius isolation, strict chaos game days (`~4–6×` cost). |
| **99.999%** | `0.001%` | `25.9 seconds` | `100` failures | **`0.1 seconds`!** | Multi-region active-active with instant edge health steering & zero global config pushes (`~12–25×` cost). |

### 2. Worked Burn-Rate Math (`10,000,000` Monthly Requests at `99.9%` SLO)

- **Monthly Error Budget**: `10,000,000 × (1 - 0.999) = 10,000 failed requests`.
- **Incident 1 (Noon Launch Blip)**: A bad schema lock stalls search for `12 seconds` while traffic runs at `500 RPS` → **`6,000` requests fail** (`60%` of the entire monthly budget gone; **`4,000` failures remaining** for the next 29 days!).
- **How MWMBR Burn Rates Work**:
  - A **`1×` burn rate** (`0.1%` error rate sustained continuously) exhausts 100% of the budget in exactly **30 days (`720 hours`)**.
  - A **`14.4×` burn rate** (`1.44%` error rate) exhausts **2% of the 30-day budget in 1 hour** (and 100% in `50 hours`) → **Immediate PagerDuty Wake-Up** (verified across *both* `1h` and `5m` windows so the alert clears within 5 minutes of rollback!).
  - A **`2×` burn rate** (`0.2%` background error leak from an obscure edge-case bug) exhausts **20% of the budget over 3 days (`72 hours`)** → **Daytime Jira Ticket** (too slow to wake someone at 3:00 AM, too dangerous to ignore until Day 15 when 100% of the budget vanishes!).

### 3. Serial Multiplication vs Parallel Redundancy Math

Before promising an SLO to customers or upstream teams, compute your **theoretical composite ceiling**:
- **Serial Chain Rule (`A_chain = A_1 × A_2 × ... × A_k`)**:
  Suppose `POST /checkout` synchronously calls:
  `CDN/WAF (99.99%) → Envoy/API (99.98%) → Auth RPC (99.95%) → Inventory RPC (99.95%) → Primary Postgres (99.95%) → Fraud Vendor (99.90%) → Email Receipt Vendor (99.80%)`.
  Multiply them assuming independent failures:
  `0.9999 × 0.9998 × 0.9995 × 0.9995 × 0.9995 × 0.9990 × 0.9980` = **`0.99521` (`99.52%` max availability — `3 hours 27 minutes` downtime/month!)**.
  Notice two iron laws:
  1. **A serial chain is strictly less reliable than its single weakest link** (`99.52% < 99.80%`).
  2. Even ten "Three-Nines (`99.9%`)" microservices chained synchronously in series drop overall availability to **`0.999^10 = 99.00%` (Two Nines!)**.
- **Parallel Independent Redundancy (`A_parallel = 1 - (1 - A_zone)^m`)**:
  Two independent Availability Zones, each `99.5%` reliable (`0.005` failure probability), yield `1 - (0.005)^2 = 99.9975%`—**ONLY IF failures are uncorrelated**! A shared primary database, a global feature-flag push, or an expired wildcard TLS certificate acts as a **common-mode `A_shared` serial term** outside the parentheses, collapsing multi-zone math instantly.

## Failure Modes: What Happens When You Skip This

1. **Synchronous Global Config / Feature-Flag Push ("Zero-Second Global Outage")**
   - **Trigger**: Engineers spend $80,000/month running active-active Kubernetes clusters across Virginia, Oregon, and Frankfurt for "Five-Nines resilience," then push a live JSON routing config / feature flag via Redis/Consul to all three regions simultaneously in 400 milliseconds.
   - **Exact Cascade**: A malformed config entry triggers a startup/parse panic across 100% of global pods simultaneously. All three regions go dark at `14:02:01 UTC`, burning **an entire year's `99.999%` budget (`5.26 minutes/year`) inside 90 seconds**.
   - **Architectural Fix**: Treat **configuration and feature flags identically to binary code deployments**: roll out progressively by **isolated cell and region with soak bake-times** (Cell 0 Canary → Region 1 10% → Region 1 100% + 60m soak → Region 2 → Region 3), and enforce **static stability** (if control-plane config fetch fails, workers keep running last-known-good local snapshot).

2. **Human-in-the-Loop Failover Inside a Four-Nines Contract**
   - **Trigger**: Sales signs an enterprise SLA promising `99.99%` availability (`4 minutes 19 seconds` monthly budget). Database failover requires PagerDuty alerting an SRE, opening a laptop, authenticating via 2FA VPN, verifying replica lag, and promoting the standby.
   - **Exact Cascade**: Industry-proven median human response from pager buzz to verified manual remediation is **12 to 25 minutes**. The very first primary instance reboot or EBS hang burns **300–600% of the monthly SLA** before the SRE even finishes logging into the VPN!
   - **Architectural Fix**: Any SLO `> 99.9%` mandates **100% automated, consensus-fenced recovery** (multi-AZ Kubernetes pod replacement, Patroni/etcd or Aurora sub-20s database promotion, automated canary rollback) tested continuously via scheduled chaos fault injection.

3. **Background Batch Jobs Polluting Interactive User SLIs (Or Vice Versa)**
   - **Trigger**: One Prometheus HTTP counter aggregates `/api/checkout` (`50 RPS` daytime) together with an internal `/api/internal/nightly-sync` endpoint (`5,000 RPS` batch burst at 2:00 AM).
   - **Exact Cascade**: Either 20,000 benign retryable `503`s on the 2:00 AM internal sync job wipe out the entire monthly checkout error budget and freeze customer product launches unnecessarily—or conversely, `50,000,000` trivial `200 OK` `/healthz` and `/metrics` scrapes dilute real checkout `500` errors by `100:1`, making a **10% total checkout failure** show up as `99.90%` green on the global SLI!
   - **Architectural Fix**: Never lump all HTTP routes into one bucket! Define **separate user-journey SLIs per tier** (Tier 0: Checkout/Payment at `99.95%`; Tier 1: Product Search/Browse at `99.9%`; Tier 2: Async Export/Analytics freshness within `30 minutes`) and **explicitly exclude `/healthz`, `/readyz`, and `/metrics`** from every SLI query.

4. **Control-Plane Dependency on the Hot Data-Plane Path**
   - **Trigger**: Every incoming API request queries a centralized Vault, LaunchDarkly proxy, or IAM metadata control plane synchronously on cache miss (or every 30 seconds without stale-on-error fallback) before serving customer traffic.
   - **Exact Cascade**: When the internal feature-flag or secret management service restarts for a 4-minute upgrade (`99.9%` control-plane SLO), every Tier-0 data-plane service (`99.99%` target SLO!) fails closed with `500` errors—demoting the entire company's reliability to the weakest internal management tool!
   - **Architectural Fix**: Enforce **static stability between Control Plane and Data Plane**: bootstrap secrets and flags into local memory/disk snapshots, refresh asynchronously in a background loop, and serve last-known-good state indefinitely if the control plane goes unreachable.

## 💡 Tips & Tricks

- **Architecture**: Always engineer to an **internal SLO tighter than your external contractual SLA** (for example, alert and freeze features at **`99.95%` internal SLO** when customer contracts pay refunds below **`99.90%` SLA**), giving your team a `0.05%` early-warning cushion before legal/financial breach.
- **Operations**: Spend excess error budget deliberately! If your team sits at `99.992%` against a `99.90%` target, use that buffer to **ship faster, test chaotic AZ failovers in production during business hours, or upgrade major database versions**—hoarding `100%` uptime slows innovation and hides brittle caller assumptions.
- **Resilience**: Wire **automated brownout shedding** directly to fast burn rates: when checkout 5-minute burn exceeds `14.4×`, automatically shed Tier-3 traffic (disable live "37 people viewing this item" queries, related-product carousels, and heavy analytics hooks) so 100% of scarce DB IOPS protect core order completion.
- **Measurement**: Track **windowed user-session or idempotency-key success** alongside raw HTTP attempt success; if a user clicks **Pay** once and an invisible automatic `80 ms` hedged/idempotent retry succeeds cleanly within `250 ms`, the human experienced a `100%` good interaction.
- **Cost**: Pushing an internal admin tool from `99.9%` to `99.99%` typically multiplies cloud and engineering maintenance cost by **3–5×** without improving employee productivity—reserve four-nines budgets strictly for revenue-generating and safety-critical user paths.

## ⚠️ Edge Cases & Gotchas

- **Quiet-Hour Low-Denominator Alert Storms**: At 3:30 AM when traffic drops to `1 request every 10 seconds` (`360 req/hr`), just **6 failed requests from one curious scanner or flaky pod restart** register as a `1.67%` hourly error rate—exceeding the `1.44%` (`14.4×` burn on `99.9%`) critical paging threshold even though only 6 out of `10,000` monthly allowed failures occurred! Guard MWMBR rules with a **minimum volume floor** (e.g., `AND sum(rate(eligible_requests[5m])) > 5`) or blend constant synthetic canary traffic (`10 req/min`) so quiet windows have stable denominators.
- **Client-Side Outages Invisible to Server Logs**: If a bad mobile SDK push breaks JSON parsing on iOS, or an authoritarian ISP/BGP leak blackholes your CDN IP block in one country, **zero requests reach your servers** and server-side SLIs read a cheerful `100.00%`! Monitor sudden **traffic-drop anomalies** compared to same-hour-last-week baselines plus client-side RUM telemetry.
- **Correlated Cloud Dependencies ("Fake Multi-Vendor")**: Backing up your primary AWS S3/DynamoDB workflow with a secondary SaaS vendor that *also* runs in AWS `us-east-1` provides **zero parallel availability gain** during a regional `us-east-1` IAM/network control-plane incident—audit underlying cloud region hosting of critical third-party vendors!
- **Rolling Window "Amnesia Cliff" on Day 31**: On a naive 30-day rolling window, a massive outage on Day 1 freezes deployments for 29 days, then instantaneously jumps from `0%` budget back to `100%` budget at midnight on Day 31—encouraging teams to dump 30 days of pent-up risky changes all at once on Day 31! Release pent-up changes in small throttled batches once post-mortem remediation items are verified complete.
- **Retry Storms Accelerating Request-Based Budget Burn**: When an aggressive mobile SDK retries a `503` error 5 times immediately, a single disappointed customer click burns **6 failed SLI events** instead of 1—pair request-based SLIs with bounded client retry budgets (`≤ 10%`) and exponential jitter.

## 🧠 Spot the Architecture Flaw

A fintech startup builds a **Merchant Card Authorization API** and signs an enterprise contract guaranteeing **`99.95%` monthly request-based availability** across **20,000,000 monthly payment requests** (evening rush traffic runs at **`250 RPS`** between 6:00 PM and 9:00 PM).

Every synchronous `POST /v1/authorize` call traverses five steps **in series** before returning `200 OK`:
1. Envoy Edge Proxy + Stateless Go Authz Pods (`99.99%` availability)
2. Internal GPU Fraud-Scoring Microservice (`99.90%` availability — drops 0.1% of calls during GPU node autoscaling)
3. Primary Multi-AZ PostgreSQL Ledger (`99.96%` availability)
4. Banking Card-Network Gateway (`99.95%` availability)
5. Merchant Webhook & Receipt Dispatcher (`99.80%` availability — waits synchronously for the merchant's own HTTPS server or email SMTP relay to acknowledge!)

Prove mathematically why this architecture **cannot** meet its `99.95%` contract, and calculate **how many seconds** of a 7:00 PM outage wipe out the entire month's error budget.

<details>
<summary>Check your reasoning</summary>

1. **Composite Serial Availability Fails by `7×` (`99.60%` vs `99.95%` Target)**:
   - Multiply the five synchronous serial stages:
     `0.9999 × 0.9990 × 0.9996 × 0.9995 × 0.9980` = **`0.99600` (`99.60%` availability)**!
   - Expected failure rate is **`0.40%`** (`80,000` failed authorizations/month) against an allowed **`0.05%`** (`10,000` max failures/month)—**8× over budget**!
   - Worse, Step 5 waits synchronously on *the merchant's own webhook server* (`99.80%`), allowing a bug on a merchant's webhook endpoint to breach *your* authorization SLA, while Step 4 (`99.95%` Card Network) alone consumes 100% of a `99.95%` ceiling before any of your own code runs!

2. **Evening Peak Budget Vaporizes in `40 Seconds`**:
   - Monthly error budget = `20,000,000 × (1 - 0.9995)` = **`10,000` failed requests**.
   - At `250 RPS` during the 7:00 PM rush, a total primary DB or gateway stall burns `250` requests/second → **`10,000 ÷ 250 = 40.0 seconds`** to exhaust 100% of the 30-day budget!

**The Principal Architect Fix**:
1. **Rip Step 5 (Webhook & Receipt Dispatch) off the synchronous path immediately**: Commit a `payment_authorized` row into a PostgreSQL **transactional outbox table** inside Step 3's commit and return `200 OK` right away; background workers deliver merchant webhooks asynchronously with exponential backoff.
2. **Put a `100 ms` Circuit Breaker + Deterministic Rule Fallback around Step 2 (GPU Fraud ML)**: When GPU pods autoscale or timeout, fall back in-memory to fast deterministic velocity/BIN rules (`99.999%` local availability) instead of failing the payment.
3. **Contractual & Multi-Acquirer Boundary**: Explicitly scope external card-network upstream issuer/network `5xx` outages in legal SLA definitions (or route across **two parallel card acquirers** with automatic failover where supported, raising Step 4 from `99.95%` toward `99.99%+`), lifting your own controllable platform composite availability to `0.9999 × 0.9996 = 99.95%+` (and `99.98%+` with cell isolation and sub-10s DB failover).

</details>
