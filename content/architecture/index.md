---
name: System Design & Architecture
title: System Design & Architecture
description: Design, scale and recover production systems using capacity calculations, engineering case studies and practical design challenges.
category: Systems
icon: "ph:tree-structure"
order: 16
---

# System Design & Architecture

💡 **In plain English**: Every chapter in this track follows the same shape: a story of something that broke, a mental model, exact numeric sizing math, and the failure mode you'll hit if you skip it. The four engineering pillars below (wiring, tech choice, sizing, failure analysis) are the checklist you apply to any design.

Every production outage tells an honest story about physics, math, and missing boundaries. A single user clicking **Buy Now** sends bytes across TLS sockets, reverse-proxy worker pools, stateless compute tiers, connection multiplexers, memory caches, consensus logs, and NVMe disks. When a system collapses at peak load, it almost never fails because the team picked an unpopular programming language. It fails because 60 application pods opened 1,500 connections against a PostgreSQL primary configured for 200, or because an asynchronous replica served stale checkout state 40 milliseconds after a write, or because a Redis fork doubled memory during a background snapshot and triggered the Linux OOM killer.

This track teaches you to see, wire, size, and break distributed systems the way a Principal Infrastructure Architect does. You will move from back-of-the-envelope demand estimates all the way to multi-region consensus, high-throughput streaming pipelines, and real engineering war stories—without hiding behind vague boxes or hand-wavy slogans.

## What This Track Is & Who You Become

Most system design guides stop at drawing three boxes labeled *Client*, *API*, and *Database*. In real production environments, the space **between** those boxes is where reliability lives or dies.

By completing this curriculum, you shift from drawing whiteboard cartoons to designing **operable production topologies**:

1. **You trace exact network and storage hops**: You know why traffic passes from Cloudflare DNS and CDN edge caches to NGINX or Envoy L7 proxies, into stateless application pools, through PgBouncer transaction multiplexers, and finally onto a primary PostgreSQL instance with streaming WAL replicas and Redis cache-aside clusters.
2. **You name real tools and tune critical operational levers**: You understand what happens when NGINX exhausts `worker_connections`, why Redis `allkeys-lru` behaves completely differently from `noeviction`, when Kafka requires `acks=all` with `min.insync.replicas=2`, and why switching database isolation from `READ COMMITTED` to `SERIALIZABLE` changes lock contention and retry rates.
3. **You prove capacity with concrete numbers**: Before choosing hardware, you calculate peak requests per second (RPS), concurrency via Little's Law, Redis key and allocator overhead in gigabytes, network egress in megabits per second, and disk IOPS with replication and compaction multipliers.
4. **You predict failure cascades before deployment**: You spot deadlocks from unordered row locks, cache stampedes on hot-key expiry, split-brain writes during network partitions, and retry storms that turn a 2-second blip into a 4-hour outage.

## Follow an Order Through a Sharded Topology

Before reading a single chapter, watch how state actually moves across nodes. In the live simulation below, NGINX terminates HTTPS and distributes incoming traffic across two stateless API servers in round-robin order. A data router hashes odd order IDs to Shard A and even order IDs to Shard B. Each primary database commits writes to its local log immediately, while its replica catches up asynchronously.

::network-lab
::

**Try this exact failure experiment** · Click **Write order** twice so orders land on both Primary A and Primary B. Immediately click **Read replica** before copying the log—notice how the replica misses the brand-new order even though the buyer already saw a confirmation screen! Now click **Copy** to advance the replication stream one log entry at a time and read again. Select any node in the diagram to inspect what state it owns and what promises it can safely make.

Once you see that replication gap with your own eyes, trace how [load balancing](/architecture/17-load-balancing) keeps traffic off unhealthy API hosts, inspect how [replication vs clustering](/architecture/23-replication-vs-clustering) protects durability, and see how a complete [e-commerce checkout](/architecture/82-e-commerce-checkout) prevents overselling during a flash sale.

::architecture-browser
## The Beginner-to-Principal System Design Roadmap

**Prerequisites** · Zero programming code is required anywhere in this track. If you understand what a web browser sends in an HTTP request, what a row in a table looks like, and how to multiply rates and percentages, you have everything you need to start at Chapter 01.

Every lesson in this course is built around **four engineering pillars**. Whenever you study a chapter—or design a production system at work—walk through these four steps in order:

| Pillar | The Architect's Question | What You Practice in Every Chapter |
|---|---|---|
| **1. Exact Component Wiring** | *Who connects to whom, and where does state live?* | Tracing synchronous request paths versus asynchronous background streams across CDNs, L4/L7 proxies, stateless workers, connection pools, caches, queues, and storage engines. |
| **2. Technology & Parameter Choices** | *Which battle-tested tool fits, and which knob breaks it?* | Choosing between real systems (PostgreSQL, ScyllaDB, Spanner, Redis, Memcached, Kafka, RabbitMQ, Envoy, NGINX) and setting timeouts, pool limits, quorum sizes, and eviction policies. |
| **3. Back-of-the-Envelope Sizing Math** | *How many servers, gigabytes, sockets, and IOPS does peak load require?* | Translating active users into peak RPS, calculating memory overhead (including metadata and fragmentation), sizing replication bandwidth, and adding N+1 failover headroom. |
| **4. Failure & Deadlock Analysis** | *When this link drops or that queue fills, what cascades?* | Walking Trigger → Cascade → Fix for deadlocks, connection starvation, OOM kills during background snapshots, read-your-own-writes bugs, thundering herds, and split-brain partitions. |

### How to Navigate the Four Modes Above

Use the switcher bar at the top of this curriculum browser to match how you want to study today:

- **Learn (15 Sequential Phases)**: The complete path from **Phase 1 (Foundations)** through **Phase 13 (Cost & Evolution)**, followed by real-world **Case Studies** and **Design Challenges**. Follow this order if you want deep, compounding intuition.
- **Patterns (Phases 2–13)**: Jump straight to architectural building blocks—monoliths vs microservices, SQL vs NoSQL, sharding, Redis caching, Kafka vs RabbitMQ, consensus, circuit breakers, connection pooling, Kubernetes, observability, and rate limiting.
- **Case Studies (Chapters 66–81)**: Study 16 published production architectures from Netflix, YouTube, WhatsApp, Uber, Amazon Dynamo, Google Spanner, Discord, Stripe, Cloudflare, Shopify, and more—examining the exact bottleneck each team hit and the trade-off they accepted.
- **Design Challenges (Chapters 82–101)**: Test yourself against 20 realistic architecture briefs (checkout, payment ledgers, market data, celebrity feeds, ride dispatch, multiplayer games, AI inference clusters, ticket booking). Grab a blank sheet of paper, commit to your write path, calculate peak RPS and storage, identify the first bottleneck, and only then expand the reference architecture to compare your design.

> **Study habit that separates seniors from beginners**: Never accept "we will just add a cache" or "we will scale horizontally" as an answer. Always ask: *What key is cached? How many bytes per entry including overhead? What happens on a cold-cache stampede? Which node holds write authority if the network splits?*

All sizing calculations use realistic illustrative workloads so you can verify every number by hand. Published company case studies analyze specific architectural eras and public engineering reports rather than claiming to represent a company's entire current internal stack.

## Phase 1 · Foundations

| # | Topic | Why It Matters |
|---|---|---|
| 01 | [From users to requests](/architecture/01-from-users-to-requests) | Estimate peak demand before picking infrastructure. |
| 02 | [Latency and throughput](/architecture/02-latency-and-throughput) | Separate response time from completed work. |
| 03 | [Storage and bandwidth](/architecture/03-storage-and-bandwidth) | Size a data pipeline in bytes. |
| 04 | [Bottleneck analysis](/architecture/04-bottleneck-analysis) | Find the first saturated stage. |
| 05 | [Availability budgets](/architecture/05-availability-budgets) | Turn a reliability goal into an operational limit. |
| 06 | [CAP during a partition](/architecture/06-cap-during-a-partition) | Choose which operations can continue when nodes disagree. |

## Phase 2 · Architecture patterns

| # | Topic | Why It Matters |
|---|---|---|
| 07 | [Single deployable applications](/architecture/07-single-deployable-applications) | Start with the simplest reliable transaction boundary. |
| 08 | [Modular monolith vs distributed monolith](/architecture/08-modular-monolith-vs-distributed-monolith) | Keep ownership clear without forced network calls. |
| 09 | [Microservices and extraction](/architecture/09-microservices-and-extraction) | Split a workload with independent scaling needs. |
| 10 | [Layered architecture](/architecture/10-layered-architecture) | Separate transport rules from business rules. |
| 11 | [Hexagonal architecture](/architecture/11-hexagonal-architecture) | Replace external dependencies without rewriting policy. |
| 12 | [Event-driven architecture](/architecture/12-event-driven-architecture) | Decouple producers from independent consumers. |
| 13 | [CQRS and read models](/architecture/13-cqrs-and-read-models) | Build specialized queries without weakening write rules. |
| 14 | [Event sourcing](/architecture/14-event-sourcing) | Rebuild history from immutable business events. |
| 15 | [Serverless execution](/architecture/15-serverless-execution) | Handle bursty jobs with bounded concurrency. |

