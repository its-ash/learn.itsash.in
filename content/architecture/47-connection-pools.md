---
title: "Connection pools"
description: "Budget scarce connections across every replica."
section: "Performance"
tags: ["performance", "request", "pool wait", "borrowed connection", "release"]
---

# Connection pools

💡 **In plain English**: A pool is a fixed set of reusable connections that a fleet of app pods shares to talk to a slow database. It's the #1 most expensive shared resource because every extra connection burns ~10 MB of DB process memory. Size by Little's Law (concurrent_ops × duration), not "one per thread".

Here is one of the most counterintuitive physical truths in backend infrastructure: **a 16-core PostgreSQL server completes MORE transactions per second with 40 active connections than with 600 active connections.**

Newcomers picture database connections like weightless HTTP headers—if 20 connections per microservice pod works nicely, surely 100 per pod across 30 autoscaled pods (`3,000` connections) makes the platform five times faster!

In reality, every direct PostgreSQL backend connection forks a dedicated OS process consuming **5–15 MB of private RSS RAM**, scanning shared lock structures (`ProcArray`), thrashing CPU L3 cache lines, and forcing the Linux kernel into thousands of context switches per millisecond.

Long before PostgreSQL rejects sockets with `FATAL: sorry, too many clients already`, transaction throughput drops down a steep contention cliff.

And the day a routine rolling deployment overlaps old draining pods with new `maxSurge` pods—or an autoscaler scales your stateless tier from 20 pods to 50 pods during a marketing spike—your fleet blows past `max_connections` and knocks out production.

A Principal Architect budgets connections **backward from database CPU cores down to peak overlapping application replicas**, multiplexes thousands of idle client sockets onto a few dozen active database processes via transaction poolers, and treats **holding a borrowed database connection across an external HTTP call** as a severity-1 architectural bug.

::request-flow{notes="Set a deadline for acquiring a connection.|Measure time spent waiting separately from query time.|Release before calling unrelated remote services.|Return capacity even on errors or cancellation." actions="Borrow,Acquire,Return,Expire" fork="2" branch="Timeout" reason="Pool deadline exceeded" steps="Request/Pool wait/Borrowed connection/Release"}
::

::scale-bars{title="Peak-deploy connection storm: backends vs max_connections" bars="Naive pool 10 direct x 60 pods,100,600 sockets vs 300 cap|Direct pool 4 x 60 pods,97,290 backends vs 300 cap|PgBouncer pool 16 x 60 pods,20,60 backends vs 300 cap"}
::

**Quick thought experiment** · Your checkout handler opens a database transaction (`BEGIN`), locks the buyer's cart row (`SELECT ... FOR UPDATE`, `2 ms`), calls the external Stripe HTTPS API to capture funds (`350 ms`), updates order status (`UPDATE orders ...`, `2 ms`), and commits (`COMMIT`). Your pod's connection pool holds `20` connections. What is the hard mathematical ceiling on checkout RPS for this pod—even when pod CPU is 3% and PostgreSQL CPU is 2%—and what happens to `GET /profile` (`1 ms` read query) when Stripe lags to `2,000 ms`?

<details>
<summary>Check your reasoning</summary>

Each checkout monopolizes a database connection for $2 + 350 + 2 = \mathbf{354\text{ ms}}$ (`0.354 s`) while spending **98.9% of that duration doing zero database work** waiting on Stripe! By Little's Law ($\lambda = L / W$), a 20-slot pool caps max throughput at $20 / 0.354 = \mathbf{56.5\text{ RPS}}$. When Stripe slows to `2,000 ms`, max throughput collapses to $20 / 2.004 = \mathbf{9.98\text{ RPS}}$—and every unrelated `1 ms` `GET /profile` request sharing that 20-connection pool starves behind checkout threads! Break the transaction into **Phase 1**: Insert `PENDING` order & **release connection** (`3 ms`) → **Phase 2**: Call Stripe with an [idempotency key](/architecture/39-idempotency-and-retries) (**0 DB connections held!**) → **Phase 3**: Borrow a connection for `3 ms` to mark `PAID`. Throughput on the exact same 20-connection pool jumps from **56 RPS to `3,300+ RPS`**!

</details>

## Production Topology & Component Wiring

