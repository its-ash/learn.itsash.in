---
title: "Unit economics and capacity"
description: "Compare designs at the same service level."
section: "Cost and evolution"
tags: ["cost and evolution", "usage", "resource totals", "allocated cost", "business unit"]
---

# Unit economics and capacity

💡 **In plain English**: Unit economics asks: “How much does 1 unit of my product cost to operate, and how much revenue does it generate?” Compute cost (CPU, GPU-hours, storage), network egress, third-party fees, and oncall staffing — amortized over your revenue per user. The trade-off: 3× more infra vs a redesign that saves $30,000/month AND cuts user abandonment by 12% is usually not an infra decision — it's a UX and product economics question.

Suppose an infrastructure team proudly announces they cut monthly cloud spend by 30%—from `$60,000` down to `$42,000`—by shrinking the production checkout Kubernetes cluster from 36 nodes to 18 nodes and running CPUs "efficiently" at 83% average utilization.
Finance applauds for two weeks.
Then the monthly P&L closes: during evening traffic peaks, p99 checkout latency spiked from `130 ms` to `4,100 ms`, gateway retries tripled internal RPC chatter, and frustrated shoppers abandoned carts—dropping completed monthly orders from `3,000,000` to `2,350,000`.
Not only did the company vaporize **`$1,100,000` in gross merchandise profit** to "save" `$18,000` on EC2—their actual **infrastructure cost per completed order stayed almost identical (`$0.0179` vs `$0.0200`)** while customer churn soared!

A Principal Architect never optimizes raw monthly cloud bills or vanity ratios like "cost per HTTP request" in isolation.
You engineer **Fully Loaded Cost per Successful Business Outcome at an Equivalent Service Level Agreement (SLA)**—for instance, *total dollars per 1,000 settled orders at 99.95% availability, RPO = 0, and p99 < 180 ms*.
True unit economics incorporates diurnal peak multipliers, Kingman queueing headroom, `N+1` Availability Zone failover buffers, cross-AZ network taxes, observability overhead, and on-call engineering toil—and attributes marginal consumption per tenant so heavy "whale" integrations cannot silently bankrupt your gross margins while hiding behind healthy fleet averages.

::request-flow{notes="Count unique successful outcomes separately from attempts.|Measure storage, compute and network consumption.|Assign direct and shared costs consistently.|Divide total cost by the outcomes delivered." actions="Measure,Price,Divide,Allocate,Divide" fork="2" branch="Shared costs" reason="Allocate overhead" steps="Usage/Resource totals/Allocated cost/Business unit"}
::

::scale-bars{title="Cost per settled order before vs after the cut" bars="Baseline at 3M orders,89.5,$0.0179|After the 30% node cut,100,$0.0200|Per-1k-requests view,45,45% cheaper that month only"}
::

### Quick Thought Experiment

Last month your platform spent `$20,000` handling `1,000,000,000` HTTP requests (`$0.020 per 1,000 requests`) and settled `1,000,000` orders (`$0.020 per order`).
This month, a buggy mobile app release introduces a `250 ms` retry loop: HTTP requests jump `3×` to `3,000,000,000`, autoscaling raises your cloud bill to `$27,000`, and retry congestion drops settled orders to `900,000`.
Did your infrastructure unit economics **improve by 55%** (`$0.009 per 1,000 requests`) or **degrade by 50%** (`$0.030 per order`)?

<details>
<summary>Check your reasoning</summary>

**They degraded by 50% (`$0.020 → $0.030` per settled order)!**

Dividing cloud spend by raw HTTP requests, RPCs, or Kafka messages rewards retry storms, polling bugs, and chatty N+1 microservice architectures with fake "efficiency gains." Customers pay for **unique, deduplicated business outcomes** (settled orders, delivered messages, processed payrolls), never for internal retry attempts.
Always anchor FinOps denominators on committed business outcomes at a verified SLA!

</details>

## Production Topology & Component Wiring

A production capacity-planning and FinOps attribution architecture measures per-tenant resource consumption asynchronously from live runtime telemetry and reconciles it penny-for-penny against cloud billing exports—with zero added latency on the customer request path.