## Phase 3 · Scaling strategies

| # | Topic | Why It Matters |
|---|---|---|
| 16 | [Vertical vs horizontal scaling](/architecture/16-vertical-vs-horizontal-scaling) | Choose bigger hosts or more copies. |
| 17 | [Load balancing](/architecture/17-load-balancing) | Route uneven work to healthy instances. |
| 18 | [Stateless sessions](/architecture/18-stateless-sessions) | Keep users signed in across replacement hosts. |
| 19 | [Autoscaling and warm capacity](/architecture/19-autoscaling-and-warm-capacity) | Scale before slow startup becomes an outage. |
| 20 | [Backpressure and admission control](/architecture/20-backpressure-and-admission-control) | Reject excess work before it consumes all memory. |

## Phase 4 · Database architecture

| # | Topic | Why It Matters |
|---|---|---|
| 21 | [SQL vs NoSQL](/architecture/21-sql-vs-nosql) | Select storage from access and consistency requirements. |
| 22 | [Indexes and access paths](/architecture/22-indexes-and-access-paths) | Reduce rows examined for a frequent query. |
| 23 | [Replication vs clustering](/architecture/23-replication-vs-clustering) | Distinguish data copies from coordinated membership. |
| 24 | [Sharding vs partitioning](/architecture/24-sharding-vs-partitioning) | Divide ownership without creating hot spots. |
| 25 | [Optimistic vs pessimistic locking](/architecture/25-optimistic-vs-pessimistic-locking) | Prevent lost updates on scarce resources. |
| 26 | [Distributed databases](/architecture/26-distributed-databases) | Price cross-region agreement into write latency. |

## Phase 5 · Caching

| # | Topic | Why It Matters |
|---|---|---|
| 27 | [Cache-aside and invalidation](/architecture/27-cache-aside-and-invalidation) | Balance freshness against repeated database work. |
| 28 | [Redis vs Memcached](/architecture/28-redis-vs-memcached) | Match cache features to failure semantics. |
| 29 | [Browser caches and CDNs](/architecture/29-browser-caches-and-cdns) | Serve immutable assets near the viewer. |
| 30 | [Cache stampedes](/architecture/30-cache-stampedes) | Prevent synchronized misses from exhausting the origin. |

## Phase 6 · Communication

| # | Topic | Why It Matters |
|---|---|---|
| 31 | [REST vs GraphQL vs gRPC](/architecture/31-rest-vs-graphql-vs-grpc) | Choose a contract for the caller. |
| 32 | [WebSockets vs server-sent events](/architecture/32-websockets-vs-server-sent-events) | Pick the simplest live update channel. |
| 33 | [Polling vs webhooks](/architecture/33-polling-vs-webhooks) | Deliver changes across unreliable boundaries. |
| 34 | [Kafka vs RabbitMQ](/architecture/34-kafka-vs-rabbitmq) | Choose replayable history or work distribution. |
| 35 | [Synchronous vs asynchronous work](/architecture/35-synchronous-vs-asynchronous-work) | Define exactly what an acknowledgment promises. |

## Phase 7 · Distributed systems

| # | Topic | Why It Matters |
|---|---|---|
| 36 | [Consistency models](/architecture/36-consistency-models) | Match read guarantees to user promises. |
| 37 | [Consensus and leader election](/architecture/37-consensus-and-leader-election) | Keep a single ordered log through failures. |
| 38 | [Distributed transactions and sagas](/architecture/38-distributed-transactions-and-sagas) | Repair partial completion across services. |
| 39 | [Idempotency and retries](/architecture/39-idempotency-and-retries) | Make repeated attempts safe after ambiguous outcomes. |
| 40 | [Outbox and consumer inbox](/architecture/40-outbox-and-consumer-inbox) | Close the gap between a commit and a publish. |
| 41 | [Ordering and late events](/architecture/41-ordering-and-late-events) | Handle delayed and out-of-order updates. |