To bridge elastic stateless fleets (dozens of Kubernetes pods or thousands of serverless workers) with the tight concurrency sweet spot of relational storage engines, production architectures deploy **two-tier connection pooling with workload bulkheads**:

### 1. In-Process Application Client Pool (HikariCP / `pgxpool` / SQLAlchemy QueuePool)
Lives inside each stateless application process.
- Eliminates TCP 3-way handshake + TLS 1.3 negotiation + SCRAM-SHA-256 password hashing (`10–35 ms` of pure overhead per unpooled query!) by maintaining a **fixed-size pool** (`minimumIdle == maximumPoolSize`, e.g., `10–15` warm sockets per pod connected to PgBouncer).
- Enforces a fast **borrow acquisition deadline** (`connectionTimeout = 250ms–500ms`) so overloaded pods shed excess load cleanly rather than queueing 1,000 threads for 30 seconds, plus a jittered **`maxLifetime` (`15–25 minutes`)** to rotate connections gracefully across DNS/LB updates.

### 2. Multiplexing Transaction Pooler Tier (PgBouncer / AWS RDS Proxy / ProxySQL / Vitess VTGate)
Sits between application pods and the database engine (deployed as an HA proxy cluster or per-node DaemonSet/sidecar) configured in **`pool_mode = transaction`**:
- Terminates **3,000+ persistent application sockets** inside a lightweight C event loop costing just **`~2 KB` RAM per client connection** (`6 MB` total for 3,000 sockets!).
- Assigns a real PostgreSQL backend connection **exclusively for the `1–6 milliseconds` between `BEGIN` and `COMMIT`** (or a single autocommit statement). The microsecond `COMMIT` finishes, PgBouncer returns the backend server connection to its internal pool to execute a transaction for a completely different pod, while keeping both pods' TCP sockets warm!
- Achieves **`30:1` to `100:1` connection multiplexing**, shielding PostgreSQL from connection churn, memory bloat, and lock-table contention while cleanly queueing microsecond bursts.

### 3. Role-Isolated Workload Bulkheads & Break-Glass Reserves
Never let every service share a single undifferentiated connection budget! Partition database concurrency explicitly across separate PgBouncer pools and PostgreSQL `ROLE ... CONNECTION LIMIT` quotas:
- **Tier-0 OLTP Write/Checkout Pool**: `48` active server connections on Primary.
- **Background Cron / Batch / Export Pool**: Hard-capped at `8` server connections (slow 200 ms analytics jobs queue behind *each other* inside their 8-slot lane without ever touching the 48 OLTP checkout slots!).
- **DDL Migration & Replication Reserve**: `10` connections (`wal_senders` + Debezium CDC + schema runner).
- **Emergency DBA Break-Glass (`superuser_reserved_connections = 5`)**: Guarantees an SRE can always connect via `psql` during a total connection storm to inspect `pg_stat_activity` and kill rogue queries!

### 4. Primary vs Read-Replica Pool Routing
Read-heavy endpoints tolerant of `50–500 ms` asynchronous replication lag wire to a dedicated **`reader` pool** load-balanced across Read Replicas, reserving Primary pool slots exclusively for writes and strict read-your-own-writes lookups.

### Comparing PgBouncer Pooling Modes (`session` vs `transaction` vs `statement`)

Understanding the exact protocol contract of each PgBouncer pooling mode prevents subtle multi-tenant bugs and broken SQL features during migration:

| Pooling Mode | When Server Connection Returns to Pool | Multiplexing Ratio | Compatible SQL Features | Forbidden / Dangerous SQL Features |
|---|---|---|---|---|
| **`session`** | Only when the client disconnects its TCP socket | `1 : 1` (Zero multiplexing; saves handshake cost only) | 100% of PostgreSQL (`SET`, temp tables, `LISTEN/NOTIFY`, advisory locks, cursors) | None—but provides **zero protection** against 500 pods exhausting `max_connections`! |
| **`transaction`** *(Production Standard)* | Immediately upon `COMMIT` or `ROLLBACK` (or end of single autocommit query) | **`20 : 1` to `100 : 1`** | Multi-statement ACID transactions, `SET LOCAL`, `ON COMMIT DROP` temp tables, prepared statements (PgBouncer `1.21+`) | Session `SET`, session advisory locks, `LISTEN/NOTIFY`, `WITH HOLD` cursors across transactions! |
| **`statement`** | Immediately after *every single SQL statement* | `50 : 1` to `200 : 1` | Single-statement autocommit key-value reads/writes only | **Multi-statement `BEGIN ... COMMIT` transactions are immediately rejected with an error!** |