1. **Outcome vs. Attempt Telemetry Tagging (Envoy + Domain Services + OTel)**:
   - Services maintain strict counter separation between **Attempted Operations** (every inbound HTTP call, retry, cache refresh, and bot hit) and **Unique Committed Business Outcomes** (emitted once upon idempotent transaction commit, e.g., `ledger.order_settled`).
   - At request or background-job completion, an async telemetry hook records a lightweight usage envelope keyed by `(tenant_id, pricing_tier, workload_class, cell_id)` measuring **CPU milliseconds, response egress bytes, Postgres buffer/IOPS weight, S3 storage delta, and third-party/LLM token consumption**.
2. **Cluster & Network Metering Daemon (OpenCost / Kubecost + eBPF Flow Accounting)**:
   - Node-local Kubernetes agents join Linux cgroup CPU/RAM actuals, pod `requests` reservations, persistent EBS/NVMe volume allocations, and eBPF socket byte counters (distinguishing free same-AZ traffic from billed `$0.01/GB` each-way cross-AZ traffic!) against live Reserved, Savings Plan, Spot, and On-Demand rate cards.
   - **Unallocated Idle Cluster Slack** (e.g., over-requested pod CPU or AZ failover buffer) is surfaced explicitly rather than hidden.
3. **Billing Reconciliation & Multi-Tenant Cost Allocator (FinOps FOCUS / AWS CUR → ClickHouse)**:
   - Nightly cloud Cost and Usage Reports (normalized to the open **FinOps FOCUS** specification) land in S3 and ingest into ClickHouse / BigQuery.
   - An allocation pipeline joins **direct tagged costs** (dedicated Silo RDS instances, per-tenant S3 prefixes) with **proportional shared-pool costs** (splitting shared RDS primaries, Redis clusters, Kafka brokers, NAT Gateways, and 10% observability overhead across tenants weighted by their measured peak-hour CPU + IOPS + bandwidth share).
4. **Workload-Aware Autoscaling & Commitment Engine (Karpenter + KEDA + Savings Plan Planner)**:
   - `24/7` daily trough capacity (`P10` baseline) is covered `75–80%` by 1-year **Compute Savings Plans** running on **ARM64 (`Graviton4` / `Axion`)** nodes.
   - Diurnal daytime surges autoscale within `35 seconds` via **Karpenter** driven by **KEDA RPS / queue-lag metrics** (never lagging 5-minute CPU averages that react *after* p99 latency already breached!), while stateless async batch pools (`P2` OCR, exports, ETL) harvest diversified **Spot instances** at `65–75%` discounts.

## Technology Choices & Critical Parameters

Engineering margins rarely collapse because of raw vCPU list prices; they collapse from queueing-utilization cliffs, serverless crossover traps, hidden AWS NAT/cross-AZ network multipliers, and unpriced whale tenants.

