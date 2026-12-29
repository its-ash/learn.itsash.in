---
title: "Build vs buy"
description: "Include maintenance and exit costs in a platform decision."
section: "Cost and evolution"
tags: ["cost and evolution", "requirements", "pilot", "cost model", "exit test"]
---

# Build vs buy

Every growing engineering organization eventually hits the infrastructure pride trap. A team sees a $12,000 monthly bill for a managed message bus, observability pipeline, or authentication service and calculates that three bare-metal or cloud virtual machines running open-source software would cost only $1,800 a month. Six months later, two senior engineers spend 40% of their week patching kernel vulnerabilities, debugging split-brain quorum losses at 3:00 AM, and writing custom backup verification tooling—turning a perceived $10,200 monthly saving into a $180,000 annual opportunity-cost disaster.

Conversely, blindly buying proprietary SaaS for a core high-volume data path creates an existential margin trap. When per-event or per-gigabyte vendor pricing scales linearly with user traffic while revenue per user grows sub-linearly, a viral launch can invert gross margins overnight—and proprietary APIs ensure you cannot migrate off without a six-month feature freeze.

A Principal Architect never treats build-versus-buy as an emotional debate between "control" and "convenience." Instead, you evaluate two numbers over a 36-month horizon: **Fully Loaded Total Cost of Ownership (TCO)**—including primary and secondary 24/7 on-call rotations, upgrade rehearsal environments, compliance audits, and incident recovery—and **Verified Exit Cost**, measured by placing an abstraction seam in front of the dependency and proving you can drain and migrate live state under load.

::request-flow{notes="Specify the capabilities and recovery time you require.|Test representative workloads on both candidates.|Include operator time, support and upgrades.|Export sample data and measure the cost of migration." actions="Gather,Measure,Compare,Export" fork="2" branch="Exit rehearsal" reason="Validate portability" steps="Requirements/Pilot/Cost model/Exit test"}
::

::scale-bars{title="Thirty-six-month TCO comparison" bars="Managed Kafka,54,78000 total|Self-hosted Kafka,100,145000 total when 0.5-FTE time is priced"}
::

Quick thought experiment: Your team evaluates replacing a $6,500/month managed Apache Kafka cluster with a self-hosted 3-broker Kafka deployment on EC2 instances costing $1,400/month in compute and EBS storage. Does self-hosting save money?

<details>
<summary>Check your reasoning</summary>

Almost certainly **no**. Reliable 24/7 production operation of a stateful distributed log requires at least a 4-person on-call rotation, staging and disaster-recovery clusters (+$900/month), cross-AZ replication transfer fees (+$600/month), and roughly 0.5 Full-Time Equivalent (FTE) engineering maintenance across upgrades, partition rebalancing, TLS certificate rotation, and disk expansion. At a $220,000 fully loaded engineer cost, 0.5 FTE equals **$9,166/month** in human capital—bringing true self-hosted cost to **~$12,066/month**, nearly double the managed service, while slowing product delivery.

</details>

## Production Topology & Component Wiring

Whether you buy a managed platform or self-host an open-source cluster, production architecture must isolate your business logic from vendor lock-in using a strict **anti-corruption and dual-write migration topology**:

1. **Client & Edge Ingress Tier**:
   - External requests enter through **Cloudflare / AWS ALB** → **Envoy / NGINX Ingress Proxy** (`worker_connections = 16384`, `keepalive = 256`) → **Stateless Application Pods**.
   - Domain handlers depend exclusively on internal repository or publisher interfaces (`EventBus`, `IdentityVerifier`, `BlobVault`) rather than vendor-specific annotations or proprietary query objects.
2. **Internal Protocol-Standard Adapter Boundary**:
   - Application pods speak open wire protocols wherever possible: **Kafka wire protocol**, **PostgreSQL wire protocol** via **PgBouncer** (`pool_mode = transaction`), **S3 REST API**, or **OpenTelemetry (OTLP/gRPC)**.
   - Swapping **AWS MSK** for **Confluent Cloud** or **Redpanda**, or swapping **RDS PostgreSQL** for **Patroni-managed PostgreSQL**, becomes a DNS / endpoint credential rotation rather than an application code rewrite.