## Technology Choices & Critical Parameters

Every timeout and pool limit across your client driver, PgBouncer, cloud load balancer, and database engine must align mathematically—a single mismatched idle timeout produces mysterious midnight `connection reset by peer` failures.

| Layer & Component | Critical Operational Parameter | Production Tuning Target | Failure / Trap When Misconfigured |
|---|---|---|---|
| **PostgreSQL Engine** | `max_connections` & `superuser_reserved_connections` | `max_connections = 200–300` (with PgBouncer holding active server pool to `2–4 × vCPUs`), `reserved = 5–10` | Setting `max_connections = 4000` directly wastes `25–40 GB` RAM on idle OS processes and triggers `LWLock:ProcArray` CPU collapse under bursts. |
| **PostgreSQL Engine** | `idle_in_transaction_session_timeout` & `statement_timeout` | `idle_in_transaction = 10s–15s`, OLTP `statement_timeout = 3s`, `lock_timeout = 1s` | Without `idle_in_transaction_session_timeout`, one crashed/hung client mid-`BEGIN` holds row locks **forever** and halts `VACUUM` dead-tuple cleanup table-wide! |
| **PgBouncer** | `pool_mode`, `default_pool_size`, `max_client_conn`, `reserve_pool_size` | `pool_mode = transaction`, `default_pool_size = 40–64` (matched to DB cores), `max_client_conn = 5000` | `session` mode disables multiplexing (`1:1` pinning). `transaction` mode **forbids session-scoped SQL** (session `SET`, `LISTEN/NOTIFY`, session advisory locks; requires PgBouncer `1.21+` `max_prepared_statements > 0` for protocol prepared statements!). |
| **App DB Pool** (HikariCP / `pgxpool`) | `maximumPoolSize` & `minimumIdle` | Fixed size (`minimumIdle == maximumPoolSize`, e.g., `12` per pod into PgBouncer; strictly divided if direct) | Elastic sizing (`min=2, max=50`) triggers expensive TLS + SCRAM connection storms at the exact millisecond a traffic spike already stressed the DB! |
| **App DB Pool** (HikariCP / `pgxpool`) | `connectionTimeout` & `maxLifetime` | `connectionTimeout = 250ms–500ms`, `maxLifetime = 240s–1200s` (**must be `<` LB/NAT idle timeout!**) | Default `30,000ms` borrow wait freezes all HTTP threads for 30s during DB hiccups. Setting `maxLifetime: 30m` behind an AWS NLB (`350s` hard idle drop) leaves dead zombie sockets in the pool! |
| **Outbound HTTP / Redis Pools** | Singleton `Agent` / `Transport` keepalive pool (`maxIdleConnsPerHost`) | Global singleton client per upstream (`maxIdleConnsPerHost = 100`, `idleConnTimeout = 90s`) | Creating a new `http.Client` or `Redis()` per request leaks ephemeral ports (`TIME_WAIT` exhaustion at `~28,000` sockets) and adds `15 ms` TLS RTT to every call! |

## Capacity & Sizing Math

Let us work the complete connection budget for a **16-vCPU, 64 GB RAM NVMe PostgreSQL Primary** serving a Kubernetes microservice fleet that runs **35 pods normally**, autoscales up to **50 pods (`HPA maxReplicas: 50`)**, and deploys with **`maxSurge: 20%`**.

### 1. Hardware Concurrency Sweet Spot (How Many Active Queries Can Postgres Actually Run?)
Empirically benchmarked relational concurrency ceiling on low-latency NVMe storage:
$$\text{Optimal Active Concurrent Queries} \approx (2 \times \text{vCPU Cores}) + \text{Effective IO Parallelism} = (2 \times 16) + 8 = \mathbf{40\text{ active connections}}$$
(Pushing past **64 active executing queries** on 16 cores degrades throughput due to OS scheduler switches and spinlock contention.)