| Economic Vector / Lever | Architectural Sweet Spot | Critical Operational Parameters & Thresholds | What Destroys Unit Economics or SLA |
| :--- | :--- | :--- | :--- |
| **Safe Utilization Target (`ρ`) & AZ Failover Rule** | Non-linear Kingman queueing curve (`wait ∝ ρ / (1 - ρ)`) + `Z`-zone survival | Across `Z = 3` AZs, daily peak utilization must stay **`≤ Max_Safe_Ceiling × (Z - 1) / Z`**: **`50–56%` peak CPU** for synchronous APIs (`84%` if 1 AZ dies); **`45–50%`** for OLTP DB primaries; **`85%`** for async batch queues. | Running a 3-AZ synchronous tier at `78%` peak CPU saves 25% on paper—until 1 AZ drops and surviving nodes hit **`78% × (3/2) = 117%` load**, causing instant queueing collapse and a multi-hour SEV0 blackout! |
| **Serverless vs. Reserved Containers** | Spiky `< 15–20%` duty cycle → Serverless (Lambda / Workers); steady traffic → ARM64 K8s | Economic crossover typically hits around **`1,200–2,500 sustained RPS`** (`100–200 ms` execution, `512 MB–1 GB` RAM); target `75%` Savings Plan coverage on baseline trough. | Serving `25,000 sustained RPS` (`200 ms, 1 GB`) on AWS Lambda costs **`~$88,000/month`**, whereas `24` reserved `c7g.2xlarge` Graviton nodes handle the exact load at 55% CPU for **`~$4,600/month` (`19×` cheaper)**! |
| **Cross-AZ & Egress Networking** | Same-AZ locality + Free VPC Gateway Endpoints | K8s / Envoy **Topology-Aware Routing**; Kafka **`client.rack` follower fetching**; Postgres read-replica AZ pinning; **VPC Gateway Endpoints** (`$0/GB`) for S3 & DynamoDB. | Pulling `500 MB/s` of S3 blobs / Docker images through an AWS **NAT Gateway (`$0.045/GB` processing + `$0.02/GB` cross-AZ)** + unpinned 3-AZ Kafka consumers quietly burns **`$60,000+/month`** in pure network tax! |
| **Storage Temperature Tiering** | Hot Working Set (RAM) → Warm OLTP (NVMe/`gp3`) → Cold Lakehouse (S3 Parquet) | Redis `hit_ratio ≥ 90%` with strict TTLs; Postgres range-partitioned tables detaching partitions `> 90 days` into `zstd`-compressed **S3 Parquet / Iceberg (`$0.023/GB-mo`)**. | Retaining `20 TB` of multi-year immutable audit/webhook logs inside Multi-AZ Provisioned-IOPS RDS + 35-day automated backups costs **`$15,000+/month`** vs **`$115/month`** (`5:1` compressed) in S3! |
| **Observability Tax Budget** | Bounded telemetry spend relative to production compute | Target **Total Observability Cost `≤ 8–12%` of Production Infra Bill**; enforce Prometheus active-series caps, `INFO` 2xx log sampling, and `2.5%` hybrid tail-sampled tracing. | Unsampled `DEBUG` JSON logs + high-cardinality SaaS APM custom metrics (`user_id` tags) routinely eclipse **150–300% of the actual EC2 + RDS production bill**! |

## Capacity & Sizing Math

Let us work through a complete **Fully Loaded Unit Economics & Whale-Attribution Model** for a B2B commerce platform settling **30,000,000 unique orders/month** (`11.57 orders/sec` monthly average, `4×` daily peak = `46.3 orders/sec`, with a `20:1` browse-to-order API ratio = **`925 peak API RPS`**) under a **99.95% availability, RPO = 0, p99 < 150 ms SLA**:

| Step / Cost Component | Capacity Formula & Multipliers | Monthly Dollar & Unit Numbers |
| :--- | :--- | :--- |
| **1. Peak + AZ-Survival Fleet Capacity** | `231 avg API RPS × 4× diurnal peak (925 RPS) × (1 / 0.55 queueing ceiling = 1.82×) × (3 / 2 single-AZ survival = 1.5×)` | Must provision **`2,525 RPS` healthy cluster capacity** (**`10.9×` monthly average RPS**!) |
| **2. Compute Tier (3 AZs, ARM64)** | `12 × c7g.xlarge` (`4 vCPU, 8 GB` Graviton baseline under 1-yr Compute Savings Plan @ `$74/mo`) + Karpenter daytime peak + Spot async workers (`$290/mo`) | **`$1,178 / month`** |
| **3. Stateful Data Tier (RPO = 0, 3 AZs)** | Multi-AZ PostgreSQL `r7g.2xlarge` Primary + Sync Standby + 1 Read Replica + `2 TB gp3` SSD + WAL S3 PITR backups (`$2,280/mo`) + 2-AZ HA Redis `r7g.large` (`$360/mo`) | **`$2,640 / month`** |
| **4. Network, Edge & Shared Overhead** | Cloudflare/ALB ingress, `1.8 TB` cross-AZ DB replication, S3 VPC Gateway Endpoint (`$0`), OTel/Tempo/Prometheus observability (`11%` = `$580`), staging/CI allocation (`$440`) | **`$1,582 / month`** → **Total Cloud Infra = `$5,400 / month`** |
| **5. Fully Loaded Unit Cost per Order** | Infra `$5,400/mo` + `0.25 FTE` amortized SRE/on-call maintenance (`$4,500/mo`) = **`$9,900/mo` total operating cost** ÷ `30,000,000` settled orders | **`$0.18` raw infra (`$0.33` fully loaded) per 1,000 settled orders** |