## Phase 8 · High availability

| # | Topic | Why It Matters |
|---|---|---|
| 42 | [Failover and health checks](/architecture/42-failover-and-health-checks) | Remove failed instances without triggering a cascade. |
| 43 | [Active-passive vs active-active regions](/architecture/43-active-passive-vs-active-active-regions) | Plan for losing an entire location. |
| 44 | [Disaster recovery and backups](/architecture/44-disaster-recovery-and-backups) | Prove restore time and acceptable data loss. |
| 45 | [Circuit breakers and graceful degradation](/architecture/45-circuit-breakers-and-graceful-degradation) | Stop optional calls from consuming the whole request budget. |

## Phase 9 · Performance

| # | Topic | Why It Matters |
|---|---|---|
| 46 | [Profiling and load testing](/architecture/46-profiling-and-load-testing) | Identify the limiting resource using measurements. |
| 47 | [Connection pools](/architecture/47-connection-pools) | Budget scarce connections across every replica. |
| 48 | [Batching and concurrency](/architecture/48-batching-and-concurrency) | Trade fewer round trips against additional wait. |
| 49 | [Memory and streaming](/architecture/49-memory-and-streaming) | Keep working memory independent of file size. |

## Phase 10 · Infrastructure

| # | Topic | Why It Matters |
|---|---|---|
| 50 | [Virtual machines, containers and Kubernetes](/architecture/50-virtual-machines-containers-and-kubernetes) | Choose the operational boundary your team can support. |
| 51 | [Cloud placement and edge compute](/architecture/51-cloud-placement-and-edge-compute) | Move latency-sensitive work closer to users. |
| 52 | [Canary and blue-green releases](/architecture/52-canary-and-blue-green-releases) | Limit exposure while comparing versions. |
| 53 | [Schema migration without downtime](/architecture/53-schema-migration-without-downtime) | Evolve stored data while old clients remain active. |

## Phase 11 · Observability

| # | Topic | Why It Matters |
|---|---|---|
| 54 | [Metrics and service objectives](/architecture/54-metrics-and-service-objectives) | Detect user pain before infrastructure alarms. |
| 55 | [Structured logs](/architecture/55-structured-logs) | Reconstruct one failed operation without collecting excess data. |
| 56 | [Distributed tracing](/architecture/56-distributed-tracing) | Locate the critical path across concurrent services. |
| 57 | [Incident management](/architecture/57-incident-management) | Restore service and preserve evidence under pressure. |

## Phase 12 · Security and isolation

| # | Topic | Why It Matters |
|---|---|---|
| 58 | [Authentication vs authorization](/architecture/58-authentication-vs-authorization) | Check identity and resource access independently. |
| 59 | [API gateways](/architecture/59-api-gateways) | Centralize transport policy without concentrating domain rules. |
| 60 | [Rate limiting and fairness](/architecture/60-rate-limiting-and-fairness) | Give tenants predictable access during bursts. |
| 61 | [Tenant isolation](/architecture/61-tenant-isolation) | Prevent data leakage and noisy neighbors. |

## Phase 13 · Cost and evolution

| # | Topic | Why It Matters |
|---|---|---|
| 62 | [Unit economics and capacity](/architecture/62-unit-economics-and-capacity) | Compare designs at the same service level. |
| 63 | [Build vs buy](/architecture/63-build-vs-buy) | Include maintenance and exit costs in a platform decision. |
| 64 | [Storage lifecycle and egress](/architecture/64-storage-lifecycle-and-egress) | Remove avoidable bytes without sacrificing recovery. |
| 65 | [Scaling a store from 100 to 100 million users](/architecture/65-scaling-a-store-from-100-to-100-million-users) | Evolve only when a measured constraint changes. |

## Phase 14 · Case studies