### 2. Direct-Connection Budget Math (Why Naive Pod Pools Crash During Deploys)
Suppose `max_connections = 300` without PgBouncer:
- Subtract mandatory non-API reserves: `10` superuser DBA + `15` WAL replication & monitoring exporters + `25` background cron/CDC/migration workers = **`50` reserved**, leaving **`250` connections** for the API fleet.
- Calculate **true worst-case overlapping pod count**: `50` autoscaled HPA pods $\times\ 1.20$ (`maxSurge: 20%` booting `+10` new pods while old pods spend 30 seconds draining!) = **`60` simultaneous pods**!
- Maximum safe direct pool size per pod:
  $$\left\lfloor \frac{250\text{ available connections}}{60\text{ simultaneous pods}} \right\rfloor = \mathbf{4\text{ connections per pod!}}$$
- Had a developer configured a "modest" `pool_size = 10` per pod, a peak-hour deploy demands $60 \times 10 = \mathbf{600\text{ connections}}$—crashing 35 pods on startup with `FATAL: too many clients already`!

### 3. Two-Tier Multiplexed Math With PgBouncer (`transaction` Mode)

| Metric | Direct App → Postgres (`pool=10`) | Direct App → Postgres (`pool=4`) | App (`pool=16`) → PgBouncer → Postgres (`48`) |
|---|---|---|---|
| **Peak App Sockets (`60` pods)** | `600` (**CRASHES `max_connections=300`!**) | `240` (barely fits `250` cap) | `960` into PgBouncer (`max_client_conn=5000`) |
| **Real Postgres Backend Processes** | Attempts `600` | `240` + `50` = `290` processes | **`48` OLTP + `12` worker = `60` processes** |
| **Postgres Backend Process RAM (`~10 MB` ea)** | OOM / Rejected | `~2.90 GB` wasted on backends | **`~600 MB` (saves `2.3 GB` for buffer cache!)** |
| **Max Sustained OLTP TPS (`3 ms` avg txn)** | Crashed | Contention-throttled (`~11,000 TPS`) | **$48 / 0.003\text{ s} = \mathbf{16,000\text{ TPS}}$ cleanly!** |

With just **48 multiplexed server connections**, completing 3 ms transactions yields $48 / 0.003 = \mathbf{16,000\text{ transactions/sec}}$ while PostgreSQL CPU runs cool and predictable!

## Failure Modes: What Happens When You Skip This

### 1. Nested Same-Pool Acquisition Deadlock (Self-Deadlock Inside One Pod)
- **Trigger**: During a single HTTP request, Outer Service Method borrows **Connection A** (`BEGIN`) from the pod's 10-slot pool, and before releasing it, calls an internal helper (`AuditLogger` or `FeatureFlagReader`) that independently calls `pool.acquire()` to borrow **Connection B** from the *exact same 10-slot pool*.
- **Exact Cascade**: The instant **10 concurrent HTTP requests** hit that pod simultaneously, all 10 grab Connection A (`0/10` free slots remain in the pool), and all 10 block forever inside the helper waiting for Connection B! **Nobody can finish to return Connection A because every holder is blocked waiting for a second slot**—an instant **100% pod deadlock** even though PostgreSQL sits completely idle!
- **Architectural Fix**: Enforce **at most one checked-out connection per request execution context** (pass the active transaction handle explicitly via request context), set `connectionTimeout = 300ms`, and enable development leak/deadlock detection (`leakDetectionThreshold = 2000ms`).

### 2. Micro-Rate Connection Leaks Bricking Pods Under Low DB CPU
- **Trigger**: An obscure exception branch or cancelled streaming HTTP response exits after `conn = pool.acquire()` without a `finally` / `defer conn.Release()` guard—or executes a raw SQL query without calling `rows.Close()`.
- **Exact Cascade**: Even if that edge case fires on just **0.05% of traffic** (`1 in 2,000 requests`), at `400 RPS/pod` a 12-connection pool leaks 1 connection every 5 seconds and **permanently bricks the pod in 60 seconds**! Operations dashboards show a baffling signature: **API latency screaming at `500 ms` (`100%` timeouts) while PostgreSQL CPU sits at `2%`!**
- **Architectural Fix**: Wrap every acquisition in lexical `defer` / `try-with-resources` helpers (ban raw manual checkout in app code), chart `pool_pending_acquisitions` alongside `pool_active_connections`, and configure max hold-time eviction alarms.