**Now Look at Per-Tenant Gross Margin Attribution**:
Suppose `500` merchants each pay a flat **`$299/month` subscription** (`$149,500/mo` revenue → `96.4%` blended cloud gross margin!).
Yet per-tenant OTel attribution reveals **Merchant #4 ("AggressiveSync Corp")** hammers uncached inventory filter endpoints at `600 RPS` (`65%` of total peak API & DB replica capacity!) while settling only `1,200` orders/month:
- **499 Normal Merchants**: Pay `$149,201/mo`, consume `$1,890/mo` infra (**`+98.7%` gross margin**).
- **Merchant #4 Alone**: Pays `$299/mo`, drives **`65% × $5,400 = $3,510/mo`** in peak sizing cost (**`-$3,211/mo` loss = `-1,074%` gross margin**!), completely invisible in fleet-wide averages!
  Capping flat-tier API RPS and moving Merchant #4 to cached webhooks or usage-metered API pricing recovers `$3,510/mo` (`65%` of total fleet capacity) overnight.

## Failure Modes: What Happens When You Skip This

1. **Kingman's Queueing Cliff + Retry Cost Spiral ("Cutting Nodes Increased Our Bill")**:
   - *Trigger*:
     Management mandates raising cluster CPU utilization from `50%` to `88%` by terminating 40% of API and database replica capacity.
   - *Exact Cascade*:
     By Kingman's approximation, mean queueing wait time scales with **`ρ / (1 - ρ)`**: moving from `ρ = 0.50` (`0.5 / 0.5 = 1×` service time) to `ρ = 0.88` (`0.88 / 0.12 = 7.33×` service time—and `> 20×` at p99 during micro-bursts!) pushes downstream latency past Envoy and mobile SDK `2s` timeouts.
     Automatic client retries triple inbound RPS, triggering emergency On-Demand autoscaling and cross-AZ fallback queries that **increase the monthly bill by 25%** while dropping completed checkouts by 18%!
   - *Architectural Fix*:
     Respect the non-linear queueing knee: cap synchronous OLTP/API peak utilization at **`50–60%`**, enforce retry budgets (`≤ 20%`), and squeeze `85–90%` high-utilization savings exclusively out of **asynchronous, latency-insensitive batch worker pools**!

2. **Apples-to-Oranges Architecture Comparisons ("The Fake 6× Cheaper Database")**:
   - *Trigger*:
     During an architecture review, Team A proposes a single-node self-managed PostgreSQL VM on local ephemeral NVMe (`$420/month`) as "6× more cost-effective" than Team B's 3-AZ synchronous-standby + read-replica + continuous WAL-archived RDS deployment (`$2,520/month`).
   - *Exact Cascade*:
     Leadership picks Design A.
     Eight months later, one failed host motherboard causes **14 hours of total downtime** (`98.0%` monthly availability vs `99.95%` contractual SLA) and permanently loses 4 hours of committed customer orders (`RPO = 4h`), triggering **`$340,000` in enterprise SLA breach refunds and churn**—135 years' worth of the `$2,100/month` difference!
   - *Architectural Fix*:
     **Never compare candidate designs across unequal SLAs.** Force every design proposal to price the exact infrastructure required to hit the **same availability (`99.95%`), durability (`RPO = 0`), recovery (`RTO < 2 min`), and p99 latency (`< 150 ms`)**—plus amortized operational on-call hours!

