---
title: "Incident management"
description: "Restore service and preserve evidence under pressure."
section: "Observability"
tags: ["observability", "detection", "mitigation", "verification", "review"]
---

# Incident management

💡 **In plain English**: Incident management has three phases: (1) **Response** (mitigate first, diagnose second), (2) **Resolution** (rollback or failover), (3) **Postmortem** (blameless review). The key rule: your job during an outage is to *restore user experience*, not to identify the root cause first. Roles: IC (coordinates), Scribe (timeline), Comms (stakeholder updates), Operations (executes mitigations).

At 14:07 UTC, a routine checkout service deployment rolls out across production.
Within three minutes, failed payments spike from 0.05% to 18%.
What happens in the next ten minutes separates resilient engineering organizations from chaotic ones.

In an unstructured team, six engineers jump into Slack at the exact same time without a leader: one restarts PgBouncer pods, another flushes the Redis cluster cache thinking cached cart rows are corrupt, a third toggles two feature flags, and a fourth pushes an emergency code hotfix directly to `main`.
Because four uncoordinated mutations hit production simultaneously, 100% of Redis cache lookups miss and slam an already starved PostgreSQL primary—turning an 18% checkout degradation into a **100% site-wide blackout**, while destroying every heap dump and lock log needed to diagnose what actually broke.

A Principal Architect designs incident management with the exact same rigor as distributed consensus protocols: **single-writer command authority, symptom-based Multi-Window Multi-Burn-Rate (MWMBR) detection, reversible mitigation before root-cause debugging, and out-of-band control-plane independence**.
During an active outage, your job is never to solve an intellectual mystery live on production servers; your job is to stop customer bleeding in minutes, verify that pending stateful transactions have reconciled cleanly, and convert systemic weaknesses into automated guardrails.

::request-flow{notes="Confirm user impact using a representative action.|Choose a reversible change under a named incident lead.|Verify successful outcomes and pending work.|Assign one measurable preventive action to each cause." actions="Alert,Restore,Review,Notify" fork="2" branch="User updates" reason="Communicate during repair" steps="Detection/Mitigation/Verification/Review"}
::

::scale-bars{title="Recovery window share of 200-orders-min stream" bars="Flag kill switch,99.95,under 1 s of 200-orders-min|Argo pointer rollback,99.875,under 30 s|Anycast region shift,99.6,about 2 min|Full CI hotfix cycle,86.9,36 min"}
::

### Quick Thought Experiment

During a SEV1 checkout incident, an on-call engineer rolls back an API Gateway change.
Two minutes later, the backend `HTTP 500` error rate drops from `450 errors/min` down to **`0 errors/min`**.
Is it safe to announce recovery and close the incident?

<details>
<summary>Check your reasoning</summary>

**No—zero errors can easily mean zero traffic is getting through!**

If the gateway rollback accidentally broke TLS routing or started rejecting 100% of mobile OAuth tokens with `401 Unauthorized` at the perimeter, zero requests reach the backend checkout service—so backend `500` counters drop to `0` while actual customer revenue sits at `$0/minute`!
You may only declare recovery after verifying three things together:
1. **Completed business outcomes/min** (e.g., settled checkouts/min matching the time-of-day baseline).
2. **End-to-end synthetic canary transactions** succeeding from outside the network perimeter.
3. **Pending async queues / dead-letter queues** draining cleanly without orphaned payment captures.

</details>

## Production Topology & Component Wiring

An incident response architecture is an **out-of-band control system** that must stay 100% operational even when your primary cloud region, internal SSO, or production Kubernetes cluster is completely dark.

1. **Edge SLI Telemetry & Burn-Rate Engine (Envoy + Blackbox Probers → Isolated Prometheus / VictoriaMetrics)**:
   - Rather than paging humans on noisy host metrics like `CPU > 80%` (which fire constantly when customers see zero impact, yet stay silent during deadlocks where CPU drops to `2%`!), edge proxies (Envoy / Cloudflare) and external multi-region synthetic probers emit user-facing **Service Level Indicators (SLIs)**: request availability ratio and p99 latency.
   - An isolated observability cluster (hosted in a separate failure domain / cloud account from production compute) evaluates **Multi-Window, Multi-Burn-Rate (MWMBR)** recording rules every `15 seconds`.
2. **Out-of-Band Alert Routing & War-Room Automation (HA Alertmanager → PagerDuty + incident.io)**:
   - High-burn alerts route through an active-active Alertmanager pair across two regions to PagerDuty.
   - Triggering or declaring a SEV1 automatically creates an dedicated Slack/Teams war-room channel, opens a permanent video bridge, pulls the owning service's tested runbook + last 2 hours of deployment/config diffs, and prompts explicit **Incident Command System (ICS)** role assignment.