3. **Local Sidecar / Egress Proxy Bulkhead**:
   - All outbound calls to third-party SaaS APIs route through a local **Envoy Egress Proxy** or **OpenTelemetry Collector** with bounded memory/disk ring buffers, strict timeouts (`connect_timeout = 250ms`, `timeout = 1500ms`), and outlier-detection circuit breakers.
   - If an external vendor hangs or suffers a TLS handshake brownout, Envoy fails fast in `<250ms` so application worker pools never block.
4. **Shadow / Dual-Write Router for Pilot & Exit Rehearsals**:
   - At the **Transactional Outbox** (`PostgreSQL outbox_events` → **Debezium CDC**) or **Envoy Mirror Filter**, production write streams can be teed asynchronously to a candidate cluster during pilots or live migrations, comparing latency percentiles (`p50/p99`) and consumer lag under real production burst shapes.
5. **Continuous Neutral Archive & Reconciliation Worker**:
   - A scheduled verification service exports incremental snapshots or consumes event streams into neutral **S3 / GCS Zstandard Parquet** buckets owned by your AWS/GCP organization, continuously proving data portability and disaster recovery independent of vendor uptime.

## Technology Choices & Critical Parameters

Choosing between managed services, cloud-native primitives, and self-hosted open-source clusters requires auditing operational knobs that vendors frequently hide in fine print:

| Capability | Managed SaaS / Cloud Primitive | Self-Hosted Open Source | Critical Operational Parameters & Limits |
| :--- | :--- | :--- | :--- |
| **Durable Event Streaming** | Confluent Cloud / AWS MSK | Self-hosted Apache Kafka / Redpanda | `acks=all`, `min.insync.replicas=2`, partition count cap per broker, cross-AZ data transfer (`$0.01–$0.02/GB` each way), max throughput before quota throttling (`429` or broker byte-rate throttle). |
| **Relational OLTP Store** | AWS RDS / Aurora / Cloud SQL | Self-hosted PostgreSQL + Patroni + etcd | `max_connections`, PgBouncer `pool_mode=transaction`, `wal_keep_size` / replication slot disk growth, automated failover RTO (typically `30–60s` DNS TTL propagation vs VIP/proxy switch). |
| **Observability & Logs** | Datadog / Honeycomb / Grafana Cloud | Self-hosted ClickHouse + Prometheus + Loki | OTLP batch `send_batch_size`, `timeout`, custom metric cardinality limits (tag explosion billing), ingestion rate limits, hot-vs-cold retention days. |
| **Identity & Auth** | Auth0 / Clerk / AWS Cognito | Self-hosted Keycloak + PostgreSQL | JWKS public-key local cache TTL (e.g., `6–24 hours` with stale-while-revalidate), token refresh RPS quota (often capped at `50–1,000 RPS` on standard tiers!), bulk password-hash export support. |
| **Egress Proxy / Circuit Breaker** | Envoy / NGINX Egress Gateway | Same (Mandatory in both models) | `connect_timeout=250ms`, `proxy_read_timeout=2000ms`, upstream `keepalive=128`, outlier detection `consecutive_5xx=5` to shed vendor brownouts cleanly. |

Before signing a three-year enterprise order form or spinning up a Terraform self-hosting repo, run every dependency through **four non-negotiable architectural decision gates**:

1. **Blast-Radius & Synchronous Path Audit**:
   - Ask whether the dependency sits **inline on the user request path** (e.g., payment authorization, auth verification, feature flags) or **asynchronously off-path** (e.g., BI warehouse sync, log aggregation, batch email).
   - Any external SaaS sitting inline *must* support local state evaluation (cached public JWKS keys, synced local rulesets in **Redis**) so a vendor `503` outage degrades zero live user traffic.