### 3. Cross-Tenant Session Contamination Under Transaction Pooling
- **Trigger**: An engineering team switches PgBouncer from `session` mode to `transaction` mode for better scaling, unaware that multi-tenant middleware runs `SET app.current_tenant_id = 'acme'` (session-scoped!) before running autocommit queries.
- **Exact Cascade**: `SET` mutates the underlying PostgreSQL backend process globally! Two milliseconds later, PgBouncer hands that exact backend connection to a request from `globex`—if `globex`'s read path forgets or races `SET`, Row-Level Security (`current_setting('app.current_tenant_id')`) evaluates as `'acme'`, **serving Acme's private financial rows to Globex**!
- **Architectural Fix**: Under `pool_mode = transaction`, **ban session-level `SET` completely**; wrap tenant queries inside `BEGIN; SET LOCAL app.current_tenant_id = '...'; ... COMMIT;` (`SET LOCAL` scopes strictly to the current transaction and auto-resets on commit/rollback!).

### 4. Serverless Cold-Start Connection Tsunami
- **Trigger**: An event spike launches **1,500 concurrent AWS Lambda / Cloud Run instances** in 2 seconds, each initializing a tiny 2-connection pool directly against PostgreSQL.
- **Exact Cascade**: `3,000` simultaneous TLS + SCRAM-SHA-256 cryptographic handshakes slam PostgreSQL. Password-hash CPU verification alone saturates 100% of all 16 database cores before `max_connections` rejects both serverless jobs and core customer traffic.
- **Architectural Fix**: Mandatory **RDS Proxy / PgBouncer** (or queue-buffered worker concurrency caps) in front of every relational database accessed by scale-to-zero serverless compute.

## 💡 Tips & Tricks

- **Observability**: Instrument **two separate latency timers** on every query: **`db.pool.wait_ms`** (time spent waiting in queue to borrow a local/PgBouncer slot) and **`db.query.exec_ms`** (wire + SQL execution duration). When endpoint p99 jumps to `450 ms` with `db.query.exec_ms = 2 ms` and `db.pool.wait_ms = 448 ms`, stop tuning SQL indexes—you have a connection leak, undersized pool, or external network call inside a transaction!
- **Cloud Networking**: Always configure pool `maxLifetime` and TCP keepalives (`tcp_keepalives_idle = 60`) **strictly shorter than cloud load-balancer / NAT gateway idle timeouts** (AWS NLB silently drops idle flows at `350 seconds` without sending TCP `RST` packets to both endpoints, leaving applications holding dead sockets that hang until OS TCP retransmission timeout!).
- **Failover Safety**: When primary PostgreSQL fails over to a replica ([failover and health checks](/architecture/42-failover-and-health-checks)), pooled connections targeting cached IPs can stay mistakenly attached to the demoted old primary (now read-only!). Configure `target_session_attrs=read-write` in libpq/JDBC strings and short DNS TTLs (`dns_max_ttl = 5` in PgBouncer) so write pools automatically reject read-only nodes.
- **Migration Safety**: Never execute raw `ALTER TABLE` DDL without `SET LOCAL lock_timeout = '1s'`! An `ALTER TABLE` blocked for 4 seconds behind one slow analytics `SELECT` enters PostgreSQL's FIFO lock queue as `ACCESS EXCLUSIVE`, **blocking every subsequent `SELECT` and `UPDATE` on that table** and draining all 48 PgBouncer server slots in `50 milliseconds`!
- **Sizing**: Keep application pools **fixed-size** (`minIdle == maxPoolSize`). Growing a pool dynamically during a traffic burst forces heavy TLS + auth handshakes at the exact moment the database least affords extra CPU overhead.

## ⚠️ Edge Cases & Gotchas