| # | Topic | Why It Matters |
|---|---|---|
| 66 | [Netflix and Open Connect](/architecture/66-netflix-and-open-connect) | Reduce long-distance traffic for popular video. |
| 67 | [YouTube and video transcoding](/architecture/67-youtube-and-video-transcoding) | Build a pipeline that can publish useful output early. |
| 68 | [WhatsApp and connection density](/architecture/68-whatsapp-and-connection-density) | Separate connection count from messaging capacity. |
| 69 | [Instagram Explore and ranking](/architecture/69-instagram-explore-and-ranking) | Reduce candidate volume before expensive scoring. |
| 70 | [Uber H3 and spatial indexing](/architecture/70-uber-h3-and-spatial-indexing) | Locate nearby supply without scanning every driver. |
| 71 | [Amazon Dynamo and shopping carts](/architecture/71-amazon-dynamo-and-shopping-carts) | Design conflict handling before accepting concurrent writes. |
| 72 | [Google Spanner and global writes](/architecture/72-google-spanner-and-global-writes) | Understand the cost of consistent global state. |
| 73 | [Discord and hot message partitions](/architecture/73-discord-and-hot-message-partitions) | Control read bursts during a storage migration. |
| 74 | [Spotify Home and personalization](/architecture/74-spotify-home-and-personalization) | Separate recommendation freshness from playback continuity. |
| 75 | [Stripe and ambiguous retries](/architecture/75-stripe-and-ambiguous-retries) | Keep one business intent across network failures. |
| 76 | [Cloudflare and tiered caching](/architecture/76-cloudflare-and-tiered-caching) | Protect origin capacity across many edge sites. |
| 77 | [Airbnb and map search](/architecture/77-airbnb-and-map-search) | Adapt ranking to the way results are displayed. |
| 78 | [LinkedIn and event streams](/architecture/78-linkedin-and-event-streams) | Share changes across independent consumers. |
| 79 | [Dropbox and sync engine migration](/architecture/79-dropbox-and-sync-engine-migration) | Preserve user changes across offline edits and upgrades. |
| 80 | [GitHub Spokes and repository resilience](/architecture/80-github-spokes-and-repository-resilience) | Keep repository replicas usable during repair. |
| 81 | [Shopify and flash sales](/architecture/81-shopify-and-flash-sales) | Control admission before scarce checkout resources saturate. |

## Phase 15 · Design challenges

| # | Topic | Why It Matters |
|---|---|---|
| 82 | [E-commerce checkout](/architecture/82-e-commerce-checkout) | Prevent overselling during a product launch. |
| 83 | [Multi-tenant SaaS](/architecture/83-multi-tenant-saas) | Balance customization with isolation and recovery. |
| 84 | [Banking and payment ledgers](/architecture/84-banking-and-payment-ledgers) | Keep transfers balanced through retries and corrections. |
| 85 | [Trading and market data](/architecture/85-trading-and-market-data) | Separate high-rate quotes from durable order decisions. |
| 86 | [CRM and ERP workflows](/architecture/86-crm-and-erp-workflows) | Coordinate approvals across long-running business processes. |
| 87 | [Social feed and celebrity traffic](/architecture/87-social-feed-and-celebrity-traffic) | Bound fan-out without delaying high-profile posts. |
| 88 | [Real-time chat](/architecture/88-real-time-chat) | Deliver one conversation consistently to multiple devices. |
| 89 | [Live and on-demand video](/architecture/89-live-and-on-demand-video) | Choose segment size under a playback delay budget. |
| 90 | [Ride matching and delivery](/architecture/90-ride-matching-and-delivery) | Assign one available driver despite concurrent dispatch. |
| 91 | [Notification delivery](/architecture/91-notification-delivery) | Control duplicate sends and provider outages. |
| 92 | [Search engine and indexing](/architecture/92-search-engine-and-indexing) | Keep results recent while rebuilding an index. |
| 93 | [URL shortener](/architecture/93-url-shortener) | Keep redirect reads fast while respecting link expiry. |
| 94 | [Public API gateway](/architecture/94-public-api-gateway) | Protect one shared backend from uneven clients. |
| 95 | [Online multiplayer games](/architecture/95-online-multiplayer-games) | Keep authoritative state responsive under network jitter. |
| 96 | [Collaborative editing](/architecture/96-collaborative-editing) | Converge after disconnected edits without losing intent. |
| 97 | [AI inference infrastructure](/architecture/97-ai-inference-infrastructure) | Balance time to first token against throughput. |
| 98 | [IoT and telemetry ingestion](/architecture/98-iot-and-telemetry-ingestion) | Survive reconnect storms without corrupting measurements. |
| 99 | [Analytics and warehouses](/architecture/99-analytics-and-warehouses) | Recompute trustworthy reports from changing source data. |
| 100 | [Ticket booking](/architecture/100-ticket-booking) | Keep seat holds correct at the payment deadline. |
| 101 | [Authentication platform and final review](/architecture/101-authentication-platform-and-final-review) | Design identity, revocation and recovery across regions. |

::