3. **Fast-Path Mitigation Control Plane (Argo Rollouts + Local-Cached Feature Flags + DNS/Anycast Traffic Shifter)**:
   - The designated Operations Lead executes pre-staged, **reversible** mitigations that require zero source-code compilation:
     - *Sub-second kill switch*: Flipping an OpenFeature / LaunchDarkly flag evaluated locally in memory via regional relay proxies (`< 500 ms` fleet propagation).
     - *30-second artifact rollback*: Shifting Kubernetes Service selectors / Envoy weights back to the warm previous Blue-Green or Canary ReplicaSet via Argo Rollouts (`< 30–45 s`).
     - *2-minute regional evacuation*: Shifting Anycast / Route 53 weighted traffic away from an impaired region or cell.
4. **Forensic Quarantine & Evidence Sink (Pod Label Cordon + Immutable S3 Bucket)**:
   - Before rolling back or restarting 50 wedged pods, a single runbook command **quarantines 1 broken pod** out of the load-balancer pool (`quarantine=true` label removing it from Service EndpointSlices) and dumps non-blocking `pprof` / JVM heap profiles, thread stacks, and PostgreSQL `pg_stat_activity` / `pg_locks` snapshots to a WORM S3 forensics bucket.
   - Now 100% of live traffic flows to healthy rolled-back pods while engineers still have a live crime scene to inspect calmly.
5. **External Status Page & Ledger Reconciliation Worker (Separate Domain/CDN + Idempotent Reconciler)**:
   - The Communications Lead publishes regular updates (`every 15 min` for SEV1) via an externally hosted status page (e.g., Atlassian Statuspage or static Cloudflare Pages on a separate DNS registrar—never hosted inside the broken cluster!).
   - Before closing the incident, an automated reconciliation job diffs external payment processor captures (Stripe/Adyen) against internal database order rows to heal or refund any half-committed split-brain transactions.

## Technology Choices & Critical Parameters

Alert flapping, hero-debugging, and slow CI roll-forwards dominate Mean Time To Restore (MTTR).
Every parameter in your incident pipeline must be engineered mathematically against your monthly Error Budget.

| Subsystem | Production Standard | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **SLO Burn-Rate Paging** | **Multi-Window Multi-Burn-Rate (MWMBR)** on 30-day SLO | **Fast Page**: `14.4× burn` over `1h AND 5m` (`2%` budget burned in 1h). **Slow Page**: `6× burn` over `6h AND 30m` (`5%` budget in 6h). **Ticket**: `1× burn` over `3d AND 6h` (`10%` budget). | Static threshold alerts (`5xx > 1% for 5m`) flap incessantly on brief spikes (causing alert fatigue where engineers mute PagerDuty), while single long-window rules stay stuck firing for 55 minutes after recovery. |
| **ICS Command Roles** | **Strict Role Separation** (IC, Ops Lead, Comms Lead, Scribe) | `1 Incident Commander` (**never touches a terminal**; owns strategy & mutation sign-off); `1–2 Ops Leads` (sole keyboard operators); `Comms Lead` (`15m` SEV1 SLA); global deploy freeze. | When one senior engineer tries to simultaneously debug logs, run `kubectl`, answer VP pings, and update customers, cognitive overload doubles MTTR and unlogged commands collide. |
| **Rollback Mechanism** | **Warm Blue-Green / Canary Pointer Switch** (Argo Rollouts) | `revisionHistoryLimit=5` pre-pulled images; `abort` shifts Envoy/Service traffic in `<30s`; automated canary abort when `14.4×` burn trips during rollout waves (`1% → 10% → 50% → 100%`). | Relying on "git revert + 20-minute CI test suite + Docker build" during a SEV1 burns **25+ minutes** of 100% outage—and fails outright if GitHub Actions or npm/Docker registries are degraded! |
| **Runbook Architecture** | **Executable Decision Trees + Break-Glass Access** | Hosted in out-of-band static git/S3 mirror; every command copy-pasteable & idempotent; break-glass IAM/kubeconfig credentials tested quarterly in **Game Days**. | Wiki runbooks hosted on internal Confluence behind corporate SSO become unreachable the instant internal OIDC or the primary cluster ingress breaks ("keys locked inside the burning car"). |
| **Error Budget Governance** | **Automated CI Release Freeze Policy** | Rolling 30-day budget (`43.2 min` at `99.9%`, `21.6 min` at `99.95%`); remaining budget `< 0%` blocks feature merges in CI, allowing only P0 bug, security, and reliability fixes. | Without an automatic error-budget gate, feature teams treat SLOs as decorative dashboards and keep shipping risky migrations onto fragile systems until a SEV0 data-loss outage occurs. |