3. **Premature Commitment Lock-In Before Architectural Right-Sizing**:
   - *Trigger*:
     Seeing a `$90,000/month` Intel RDS & EC2 bill, Finance buys a **3-Year No-Upfront Instance-Specific Reserved Instance** commitment covering `100%` of peak capacity to capture a `54%` discount (`$41,400/mo` locked for 36 months).
   - *Exact Cascade*:
     Two weeks later, a Staff Engineer adds two missing `(tenant_id, status)` composite SQL indexes and enables Redis caching, dropping actual database & compute CPU demand by **`80%`**—and switches containers to ARM64 Graviton!
     Because instance-locked RIs cannot shrink total committed dollar volume or cross CPU architectures cleanly, the company stays trapped paying `$41,400/mo` for idle ghost capacity that should have cost **`$9,500/mo`**!
   - *Architectural Fix*:
     Follow the strict FinOps sequence: **(1) Measure & Eliminate Waste** (indexes, caching, S3 VPC endpoints, log sampling) → **(2) Right-Size & Migrate to ARM64/Spot** → **(3) Commit Flexible 1-Year Compute Savings Plans** covering only **`70–80%` of the post-optimization 24/7 baseline trough**.

4. **Unbounded AI / Third-Party Marginal COGS Inversion**:
   - *Trigger*:
     A SaaS launches an `"Unlimited AI Assistant"` bundled free inside a `$49/month` flat seat license, calling a frontier LLM (`$10 / 1M output tokens`) with full 40-page workspace context stuffed into every turn and zero token/dollar budget guardrails.
   - *Exact Cascade*:
     Power users and automated browser scripts send 400 messages/day, burning **`$620/month` in raw LLM API COGS per `$49/month` seat**.
     The faster the sales team signs new customers, the faster company cash burn accelerates toward insolvency!
   - *Architectural Fix*:
     Treat every external metered API (LLMs, SMS OTPs, KYC checks, maps) as **linear variable COGS**: enforce deterministic **prompt-prefix caching** (`50–80%` input discount), **exact/tenant-scoped hash caching**, **tiered model routing** (85% of turns handled by a `15×` cheaper small/flash model, escalating only complex turns), and hard **per-seat monthly token/dollar budgets** baked into product tiers.

## 💡 Tips & Tricks

- **Cost (Zero-Risk 30% Win)**: Compile multi-arch (`linux/arm64`) container images and switch stateless services, Redis, Kafka, and PostgreSQL to **ARM64 cloud instances (AWS Graviton4 `c8g`/`r8g`, GCP Axion, Azure Cobalt)**.
  It delivers a **`25–40%` better price-performance ratio** with more predictable per-core latency (no SMT hyperthreading neighbor jitter!) and zero change to your HA architecture.
- **Networking (Kill the Kafka Cross-AZ Multiplier)**: In a 3-AZ Kafka cluster (`replication.factor = 3`), `100 MB/s` of producer events easily balloons into **`500 MB/s` of billed cross-AZ traffic (`~$26,000/month`)** when producers cross AZs to partition leaders, leaders replicate to 2 remote AZs, and 3 consumer groups fetch across AZs from leaders!
  Enable **`compression.type = zstd`** (`3–5×` byte reduction) and configure **Rack-Aware Follower Fetching (`broker.rack` + consumer `client.rack`)** so consumers read for **`$0/GB`** from the replica in their own Availability Zone!
- **Kubernetes Sizing**: Set Kubernetes pod **CPU `requests`** to your actual P95/P99 baseline usage, **omit restrictive CPU `limits`** on latency-sensitive multi-threaded services (Linux CFS quota throttling induces artificial `100 ms` latency stalls even when 6 other cores on the node sit completely idle!), and set **Memory `requests == limits`** equal to peak working set + 25% headroom so pods never get evicted unpredictably under node memory pressure.
- **Storage**: Switch standard AWS EBS `gp2` volumes to **`gp3`** (decoupling baseline `3,000 IOPS` and `125 MB/s` throughput from disk GB size at ~20% lower base price/GB) and enable **S3 Intelligent-Tiering / Lifecycle policies** on buckets holding backups, traces, and exports so untouched 30-day+ objects drop automatically from `$0.023/GB` to `$0.004/GB` (`82%` cheaper).
- **Governance**: Expose **Unit Cost Diffs in Engineering Pull Requests & Dashboards**.
  When developers see `"Checkout Service: $0.18 → $0.29 per 1,000 orders (+61% after deploy #4821)"` right next to latency and error rate on their Grafana service home dashboard, architectural regressions (like an accidental N+1 query or uncompressed S3 write) get fixed the same day instead of shocking Finance 45 days later!