- **Named Prepared Statement Collisions in Transaction Poolers**: Because protocol-level prepared statements (`PREPARE s1 AS ...`) live inside a specific PostgreSQL backend session, older PgBouncer versions (`< 1.21`) in `transaction` mode routed execution of `s1` to a *different* backend connection where `s1` did not exist (`ERROR: prepared statement "s1" does not exist`). Enable **`max_prepared_statements = 200`** in PgBouncer `1.21+` (which transparently tracks and prepares statements per backend!) or switch client drivers to simple/unnamed execution mode.
- **ORM "Open Session in View" Holding Connections Over Slow 3G Mobile Links**: Legacy web frameworks that borrow a DB session at controller entry and release it *after* flushing the HTTP response body hold a scarce database connection for **`600–1,500 ms` while bytes trickle to a slow mobile phone on a subway**! Fetch data into plain memory structs and release the DB connection before writing a single HTTP response byte.
- **Single-Core PgBouncer CPU Bottleneck Above ~35k QPS**: A single PgBouncer process runs a single-threaded event loop (especially CPU-heavy when terminating client TLS!). Above `~30,000–45,000 QPS`, run multiple PgBouncer processes bound with `so_reuseport = 1` across cores or deploy PgBouncer as a local pod sidecar.
- **`testOnBorrow` (`SELECT 1`) Cutting Max Throughput by 50%**: Configuring legacy pools to execute a synchronous `SELECT 1` network ping before *every* `1 ms` query doubles database round trips and halves network throughput! Modern pools (HikariCP/`pgxpool`) test liveness passively on socket reads and ping only connections idle longer than `keepaliveTime` (`30–60s`).
- **DNS Resolution Caching Inside Long-Lived Pools**: JVM (`networkaddress.cache.ttl`) and custom Go/Node dialers can cache resolved hostname IPs forever if existing pooled connections never rotate—enforce `maxLifetime = 15m–20m` with ±10% random per-connection jitter so connections continuously recycle without synchronized reconnect waves.
- **HTTP/1.1 Outbound Pool Starvation to S3 / Microservices**: Connection pooling traps do not only hit SQL databases! Languages whose standard HTTP clients default to tiny per-host idle pools (such as Go's default `DefaultMaxIdleConnsPerHost = 2` in `net/http`!) close and re-open 98% of TLS sockets under 100 concurrent calls to S3 or an internal microservice—burning 30% of pod CPU on TLS handshakes and exhausting `TIME_WAIT` ephemeral ports! Always tune `MaxIdleConnsPerHost` to match peak per-host concurrency (`64–256`).

### Four Golden Dashboards for Every Production Connection Pool

Alert on these four relationships to catch connection starvation minutes before users experience `503` blackouts:
1. **Pool Acquisition Wait (`p99 db.pool.wait_ms > 25ms`)**: Early warning that transactions are holding connections too long or a micro-leak has started draining slots.
2. **Active + Idle-in-Transaction Ratio (`pg_stat_activity.state == 'idle in transaction'` > 5)**: Direct smoking gun proving application code is performing external network I/O, sleeping, or leaking uncommitted transactions while holding locks!
3. **Fleet Budget Headroom (`sum(active_client_sockets) / max_client_conn` & `backend_conns / max_connections > 75%`)**: Catches `HPA maxReplicas × maxSurge` budget drift before a peak deploy hits `too many clients already`.
4. **PgBouncer `cl_waiting` Queue Depth (`> 0` sustained for `> 3s`)**: Proves the active database server pool (`default_pool_size`) is saturated by slow SQL queries or lock waits (`wait_event_type = Lock`).

### End-to-End Timeout Alignment Ladder (Client → Proxy → Pool → Database)

Misaligned timeouts across layers cause phantom retries, wasted work on abandoned sockets, and half-open zombie connections. Align every timeout in strictly descending order from outer edge inward—and keep socket `maxLifetime` safely inside infrastructure idle-drop thresholds:

| Infrastructure Hop | Timeout / Lifecycle Knob | Recommended Production Value | Why This Exact Ordering Matters |
|---|---|---|---|
| **1. Edge Gateway / Envoy** | Downstream request timeout | `2,500 ms` | Outer envelope; returns clean `504` before browser/mobile socket gives up. |
| **2. App DB Client Pool** | `connectionTimeout` (pool borrow wait) | **`250 – 400 ms`** | Fails fast if pool is starved, leaving `2,000+ ms` for fallback or clean error response instead of hanging 30s! |
| **3. PostgreSQL Role / Session** | `lock_timeout` (waiting on blocked row/table lock) | **`800 – 1,000 ms`** | Aborts blocked queries before a single locked hot row wedges all 48 PgBouncer server slots! |
| **4. PostgreSQL Role / Session** | `statement_timeout` (max single SQL execution) | **`2,000 ms`** (OLTP role) | Kills runaway unindexed queries **before** the 2,500 ms Envoy timeout abandons the HTTP caller! |
| **5. PostgreSQL Engine** | `idle_in_transaction_session_timeout` | **`10,000 ms` (`10 s`)** | Reaps crashed/hung app transactions so orphaned row locks and `VACUUM` holds never persist. |
| **6. App Pool → Cloud NLB / NAT** | Pool `maxLifetime` vs AWS NLB Idle Timeout | `maxLifetime: 240s` vs `NLB: 350s` (**`110s` safety margin!**) | Gracefully closes & rotates pooled TCP sockets **before** intermediate cloud firewalls silently blackhole idle flows! |

### Production Connection-Hygiene Code Review Checklist

Enforce these five rules on every pull request touching database or outbound HTTP clients:
1. **Zero External RPCs Inside `BEGIN ... COMMIT`**: Confirm no HTTP call, gRPC call, Kafka produce, S3 upload, or Redis lock wait executes while a relational transaction or borrowed DB connection is held open.
2. **Single Connection Per Request Context**: Confirm handlers pass the active transaction/connection handle down helper functions rather than acquiring a second nested slot from the same pool (preventing nested self-deadlocks).
3. **Transaction-Safe Session Settings**: Confirm zero raw session `SET` commands, session advisory locks, or `LISTEN/NOTIFY` listeners run against `pool_mode = transaction` endpoints (use `SET LOCAL` inside explicit transactions).
4. **Worst-Case Replica Math Verified**: Confirm `(HPA maxReplicas × (1 + maxSurge)) × app_pool_size` across all microservices stays below `80%` of PgBouncer `max_client_conn` (or direct DB `max_connections - reserved`).

## 🧠 Spot the Architecture Flaw

A fintech company runs an **8-vCPU PostgreSQL Primary** configured with `max_connections = 200` (`15` reserved for admin, replication, and monitoring; **no PgBouncer**). Their Kubernetes deployment runs **15 API pods** normally, autoscaling up to **25 pods** (`HPA maxReplicas: 25`), with rolling deploy strategy `maxSurge: 25%, maxUnavailable: 0`.
- Each API pod configures HikariCP with `maximumPoolSize = 10` and `connectionTimeout = 30000` (`30 seconds`).
- During user onboarding (`12 RPS` peak), `POST /kyc` runs inside a single `@Transactional` method: inserts the user row (`3 ms`), calls an external government ID verification API (`1,800 ms` average latency), and updates `kyc_verified = true` (`3 ms`).

During a busy Monday afternoon (`24 pods` active), an engineer merges a 1-line text fix triggering a rolling deploy, right as the government ID API slows down to `4,000 ms`. **Calculate the exact two ways this cluster blows up simultaneously.**

<details>
<summary>Check your reasoning</summary>

1. **Rolling deploy exceeds `max_connections` and crashes booting pods**: Available non-reserved DB connections = $200 - 15 = \mathbf{185}$. With `24` active pods and `maxSurge: 25%` (`+6` new pods booting before old ones drain because `maxUnavailable: 0`), **`30` pods run simultaneously**, demanding $30 \times 10 = \mathbf{300\text{ connections}}$ against a **185-connection ceiling**! Eleven pods fail to initialize pools or crash-loop with `FATAL: too many clients already`.
2. **External HTTPS call inside `@Transactional` + `30s` borrow timeout freezes unrelated endpoints**: Even at just `12 RPS` of `/kyc` traffic across the fleet, holding DB connections across a `4,000 ms` external call ties up $12 \times 4.006 = \mathbf{48.1\text{ active DB connections}}$ sitting `idle in transaction`! Any pod receiving a burst of 10 `/kyc` requests locks 100% of its 10 pool slots for 4 seconds, parking fast `1 ms` `GET /balance` calls behind a catastrophic **30-second `connectionTimeout` queue** instead of failing fast.
3. **The Fix**: Front PostgreSQL with **PgBouncer (`pool_mode = transaction`, `default_pool_size = 24`)**, drop HikariCP `connectionTimeout` to `300 ms`, and split `@Transactional` around the external government ID call (`PENDING` commit & release → external HTTP call holding zero DB connections → `VERIFIED` commit).

</details>