## Capacity & Sizing Math

Let us run the exact **Error Budget, MWMBR Detection Latency, and Financial Blast-Radius Math** for an e-commerce checkout platform handling **200 completed checkouts/minute** (`3.33 orders/sec`, `$85` average order value, `$17` gross profit margin per order) under a **99.9% monthly availability SLO**:

| Metric / Scenario | Mathematical Derivation | Concrete Production Result |
| :--- | :--- | :--- |
| **30-Day Volume & Error Budget** | `200 orders/min × 43,200 min/month` = `8,640,000 orders`; `1 - 0.999 = 0.1%` allowed failures | **8,640 failed orders** total monthly budget (**43.2 minutes** of equivalent 100% blackout) |
| **Paging Threshold (`14.4×` Fast Burn)** | Baseline allowed error rate `0.1% × 14.4` = **`1.44%` error rate** required across *both* `1h` (`12,000` orders → `173` errors) and `5m` (`1,000` orders → `15` errors) windows | Consumes `2%` of the entire month's budget per hour at threshold |
| **Time-to-Page on a `25%` Failure Spike** | Bad deploy fails `25%` of checkouts (`50 failures/min`, a `250×` burn rate!). `5m` window crosses `1.44%` in `<20s`; `1h` rolling window needs `173` failures: `173 / 50/min` | **3.46 minutes (`3m 28s`)** to high-confidence page (+ `15s` evaluation interval = **`~3m 45s` MTTD**) |
| **Path A: Warm Pointer Rollback + ICS** | Detection (`3.75m`) + IC confirm & quarantine 1 pod (`2.5m`) + Argo Rollouts traffic revert (`0.75m`) = **`7.0 min` total duration** × `50 failed/min` | **350 failed orders** (**4.05%** of monthly error budget; `$5,950` gross margin exposed) |
| **Path B: Live Debugging + CI Hotfix** | Detection (`3.75m`) + uncoordinated log diving (`14.0m`) + code revert, CI test suite & image push (`18.25m`) = **`36.0 min` total duration** × `50 failed/min` | **1,800 failed orders** (**20.8%** of monthly error budget wiped out; `$30,600` gross margin lost) |

Shaving **29 minutes** off mitigation by choosing **Mitigate First (pointer rollback) over Diagnose First (live CI hotfix)** saves **1,450 customer orders (`$123,250` GMV)** and preserves 80% of the team's monthly error budget in a single afternoon!

## Failure Modes: What Happens When You Skip This

1. **Circular Tooling Dependency ("Locked Out of the Burning Datacenter")**:
   - *Trigger*:
     A BGP route leak, expired internal PKI root certificate, or `us-east-1` control-plane outage brings down your primary Kubernetes cluster—where your team also self-hosts Vault, internal OIDC SSO, Confluence runbooks, ArgoCD UI, and the customer status page.
   - *Exact Cascade*:
     On-call engineers receive the PagerDuty alert, click the runbook URL, and get `502 Bad Gateway`.
     They try to run `kubectl` to fail over traffic, but `kubectl` OIDC login points to the dead cluster's Keycloak instance!
     Customers refresh your status page and see `Connection Refused`, flooding support tickets while engineers spend 95 minutes hunting for somebody with offline root AWS IAM credentials.
   - *Architectural Fix*:
     Enforce strict **Out-of-Band Control Plane Static Stability**: replicate runbooks to an independent static repo/S3 bucket, host the status page on external infrastructure/DNS, and test hardware-key-protected **break-glass kubeconfig/IAM roles** every quarter during Game Days.

2. **Uncoordinated Parallel Mutations Triggering a Secondary Database Meltdown**:
   - *Trigger*:
     No Incident Commander is named.
     Seeing high checkout latency (`95%` Postgres CPU due to one missing index in the new release), Engineer A flushes Redis thinking stale cache entries caused the slowdown, while Engineer B doubles API pod count from `50` to `100` pods (each opening `20` DB connections).
   - *Exact Cascade*:
     `100` freshly launched pods (`2,000` connection attempts crashing against Postgres `max_connections = 500`) hit a **0%-hit-rate flushed Redis cache** at full peak RPS.
     Every single read falls through to Postgres, triggering connection exhaustion, OOM killer invocations on the DB primary, and a 40-minute crash-recovery replay loop.
   - *Architectural Fix*:
     Enforce **Single-Writer ICS Discipline**: the Incident Commander immediately announces *"All production mutations go through Ops Lead @Sarah; freeze all other deploys and scripts"*, and the Scribe logs every single hypothesis and command timestamp before execution.