2. **Pricing Curve Convexity Check**:
   - Plot the vendor's unit metric against your revenue unit metric. If you earn `$5/month` per consumer subscription while an analytics vendor bills per raw clickstream event, heavy power users turn negative-margin.
   - Require hard **ingest sampling / drop filters** at your local **OpenTelemetry Collector / Envoy** boundary so traffic anomalies or DDoS floods hit your local filter rather than an uncapped vendor credit card meter.
3. **Staffing & On-Call Bus-Factor Gate (For Self-Hosting)**:
   - A production stateful cluster (`Kafka`, `Cassandra`, `ClickHouse`, `Keycloak`, `Patroni PostgreSQL`) demands **at least 4 trained engineers** to staff a sustainable 24/7 primary/secondary pager rotation across vacations and attrition.
   - If your entire backend team has 6 engineers, running three self-hosted distributed clusters consumes half your product roadmap in upgrade rehearsals, security patching, and disk/quorum incident response.
4. **Live Exit & Portability Verification**:
   - Never accept a slide deck claiming *"standard JSON export API available."*
   - Measure **actual sustained export MB/s**, verify whether internal foreign keys, timestamps, and cryptographic hashes (e.g., `bcrypt/Argon2` password hashes!) export intact, and confirm you can dual-write live traffic during a zero-downtime cutover.

## Capacity & Sizing Math

Let us run a concrete **36-Month Build vs. Buy TCO and Exit Bandwidth Model** for an event ingestion and analytics log handling **15,000 events/second** average (**45,000 events/second peak**), with an average payload of **2 KB**:

| Cost & Capacity Dimension | Option A: Managed Cloud Vendor | Option B: Self-Hosted 6-Broker Multi-AZ Cluster | Break-Even / Scaling Behavior |
| :--- | :--- | :--- | :--- |
| **Sustained / Peak Throughput** | `30 MB/s` avg (`90 MB/s` peak) | `30 MB/s` avg (`90 MB/s` peak) across 6 `i4i.2xlarge` NVMe nodes | Identical workload SLA (`99.95%`, `RF = 3` across 3 AZs) |
| **Hot Storage Footprint (7d, RF=3)** | `54.4 TB` logical/replicated managed tier | `71.0 TB` provisioned NVMe (`54.4 TB` raw $\times 1.3$ segment headroom) | Self-hosted must reserve 30% disk headroom for log compaction |
| **Upfront Build & Hardening** | `$0` (Terraform + IAM in 3 days) | **`$91,665`** (2 senior engineers $\times$ 2.5 months @ `$18,333/mo` loaded) | Upfront engineering sunk cost before serving byte 1 |
| **Monthly Compute & Storage** | `$7,958/mo` (ingress + storage + 2 consumer fan-out) | `$4,400/mo` (6 prod brokers + 3 controllers + 3 staging nodes) | Raw VM invoice looks 45% cheaper—the classic build trap! |
| **Monthly Cross-AZ Replication Tax** | Included in vendor per-GB price | **`$3,100/mo`** (`60 MB/s` inter-AZ replication $\approx 155\text{ TB/mo} \times \$0.02/\text{GB}$) | Hidden cloud network charge teams routinely forget to model |
| **Monthly Support + Human On-Call** | `$3,033/mo` (`$1,200` vendor SLA + `0.1 FTE` internal) | **`$8,250/mo`** (`0.45 FTE` for 24/7 rotation, CVE patching, upgrades) | Human operational drag dominates below `$25k/mo` cloud spend |
| **36-Month Total Cost (TCO)** | **`$395,676`** (`$10,991/mo` run rate) | **`$658,665`** (`$91.6k` build + `$15,750/mo` run rate) | **Buy wins by `$262,989`** at `30 MB/s`; **Build wins above `~140 MB/s`** |

Let us trace every underlying number step by step so you can audit any vendor quote:

1. **Raw Throughput & Retention Volume**:
   - Average ingress bandwidth: `15,000 events/s` $\times$ `2 KB` = `30 MB/s` (`240 Mb/s`). Peak ingress: `90 MB/s`.
   - Daily volume: `30 MB/s` $\times$ `86,400 s` $\approx$ `2.59 TB/day`.
   - 7-day hot retention with `3x` replication factor: `2.59 TB` $\times 7 \times 3 = 54.4\text{ TB}$ raw NVMe/EBS storage; with `1.3x` filesystem/segment compaction headroom = **71 TB provisioned**.