## ⚠️ Edge Cases & Gotchas

- **Multi-Cloud Egress Bankruptcy**: Splitting an active request path where your Kubernetes API pods run in **GCP** while querying a primary database or S3 data lake left behind in **AWS** incurs public internet cloud egress fees (**`$0.08–$0.09 per GB`**—`8×` higher than cross-AZ and `∞×` higher than same-AZ!), plus `+15–40 ms` WAN RTT!
  Keep chatty synchronous compute and data tiers co-located inside the same cloud region and AZ!
- **Serverless Cold-Start Provisioned Concurrency Paradox**: Teams pick AWS Lambda to "pay only per millisecond used," hit `1.8-second` JVM/.NET/VPC cold-start spikes at p99, and turn on **Provisioned Concurrency** sized for daily peak across 25 microservices—accidentally paying **`24/7` higher fixed rates than reserved EC2/EKS containers** while still suffering Lambda's 15-minute execution and payload caps!
- **NAT Gateway Per-GB Processing Tax on Internal Cloud APIs**: Even traffic staying *100% inside the same AWS region* (e.g., private EKS pods uploading terabytes of ML checkpoints or WAL backups to `s3.us-east-1.amazonaws.com` or querying `dynamodb.us-east-1.amazonaws.com`) routes through your public **NAT Gateway at `$0.045/GB`** if you forget to attach a two-line **VPC Gateway Endpoint** (`$0.00/GB`) to your private subnet route tables!
- **Spot Instance Correlated Reclamation Storms**: Running `100%` of stateless API pods on Spot instances from **one single instance type (`c6i.2xlarge` in `us-east-1a`)** works fine for months—until Black Friday morning when on-demand EC2 customers claim `c6i` capacity and AWS reclaims **all 40 of your pods simultaneously with a 2-minute warning**!
  Restrict Spot to fault-tolerant async batch workers (or `< 30%` burst slice of stateless tiers) using Karpenter across **10+ diversified instance families/sizes across 3 AZs**.
- **Ignoring Engineering Maintenance Toil in Build-vs-Buy Math**: Replacing a `$1,800/month` managed Kafka or observability service with a "free open-source" self-hosted cluster on `$700/month` of raw EC2 VMs is a **massive net financial loss** if keeping it patched, upgraded, and un-wedged at 3 AM consumes `25%` of a `$220,000/year` Senior SRE (`$4,580/month` in engineering opportunity cost → `$5,280/mo` true cost vs `$1,800/mo`!).
  Self-host only once scale crosses the clear `$10k–$30k+/month` managed-markup inflection point.

## 🧠 Spot the Architecture Flaw

A B2B document-intelligence SaaS sells an **"Unlimited AI Extraction Plan" for `$99/month`** across **1,000 paying business accounts** (`$99,000/month` ARR).
Finance flags an emergency: monthly cloud + AI infrastructure costs just hit **`$114,000/month`** (**`-15.1%` negative gross margin!**) across `4,000,000` processed PDFs/month.

**Current `$114,000/mo` Spend Breakdown**:
- **3-AZ EKS Compute**: `24 × m6i.2xlarge` Intel nodes running at **`54%` daily peak CPU** (`$7,200/mo` On-Demand).
- **AWS NAT Gateway & Cross-AZ Data Transfer**: Private workers download `50 MB` PDFs from S3, stream uncompressed chunks through a 3-AZ Kafka cluster (consumers reading without `client.rack`), and upload extracted artifacts back to S3 (`$31,000/mo`).
- **Frontier LLM API Calls**: Every PDF page hits a frontier reasoning LLM (`$0.019/doc` average, zero content-hash deduplication or prompt caching).
  Telemetry reveals **12 automated enterprise aggregator accounts (`1.2%` of customers)** submit **`2,600,000` of the `4,000,000` monthly PDFs** (`$75,800/mo` total LLM bill).