3. **Retry & Backlog Tsunami Re-Crashing the System Upon Recovery**:
   - *Trigger*:
     During a 25-minute database lockup, `300,000` webhook and order-fulfillment messages accumulate in Kafka/SQS while 80,000 mobile apps spin in background retry loops.
     The Ops Lead clears the bad deployment and restarts all queue consumers at uncapped concurrency.
   - *Exact Cascade*:
     Live user traffic (`1.0×` peak) collides simultaneously with uncapped backlog drain (`3.5×` peak), slamming downstream databases at **`4.5×` provisioned capacity**.
     Latency spikes past timeouts within 20 seconds, tripping circuit breakers and plunging the service right back into a repeating sawtooth outage loop.
   - *Architectural Fix*:
     Recover with **controlled re-admission**: pause or rate-cap background queue consumers (`P2` priority) first, ramp live interactive traffic (`10% → 50% → 100%`) while watching DB CPU and p99 latency stabilize, and then trickle-drain the Kafka/SQS backlog using bounded token-bucket consumer limits.

4. **Unreconciled Split-Brain Financial State After Rollback**:
   - *Trigger*:
     The faulty release timed out *after* calling `Stripe.paymentIntents.create(capture=true)` (`$120` charged) *before* committing the local PostgreSQL `orders` row.
     After rolling back the release, HTTP 200 rates return to `99.99%` and the team marks the incident resolved without auditing partial state.
   - *Exact Cascade*:
     Four hundred customers see `$120` pending/settled charges on their bank statements with **zero order confirmation** and an empty order history, leading to chargeback penalties, social media backlash, and support escalation days later.
   - *Architectural Fix*:
     Include **Stateful Side-Effect Reconciliation** as a mandatory exit gate in the Verification phase: compare outbound idempotency keys / PSP webhook events over `[incident_start - 5m, incident_end + 15m]` against committed internal ledger rows to auto-fulfill or auto-refund every orphaned capture.

## 💡 Tips & Tricks

- **Operations**: **Quarantine one pod, roll back the rest.** Never choose between *"keep customers broken while I attach a debugger"* and *"restart everything and lose all memory state."* Detaching a single canary pod from the Kubernetes Service selector takes `1 second` (`kubectl label pod <pod> app- quarantine=true`), giving you hours to capture heap dumps and open file descriptors while customers immediately return to healthy pods.
- **Clarity**: Run **Blameless Postmortems (COEs)** within `48–72 hours` of any SEV1/SEV2—and strictly ban *"human error"* as a root cause.
  Ask *"Why did our CI pipeline, canary gate, or permission boundary allow a well-intentioned engineer to trigger this blast radius?"*
- **Actionability**: Limit every postmortem to **3–5 high-leverage preventive or detective engineering tickets**, each assigned a single owner, an explicit verification criterion, and an SLA tracked at leadership review.
  Twenty-five low-priority "improve documentation" tickets result in zero real reliability improvement.
- **Readiness**: Practice **Quarterly Game Days** using bounded fault injection (AWS Fault Injection Service / Chaos Mesh) with pre-defined **automated abort conditions** (e.g., auto-halt experiment if production error burn exceeds `2×`).
  An untested failover script or backup restore is a rumor, not a disaster-recovery plan!
- **Comms**: Separate your **noisy internal engineering war room** (`#inc-2026-12-27-checkout`) from your **clean stakeholder broadcast channel / status page**.
  Executives and Customer Support shouldn't have to parse raw stack traces in Slack to know what to tell enterprise clients—the Comms Lead posts a crisp 4-line summary (Impact, Scope, Current Mitigation, Next Update Time) every 15 minutes on the dot.

## ⚠️ Edge Cases & Gotchas

- **Long-Window MWMBR Alert Hang**: If you configure a burn-rate alert using *only* a `1-hour` window (`error_rate_1h > 1.44%`) and omit the paired **`5-minute` short confirmation window**, an 8-minute outage that gets rolled back and completely fixed at `14:15` keeps the 1-hour average above `1.44%` until **`15:07`**!
  On-call stays blinded for 52 minutes, unable to tell if a second regression just started.
  Always `AND` the long window with a short `5m` (for `1h`) or `30m` (for `6h`) window so alerts reset within 5 minutes of real recovery.