2. **Option A — Managed Streaming Vendor Breakdown**:
   - Ingress fee (`$0.04/GB`): `2,590 GB/day` $\times 30\text{ days} \times \$0.04 = \$3,108/\text{month}$.
   - Storage + partition-hour + 2 consumer fan-out egress (`$0.03/GB`): `$4,850/month`.
   - Enterprise support tier + staging environment: `$1,200/month`.
   - Internal maintenance (`0.1 FTE` for Terraform, IAM, schema registry governance): `$1,833/month`.
   - **36-Month Managed Total**: `$10,991` $\times 36 = \mathbf{\$395,676}$.
3. **Option B — Self-Hosted 6-Broker Cluster Breakdown**:
   - Production + staging compute (6 prod `i4i.2xlarge` + 3 staging nodes + 3 quorum controllers): `$4,400/month`.
   - Cross-AZ replication traffic (`30 MB/s` $\times 2$ remote AZ replicas = `60 MB/s` $\approx 155\text{ TB/month}$ at `$0.02/GB` round-trip): **`$3,100/month`**.
   - Initial build, TLS automation, Prometheus alerting, chaos verification (2 senior engineers $\times$ 2.5 months at `$18,333/month` loaded): **`$91,665` upfront**.
   - Ongoing operations, OS/CVE patching, broker upgrades, partition rebalances, and 3:00 AM pages (`0.45 FTE`): **`$8,250/month`**.
   - **36-Month Self-Hosted Total**: `$91,665 + ($15,750` $\times 36) = \mathbf{\$658,665}$.
   - *Break-even insight*: Self-hosting loses badly at `30 MB/s`, whereas at **`300 MB/s`** (`10x` volume), Option A's linear per-GB fees jump above `$85,000/month` (`>$3.0M` over 3 years) while Option B scales to `~$42,000/month` (`~$1.6M`), flipping the decision decisively toward self-hosting.
4. **Exit Migration Drain Time**:
   - Suppose a SaaS vendor caps bulk export API throughput at **`50 MB/s`** (`180 GB/hour`) and you accumulate **`40 TB`** of historical state.
   - Minimum raw drain time: `40,000 GB` $\div$ `180 GB/hour` = `222.2 hours` (**9.3 days** of continuous throttled extraction), proving you *must* maintain a continuous CDC / dual-write pipeline rather than planning a weekend cutover.

## Failure Modes: What Happens When You Skip This

1. **Synchronous SaaS Auth Dependency Without Local Caching → Total Site Blackout**
   - **Trigger**: Application pods call a managed identity vendor's `/userinfo` or token introspection endpoint synchronously on every incoming API request without caching JWKS keys locally. The vendor experiences a 15-minute regional brownout where requests hang for 10 seconds before returning `503`.
   - **Exact Cascade**: At `5,000` incoming RPS, `5,000 * 10 s = 50,000` concurrent hung workers accumulate within seconds, exhausting every Node/Go/JVM worker pool and upstream NGINX `worker_connections`. Even unauthenticated public health checks fail.
   - **Architectural Fix**: Verify stateless JWT signatures locally in memory using cached JWKS keys (`TTL = 12h`, background refresh every `15m`, `stale-if-error = 48h`) and isolate any mandatory vendor network call behind an Envoy bulkhead with a `300ms` timeout and circuit breaker.