**The CTO's Proposed Rescue Plan**:
1. Halve the 3-AZ EKS cluster from `24` nodes down to `12` nodes (*"average CPU is only 28%, and peak is 54%!"*) to save `$3,600/mo`.
2. Immediately purchase a **3-Year No-Upfront EC2 Instance Reserved Instance** contract on those `12 × m6i.2xlarge` Intel nodes.

Explain mathematically why the CTO's plan will **trigger an immediate SEV1 outage while leaving the company deeply unprofitable**—and specify the **4 Principal Architect moves** that flip this business from `-$15,000/mo` loss to **`+$70,000+/mo` gross profit (`> 70%` gross margin)** at a *higher* SLA.

<details>
<summary>Check your reasoning</summary>

**Why the CTO's Plan Implodes**:
1. **Guaranteed Daily Queueing Collapse & AZ-Failure Blackout**:
   Halving `24` nodes (running at `54%` daily peak CPU) down to `12` nodes pushes daily peak demand to **`2 × 54% = 108%` CPU (`ρ = 1.08 > 1.0`)**—guaranteeing multi-second queueing timeouts every single afternoon!
   Worse, if 1 of the 3 AZs fails (`8` surviving nodes), load hits **`162%` CPU**, taking the entire platform dark—all to chase `$3,600/mo` (**`3.1%`** of the `$114k` bill)!
   And locking into 3-year instance-pinned Intel `m6i` RIs blocks migrating to `30%+` cheaper Graviton4 nodes.

**The 4 High-Leverage Principal Architect Moves (`$114,000/mo → ~$27,500/mo` COGS, `> 72%` Gross Margin)**:
1. **Erase the `$31,000/mo` Network Tax (`Saves ~$27,500/mo` in 1 afternoon)**:
   Attach a **free AWS S3 VPC Gateway Endpoint** to private worker subnets (eliminating `$0.045/GB` NAT Gateway fees on `4M × 50 MB` PDF transfers instantly!) and enable **`zstd` compression + `client.rack` local-AZ follower fetching** on Kafka.
2. **Fix Whale Unit Economics & Tier Boundaries (`Eliminates ~$49,400/mo` uncompensated COGS or adds `$60k+/mo` ARR)**:
   Those `12` automated API whales (`1.2%` of accounts) consume `65%` of total volume (`2.6M docs × $0.019 = $49,400/mo` in LLM COGS alone!) while paying `12 × $99 = $1,188/mo` (**`-$48,212/mo` negative margin**!).
   Replace "Unlimited" on the `$99/mo` plan with a generous **`2,500 docs/month` fair-use quota** (covering `98.8%` of normal customers comfortably at `≥ 75%` gross margin) and graduate high-volume API aggregators onto a **usage-metered Enterprise API plan (`$0.035–$0.05/doc`)**.
3. **SHA-256 Content-Hash Deduplication + Tiered Model Routing (`Cuts remaining LLM spend by ~60%`)**:
   Cache extraction results by `(tenant_id, sha256_file_hash, schema_version)` so re-submitted/duplicate documents cost `$0`, enable static system-prompt prefix caching, and route standard structured forms (`85%` of traffic) to a compact fine-tuned/flash model (`12×` cheaper), escalating to the frontier reasoning model only when field confidence scores fall below `0.92`.
4. **Right-Sized 3-AZ Compute on Graviton4 + Spot Batch Split (`Saves ~$3,400/mo` *with* full AZ survival)**: Keep synchronous API pods safely at `≤ 55%` peak 3-AZ headroom on **Graviton4 (`c8g`/`m7g`)** covered by a flexible **1-Year Compute Savings Plan** on the 24/7 trough, and move asynchronous PDF/OCR worker pods onto **Karpenter diversified Spot instances** (`70%` discount).

</details>