- **Low-Traffic Nighttime False Positives**: On an endpoint that drops from `1,000 RPS` at noon to **`0.2 RPS` (`12 requests/minute`) at 03:00 AM**, just **2 random client timeouts** in 5 minutes create a `2 / 60 = 3.33%` error rate (`33×` burn!), waking up engineers for statistical noise!
  Always guard MWMBR alerts with a **minimum request-volume floor** (e.g., `AND sum(rate(http_requests_total[5m])) > 1.0`) and rely on deterministic synthetic canary probes during ultra-low-traffic hours.
- **Database Schema Rollback Trap**: Rolling back stateless application containers in 30 seconds **crashes instantly** if the bad deploy also ran a destructive SQL migration (`ALTER TABLE orders DROP COLUMN legacy_status` or `RENAME COLUMN`)!
  Enforce the **Expand-and-Contract (Parallel Change)** pattern across *all* database deployments so N and N-1 container versions are 100% schema-compatible at all times.
- **Autonomous AIOps Remediation Hazards**: Letting an LLM incident bot read logs, cluster correlated alerts, and link recent commits saves precious triage minutes—provided every claim links directly to raw trace/metric IDs.
  **Never** give an AI agent write access to execute autonomous database failovers, pod deletions, or firewall blocks during a SEV1; hallucinated remediations during partial network partitions turn recoverable brownouts into catastrophic data loss.

## 🧠 Spot the Architecture Flaw

A B2B payments platform guarantees a **99.95% monthly availability SLO** at **1,000 RPS** (`2,592,000,000` requests/month).
Their SRE setup consists of:
1. A Prometheus paging rule: `sum(rate(http_5xx[1h])) / sum(rate(http_total[1h])) > 0.005` (`0.5%` 1-hour error rate, single window).
2. A "GitOps Only" emergency rollback rule: all rollbacks must go through `git revert` on `main`, pass the mandatory **22-minute integration test suite** on self-hosted GitHub Actions runners deployed inside the **production EKS cluster**, build a fresh container image (`4 minutes`), and roll pods (`2 minutes`).

Expose **three mathematical and architectural flaws** that guarantee this team will fail their 99.95% SLA on their very next bad deploy—and give the exact fix for each.

<details>
<summary>Check your reasoning</summary>

1. **Rollback Time Alone Exceeds 100% of the Monthly Error Budget (`28 min > 21.6 min`)**:
   - At `99.95%` monthly availability (`0.05%` allowed failure), the entire 30-day error budget is `43,200 min × 0.0005` = **`21.6 minutes`** of equivalent 100% downtime (`1,296,000` failed requests).
   - Even with *zero-second* human detection, their mandatory "git revert + 22m CI + 4m build + 2m rollout" takes **`28 minutes`**—mathematically guaranteeing that **a single bad release blows past the entire month's 99.95% SLA**!
   - *Fix*: Decouple rollback from CI compilation!
     Use **Argo Rollouts Blue-Green / Canary pointer switching** keeping the prior 5 immutable verified container images warm so rolling back takes **`< 30 seconds`** (`1.4%` of budget instead of `130%`!).

2. **Self-Hosted CI Runners Inside Production Create a Deadlock**:
   - Hosting the rollback GitHub Actions runners *inside the same production EKS cluster* means any cluster-wide CoreDNS, CNI network plugin, etcd, or node-pool failure takes down the CI runners too—leaving the team **completely unable to execute their own rollback pipeline**!
   - *Fix*: Host deployment/rollback control planes (ArgoCD / CI runners / break-glass tooling) in an **isolated management cluster/region** with zero runtime dependency on the production data-plane cluster.

3. **Single-Window `0.5%` Alert Blindness & 55-Minute Reset Hang**:
   - At `99.95%` SLO (`0.05%` allowed error rate), a steady **`0.40%` error leak** represents an **`8×` burn rate**—wiping out `100%` of the entire month's error budget in just **`3.75 days`** without *ever* crossing the `0.5%` paging threshold!
     And after a short 5-minute 100% blackout is fixed, the single `1h` window (`5/60 = 8.3% > 0.5%`) stays stuck firing for **55 minutes**.
   - *Fix*: Replace the single `1h > 0.5%` rule with paired **MWMBR alerts** calibrated to `99.95%`: Fast Page at `14.4×` (`0.72%` over `1h AND 5m`) and Slow Page at `6×` (`0.30%` over `6h AND 30m`, catching that `0.40%` leak in 30 minutes!) with instant 5-minute recovery reset.

</details>