2. **Hidden Cross-AZ Network Bill on Self-Hosted Clusters → Budget Blowout**
   - **Trigger**: A team replaces a managed cache/queue with a self-hosted multi-AZ Kafka or Cassandra cluster, pricing only EC2 and EBS volumes while leaving consumers configured to read from random brokers across availability zones.
   - **Exact Cascade**: Every byte written replicates twice across AZ boundaries, and consumers pull across AZs again, multiplying cloud data-transfer charges (`$0.02/GB` round-trip) until network fees exceed compute costs by `2x`.
   - **Architectural Fix**: Enable rack-aware consumer fetching (`client.rack` matching the pod's AZ) and include cross-AZ replication bandwidth explicitly in the pre-pilot cost spreadsheet.

3. **Proprietary Feature Lock-In & Rate-Limited Export → Hostage Renewal**
   - **Trigger**: Developers bind business workflows directly to vendor-specific stored procedures, proprietary query DSLs, or non-exportable password hashes. Three years later, the vendor raises enterprise renewal pricing by `3x` with 60 days' notice.
   - **Exact Cascade**: An emergency migration discovers the vendor's export endpoint enforces a `100 requests/minute` rate limit and omits bcrypt salt metadata, making a clean migration before contract expiry mathematically impossible.
   - **Architectural Fix**: Enforce open wire protocols at the adapter seam, store neutral daily backups in your own object storage bucket, and run an actual **Exit Rehearsal** during the 14-day pilot before signing any annual contract.

4. **Understaffed Self-Hosted Quorum During Upgrade → Split-Brain Data Loss**
   - **Trigger**: The single engineer who built an internal 3-node etcd/Patroni Postgres cluster leaves the company. Six months later, an unfamiliar engineer restarts two nodes simultaneously during an OS patch without checking replication lag or quorum health.
   - **Exact Cascade**: Quorum (`2 of 3`) breaks, stale fencing configurations allow an out-of-date replica to accept writes briefly after force-promotion, and conflicting transaction IDs corrupt downstream financial ledgers.
   - **Architectural Fix**: Never self-host stateful consensus infrastructure unless at least four engineers can execute failover, backup restore, and version upgrade runbooks blindfolded in staging.

## 💡 Tips & Tricks

- **Cost**: Separate **core differentiators** from **undifferentiated heavy lifting**. Build the ranking engine, pricing model, or domain workflow that wins customers; buy commodity queues, transactional email, and baseline APM until your sustained spend exceeds the cost of 1.5 dedicated infrastructure engineers (`~$330k/year`).
- **Operations**: Require a **Game-Day Exit Test** during every vendor pilot. Load `10 GB` of representative data, export all of it back out, verify checksums, and measure the wall-clock duration and egress invoice before approving procurement.
- **Sizing**: Model vendor pricing at **`1x`, `5x`, and `20x` current volume**. Per-seat or per-host pricing can punish headcount growth, while per-event or custom-metric cardinality pricing can explode `10x` from a single buggy client deployment loop.
- **Latency**: Terminate external SaaS webhooks into your own fast edge queue (`API Gateway -> SQS / Kafka` returning `202 Accepted` in `<15ms`) so downstream database maintenance on your side never causes the vendor to disable your webhook endpoint after repeated timeouts.
- **Governance**: Maintain a central **External Dependency Registry** tracking every SaaS and self-hosted cluster's contract renewal date (`90-day` cancellation notice window!), contractual RPS limit, CMEK encryption status, and verified export runbook owner.
- **Safety**: Negotiate contractual rate-limit disclosures, data-export SLAs, and renewal price-cap percentages (e.g., max `5–7%` annual uplift) while you still have leverage *before* production traffic lands on the vendor.

## ⚠️ Edge Cases & Gotchas

- **Cardinality Explosion Billing**: Observability and analytics vendors often charge per unique time-series combination. Passing an unbounded label such as `user_id` or `request_uuid` into a metric tag can spawn 5 million active series in ten minutes, generating a `$50,000` overage bill in a single afternoon. Always enforce metric tag allowlists at your local OTel Collector.
- **Shared Multi-Tenant Noisy Neighbors**: Entry and mid-tier "serverless" managed databases and queues frequently share underlying physical NICs and NVMe queues across customers, causing sudden `p99` latency spikes from `4ms` to `180ms` at top-of-the-hour cron bursts. Benchmark tail latency over a full 7-day cycle, not a 10-minute afternoon test.
- **Compliance Scope Creep**: Buying a SOC2/HIPAA-certified SaaS vendor does *not* make your integration compliant if developers log PII into vendor error payloads or fail to configure customer-managed encryption keys (CMEK) and regional data residency boundaries.
- **Open-Source License Rug-Pulls**: Self-hosting an "open" database or cache whose maintainer switches from Apache-2.0 to SSPL/BSL can freeze security patch upgrades if your product competes anywhere near the vendor's commercial offering. Track upstream license governance alongside technical benchmarks.
- **DNS & Control-Plane Region Coupling**: A "multi-region" SaaS vendor whose management and token-issuance control plane runs solely in `us-east-1` will still take down your `eu-central-1` deployment during an AWS Virginia outage unless data-plane verification operates completely offline with cached keys.
- **Zombie Dual-Run Costs**: Migrations that stall at 80% completion leave organizations paying for *both* the legacy vendor contract and the new self-hosted cluster simultaneously for 12+ months. Define a hard cutover deadline and automated read/write parity gate before starting any build-to-replace initiative.

## 🧠 Spot the Architecture Flaw

A fintech startup processes **4,000 API requests/second** at peak. To ship faster, they adopt a managed authentication and feature-flag SaaS on a **$1,500/month** Pro plan. Their API Gateway calls the SaaS vendor's `/v1/evaluate-session-and-flags` REST endpoint synchronously on every incoming request (`connect_timeout = 5s`, `read_timeout = 10s`, no local cache). The vendor's SLA guarantees **99.9% monthly availability** and documents a soft account rate limit of **2,500 RPS** before returning `HTTP 429 Too Many Requests` (with a `Retry-After: 2` header, which the startup's SDK automatically retries up to 3 times).

Meanwhile, the startup's logging sidecar forwards every API call with a custom Prometheus metric label `session_trace_id` to an observability SaaS billing `$0.05` per active custom time-series per month.

What blows up operationally and financially under peak load, and how do you redesign the integration?

<details>
<summary>Check your reasoning</summary>

**Four compounding failures destroy both uptime and the monthly budget:**

1. **Guaranteed Rate-Limit Retry Storm**:
   - Peak traffic (**`4,000 RPS`**) exceeds the vendor's **`2,500 RPS`** account quota by `1,500 RPS`.
   - When the vendor returns `429` and the SDK retries 3 times synchronously, outbound demand amplifies toward `4,000 + (1,500 * 3)` = **`8,500 RPS`**, pushing the entire account into hard throttling and rejecting legitimate users.
2. **Composite SLA Multiplication Trap**:
   - Placing a remote `99.9%` external network hop synchronously inside every API call caps your own maximum availability below `99.9%` (allowing `43.8 minutes` of total site blackout per month) while adding `15–40 ms` of cross-network TLS latency to every single request.
3. **Worker & Socket Starvation on Brownout**:
   - With a `10s` read timeout at `4,000 RPS`, a brief vendor latency stall locks up `4,000 * 10` = **`40,000` in-flight sockets and worker threads** within 10 seconds, crashing the API gateway via memory and file-descriptor exhaustion.
4. **Unbounded Metric Cardinality Bankruptcy**:
   - Tagging metrics with unique `session_trace_id` values at `4,000 RPS` creates millions of unique series per hour—easily generating a six-figure observability overage invoice!

**The Principal Fix**:
- Keep both vendors, fix the integration boundary:
  1. Verify session JWTs **locally in memory** using cached public JWKS keys (`TTL = 12h`, `stale-if-error = 48h`, zero per-request network hops).
  2. Replicate feature-flag rulesets asynchronously via streaming SSE/polling every `5 seconds` into local pod memory / **Redis** (evaluating flags in `<0.05 ms` with safe static defaults if the stream drops).
  3. Disable synchronous retries on `429/5xx`, and strip high-cardinality trace IDs from metric labels at your local **OpenTelemetry Collector** (keeping `trace_id` strictly inside sampled spans/logs, never metric dimensions).

</details>

**Related lessons** · [Unit economics and capacity](/architecture/62-unit-economics-and-capacity) · [Circuit breakers and graceful degradation](/architecture/45-circuit-breakers-and-graceful-degradation)
