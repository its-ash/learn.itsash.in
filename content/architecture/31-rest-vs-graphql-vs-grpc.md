---
title: "REST vs GraphQL vs gRPC"
description: "Choose a contract for the caller."
section: "Communication"
tags: ["communication", "client", "api contract", "resolver", "domain service"]
---

# REST vs GraphQL vs gRPC

Picture a commerce platform supporting three completely different callers at the exact same time:
1. **External merchant partners** writing order-fulfillment scripts in Python, PHP, Ruby, and `curl` behind strict corporate HTTP proxies.
2. **A flagship iOS and Android app** rendering a rich home screen—combining loyalty points, 20 personalized product cards, live stock badges, and active delivery tracking—over a high-latency `85 ms` 4G cellular link.
3. **An internal Fraud & Pricing mesh** where Checkout calls Inventory, Pricing, Wallet, and Risk microservices **160,000 times per second** inside a multi-AZ Kubernetes VPC.

### One protocol cannot serve all three boundaries

Mandating one single API protocol across all three boundaries guarantees severe engineering friction:
- **Expose raw binary gRPC to external partners** and half their corporate firewalls and simple scripts break.
- **Force the mobile app onto fine-grained normalized REST endpoints** and rendering one screen requires 6 sequential HTTP waterfall round trips (`6 × 85 ms = 510 ms` of dead radio air time before painting!).
- **Run dynamic GraphQL or verbose JSON REST between internal high-frequency microservices** and text parsing plus accidental `N+1` resolver queries burn **5–8× more CPU and cross-AZ bandwidth** than binary Protocol Buffers.

A Principal Architect selects API contracts by matching **wire semantics to caller ownership and network physics**:
- **REST (HTTP/2+3 + JSON + OpenAPI 3.1)** for public external integrations and URL-addressable resources that benefit natively from HTTP verbs, status codes, and [browser/CDN edge caching](/architecture/29-browser-caches-and-cdns).
- **GraphQL (SDL + Persisted Queries + Request-Scoped Batching)**—or a purpose-built Backend-for-Frontend (BFF)—at the **UI client aggregation edge**, letting diverse screens fetch exact cross-domain view shapes in **1 cellular round trip**.
- **gRPC (Protocol Buffers v3 over multiplexed HTTP/2)** across **internal service-to-service boundaries**, providing compile-time code generation, compact binary payloads, streaming RPCs, and automatic deadline propagation.

Quick thought experiment: a mobile app sends **1 single GraphQL HTTP request** querying `orders(first: 50) { id merchant { name } shipment { status } }`. Without explicit request-scoped batching inside the GraphQL gateway, how many downstream microservice or database calls will that single HTTP request trigger?

<details>
<summary>Check your reasoning</summary>

**101 backend calls** (`1` call to fetch the 50 orders + `50` separate calls to the Merchant service + `50` separate calls to the Shipment service)! GraphQL collapses **client-to-gateway** round trips, not **gateway-to-domain** lookups. Wrapping field resolvers in a **per-request `DataLoader`** collects all 50 merchant IDs and 50 shipment IDs during one event-loop tick and dispatches `GetMerchantsBatch([50 IDs])` and `GetShipmentsBatch([50 IDs])`—shrinking **101 RPCs down to 3**.

</details>

::request-flow{notes="List the exact fields needed for one screen.|Choose a resource, typed operation or field selection.|Collect related IDs and batch repeated lookups.|Verify authorization and limit work per request." actions="Call,Resolve,Query,Reject" fork="2" branch="Input error" reason="Reject invalid fields" steps="Client/API contract/Resolver/Domain service"}
::

::mask-matrix{title="No single protocol wins all three boundaries" columns="REST, GraphQL, gRPC" rows="External partner scripts,good;universal HTTP tooling and CDN-cached GETs,warn;needs persisted queries for any edge caching,idle;binary needs stubs and tooling|Mobile 4G home screen,bad;6 waterfall round trips and 98 KB cost 510 ms,good;1 RTT carries a 11.5 KB payload,idle;full-duplex framing is wasted on a read screen|Internal mesh at 160k RPCs/s,idle;fine at the public edge,warn;5-8x more CPU on JSON parsing,good;5.5x smaller 580 B wire payloads|GraphQL N+1 without batching,bad;101 backend calls per screen,good;DataLoader batches 101 RPCs down to 3,good;22 ms batched fan-out"}
::

## Production Topology & Component Wiring

High-performing platforms combine protocols cleanly at their natural architectural borders rather than treating them as mutually exclusive religions:

### 1. External B2B Partners & Public Web Resources → CDN + API Gateway (Envoy / Kong) → REST `/v1/*`
- External developers integrate against standard HTTPS endpoints defined contract-first in **OpenAPI 3.1**, using **RFC 9457 Problem Details** (`application/problem+json`) for structured machine-readable errors and `Idempotency-Key` headers on `POST`/`PATCH` mutations (see [Idempotency and retries](/architecture/39-idempotency-and-retries)).
- Because reads map cleanly to deterministic `GET /v1/products/882` URLs with `ETag` and `Cache-Control: s-maxage=120`, standard CDNs offload 95%+ of read traffic at the edge with zero custom gateway code.
- Deprecations follow explicit `Deprecation` and `Sunset` HTTP response headers alongside `/v1` → `/v2` route coexistence so partner scripts never break without months of notice.

### 2. First-Party Mobile & Web Clients → GraphQL Federation Router / BFF Fleet
- First-party apps hit a stateless GraphQL Gateway (or tailored Backend-for-Frontend) fleet over HTTP/2 and HTTP/3.
- **Persisted Queries Only in Production**: Instead of accepting arbitrary ad-hoc GraphQL text strings from the public internet, CI extracts every valid client query at build time and registers its SHA-256 hash (`sha256:9f82c...`) in an edge allowlist.
- Production clients send `GET /graphql?extensions={"persistedQuery":{"sha256Hash":"9f82c..."}}&variables={...}`—blocking malicious deep-query attacks cold *and* restoring standard HTTP `GET` CDN caching for public catalog queries!
- **Per-Request Context & `DataLoader` Lifecycle**: On every incoming HTTP request, the gateway constructs a fresh, isolated `DataLoader` map scoped strictly to that single caller's `user_id` and `tenant_id`, batching downstream gRPC calls within each event-loop tick and garbage-collecting the map the instant the HTTP response flushes.

### 3. Edge Gateways & Internal Microservice Mesh → gRPC over HTTP/2 with mTLS
- Behind both the REST and GraphQL [API gateways](/architecture/59-api-gateways), domain services (Orders, Inventory, Pricing, Fraud, Ledger) communicate exclusively via **gRPC** compiled from a central `.proto` repository enforced in CI by **`buf lint`** and **`buf breaking`**.
- Service-to-service traffic runs over **mTLS** (via Envoy/Linkerd service mesh or gRPC xDS proxyless mesh) so L7 load balancing happens **per RPC frame** rather than pinning an entire HTTP/2 TCP socket to one receiver pod.
- Every ingress gateway stamps a total request budget (`grpc-timeout: 800m` for 800 milliseconds) and W3C `traceparent` header; each downstream gRPC hop automatically subtracts elapsed time and aborts work immediately if the caller's deadline expires.
- High-throughput streaming paths (such as Fraud feature hydration or live order books) leverage **gRPC Server-Streaming and Bidirectional-Streaming RPCs** over one persistent HTTP/2 stream without repeated header overhead.

## Technology Choices & Critical Parameters

| Operational Dimension | REST (OpenAPI 3.1 + JSON) | GraphQL (SDL + Persisted Queries) | gRPC (Protobuf v3 + HTTP/2) | What Breaks When Misconfigured |
|---|---|---|---|---|
| **Serialization & Payload Size** | UTF-8 JSON (Brotli/Gzip at edge); verbose repeated field keys; human-debuggable | UTF-8 JSON trimmed strictly to caller-selected fields | Binary **Protocol Buffers** (tag numbers + varints); **3–10× smaller** & **5–8× lower CPU** | Exchanging 150,000 verbose JSON payloads/s inside a microservice mesh burns **40–60% of fleet CPU** purely on `JSON.parse` / `JSON.stringify`. |
| **HTTP Edge Caching** | Native `GET` + `Cache-Control` + `ETag` (`304 Not Modified`) everywhere | Default `POST /graphql` **bypasses all CDNs** unless Persisted Queries over `GET` are enabled | Binary HTTP/2 `POST` (`application/grpc`); not natively cached by standard web CDNs | Switching a public catalog page from REST `GET` to unpersisted GraphQL `POST` drops CDN hit ratio from **98% to 0%** overnight! |
| **Abuse & Resource Bounds** | Per-route rate limits + strict page size (`limit <= 100`) | `max_depth = 7`, `max_aliases = 15`, `max_query_cost = 1000`, `introspection = false`, Persisted Query allowlist | `max_receive_message_length = 4MB`, `max_concurrent_streams = 250`, mandatory `grpc-timeout` | Leaving GraphQL open without depth, cost, and alias caps lets **1 nested 1 KB cyclic query** (`user → friends → posts → comments → author`) spawn **1,000,000+ DB reads**. |
| **Kubernetes Load Balancing** | Standard L7 ingress or even L4 TCP rotation distributes requests cleanly | Standard L7 HTTP request balancing | **L4 TCP sticky trap!** HTTP/2 multiplexes all RPCs onto 1 long-lived TCP socket | Routing gRPC through a default Kubernetes L4 `ClusterIP` Service pins 100% of a caller pod's RPCs to **1 single receiver pod**, leaving newly autoscaled pods at **0% CPU**! |
| **Backward-Compatible Evolution** | Additive JSON fields + `/v1` → `/v2` URI/header + `Sunset` deprecation | Additive fields + `@deprecated` tracking per-field client usage telemetry | **Never reuse or renumber field tags** (`1..15` = 1-byte tags); mark deleted fields `reserved 6, "legacy_tax";` | Reusing deleted Protobuf tag `6` for a new type silently corrupts binary deserialization across live rolling deployments! |

### Decision Matrix: Matching Protocol to Architectural Boundary

Use this four-question litmus test before introducing a new protocol into your stack:

1. **Who owns the client release cycle?**
   - **External third-party developers** you cannot force to upgrade → **REST + OpenAPI 3.1** (universal HTTP tooling, predictable URL caching, standard `429`/`503` semantics).
   - **Multiple first-party UI surfaces** (iOS, Android, Web, TV) shipping at different cadences over high-RTT networks → **GraphQL Gateway (with Persisted Queries)** or **client-specific BFFs**.
   - **Internal backend teams** deploying microservices across a VPC → **gRPC / ConnectRPC**.
2. **Are responses heavily cacheable public documents?**
   - Public catalogs, articles, and media metadata strongly favor **REST `GET`** (or **GraphQL Automatic Persisted Queries via `GET`**) so edge CDNs absorb 98% of hits.
3. **Do you need multiplexed streaming RPCs?**
   - Bidirectional telemetry streams, live feature hydration, or streaming database result chunks across services map naturally onto **gRPC HTTP/2 streams** (`stream Event`) with per-stream flow-control windows (`initial_window_size`).
4. **Is your team small and operating a single TypeScript monorepo?**
   - Don't over-engineer GraphQL Federation + gRPC meshes for a 5-engineer startup! A modular monolith exposing REST (or end-to-end typed RPC like ConnectRPC / tRPC) avoids multi-hop network tax until team or scaling boundaries actually demand service extraction (see [Microservices and extraction](/architecture/09-microservices-and-extraction)).

### Mandatory GraphQL Production Hardening Checklist

Never expose a GraphQL server to production traffic until all five guards are active:
- **Build-Time Persisted Operations Allowlist** (reject arbitrary query strings from untrusted clients with `400 PersistedQueryNotSupported`).
- **Static AST Cost / Complexity Analyzer** multiplying list arguments (`first: 50` × child weight) with a hard ceiling (`max_cost = 1000`) checked *before* execution starts.
- **Depth & Alias Caps** (`max_depth <= 7`, `max_aliases <= 15`, `max_directives <= 20`) blocking parser and resolver amplification attacks.
- **Disable Schema Introspection (`__schema`)** on unauthenticated public endpoints while publishing schema docs from CI instead.
- **Per-Request Scoped `DataLoader`s + Field-Level Timeouts** ensuring slow optional non-critical fields (e.g., `recommendations`) return partial `null` after `250 ms` rather than stalling the whole page!

## Capacity & Sizing Math

Let us run the exact latency, bandwidth, and vCPU calculations across **both** architectural boundaries—mobile 4G edge aggregation and internal high-QPS microservice calls:

### Boundary 1: Mobile App Home Screen Over 4G Cellular (`85 ms` Round-Trip Latency)
- **Normalized REST Waterfall**:
  - Client fetches `GET /v1/me` (`12 KB`), extracts `tier_id` & recent `order_ids`, then fetches `GET /v1/orders?limit=5` (`30 KB`) + `GET /v1/recommendations` (`38 KB`), then fetches 4 merchant/shipment detail URLs (`18 KB`) across **3 sequential RTT waves**:
  - **Total Cellular Payload**: `98 KB` (where the mobile card UI actually renders only `11 KB` of fields—**89% over-fetched waste**).
  - **Minimum Network Wait**: `1 QUIC handshake + (3 sequential RTT waves × 85 ms) + backend compute =` **`~380–450 ms`** before screen render.
- **GraphQL Persisted Query (with `DataLoader` → Internal gRPC)**:
  - Mobile client sends **1 single `140-byte` persisted query hash request** and receives **`11.5 KB` (`3.6 KB` Brotli)** containing strictly the 19 fields rendered on screen.
  - Inside the `< 1 ms` VPC, the GraphQL gateway fans out in parallel via batched gRPC (`22 ms` p99 internal completion).
  - **Total End-to-End Latency**: `1 × 85 ms cellular RTT + 22 ms VPC parallel fan-out =` **`107 ms`** (**3.8× faster paint**, **88% fewer mobile bytes**).

### Boundary 2: Internal Checkout Mesh (`40,000 checkouts/s` × `4` internal calls = `160,000 RPCs/s`)
Each internal call exchanges a structured 40-attribute order/risk context:

| Cost Metric at `160,000 RPCs/s` | Internal JSON-over-REST | Internal gRPC + Protobuf | Production Savings |
|---|---|---|---|
| **Average Wire Payload per Call** | `3,200 bytes` (repeated UTF-8 field names + text numbers) | `580 bytes` (1-byte numeric tags + binary varints) | **5.5× smaller** on the wire |
| **Sustained Cross-AZ VPC Bandwidth** | `160,000 × 3,200 B =` **`512.0 MB/s (4.10 Gbps)`** | `160,000 × 580 B =` **`92.8 MB/s (0.74 Gbps)`** | Saves **`3.36 Gbps`** (`~870 TB/month` cross-AZ AWS transfer = **`~$17,400/mo` saved** at `$0.02/GB`!) |
| **Serde CPU Time per Hop (Caller + Callee)** | `~56 µs` (`JSON.stringify` + `JSON.parse` + schema check) | `~6 µs` (compiled generated binary marshaler) | **9.3× lower serialization CPU** |
| **Dedicated vCPU Cores Burned Purely on Serde** (at 60% target utilization) | `(160,000 × 56 µs) / 0.60 =` **`14.9 vCPU cores`** | `(160,000 × 6 µs) / 0.60 =` **`1.6 vCPU cores`** | Frees **13+ vCPU cores** & cuts GC pause jitter |

## Failure Modes: What Happens When You Skip This

### 1. GraphQL `N+1` & Alias Multiplication DoS
- **Trigger**: A developer ships a storefront query `categories(first: 20) { products(first: 25) { inventory { available } } }` without a `DataLoader` on `inventory`—or an attacker posts a single query repeating `a1: search(q:"a") ... a300: search(q:"z")` using 300 GraphQL field aliases.
- **Exact Cascade**: One incoming HTTP request triggers `1 + 20 + (20 × 25) = 521` separate downstream gRPC calls! At merely **300 viewer req/s**, the Inventory service gets hammered with **`156,300 RPCs/s`**, exhausting connection pools and cascading `504` timeouts across Checkout.
- **Architectural Fix**: Wrap every relational field resolver in a per-request **`DataLoader`** (see [Batching and concurrency](/architecture/48-batching-and-concurrency)), compute **static AST query complexity cost** (multiplying child field weights by `first`/`limit` arguments and counting aliases) *before* invoking any resolver to reject `cost > 1000` with `400 Bad Request`, and lock production gateways to **build-time Persisted Queries**.

### 2. gRPC HTTP/2 Connection Pinning Behind Kubernetes L4 `ClusterIP`
- **Trigger**: Traffic triples during a flash sale, so Kubernetes Horizontal Pod Autoscaler scales your Go `pricing-grpc` Deployment from **4 pods to 20 pods** behind a standard `ClusterIP` Service (`kube-proxy` iptables/IPVS L4 TCP balancing).
- **Exact Cascade**: Your caller pods already hold established HTTP/2 TCP sockets to the original **4 pods**, and gRPC multiplexes all new RPC streams over those existing TCP sockets without opening new connections! All **16 newly launched pods sit at `0% CPU`** while the original **4 pods hit `100% CPU`**, spike to 5-second latency, and crash!
- **Architectural Fix**: Balance gRPC at **Layer 7 (per-RPC)** via Envoy / service mesh, OR deploy a **Kubernetes Headless Service (`clusterIP: None`)** with gRPC client-side `round_robin` DNS resolver (`dns:///pricing-headless:50051`) AND configure gRPC server `MaxConnectionAge = 5m` (`±10%` jitter) so connections periodically rotate onto newly scaled pods.

### 3. HTTP `200 OK` GraphQL Error Masking Blindness
- **Trigger**: Your PostgreSQL primary runs out of connections, causing 100% of GraphQL `placeOrder` mutations to fail—and the GraphQL server faithfully follows common convention by returning HTTP **`200 OK`** with `{"data": {"placeOrder": null}, "errors": [{"message": "DB pool timeout"}]}`!
- **Exact Cascade**: Envoy ingress dashboards, AWS ALB health checks, circuit breakers, CDN `stale-if-error` rules, and PagerDuty `HTTP 5xx > 1%` alerts report **100.0% green success** for 40 minutes until angry customers flood support on social media—and worse, a misconfigured caching layer caches the `200 OK` error payload!
- **Architectural Fix**: Emit dedicated OpenTelemetry / Prometheus metrics inside the GraphQL execution plugin (`graphql_request_errors_total{operation_name, error_classification}`), alert SLO burn rates on **GraphQL error ratio**, forbid caching any response containing `"errors"`, and return genuine HTTP `401`/`403`/`429`/`503` status codes for transport, auth, and overload failures.

### 4. Missing Deadline Propagation Spawning Zombie Retry Storms
- **Trigger**: Mobile clients enforce a `2,000 ms` timeout with 2 retries, while REST/GraphQL/gRPC internal hops each use hardcoded independent `5,000 ms` client timeouts instead of propagating remaining budget.
- **Exact Cascade**: Hop 1 queues for `1,900 ms`, then calls Hop 2 with a fresh `5,000 ms` timeout. At `2,000 ms`, the mobile client disconnects and fires Retry #1 (and at `4,000 ms`, Retry #2)—while Hops 2 and 3 continue burning database CPU for 5 more seconds on dead Request #0 whose socket already closed! Effective database load multiplies **3×** right when the system is already overloaded.
- **Architectural Fix**: Propagate deadlines end-to-end (`grpc-timeout` header in gRPC; `X-Deadline-Unix-Ms` in REST/GraphQL), derive every downstream RPC and SQL `context.WithDeadline` directly from the incoming context, abort work immediately when remaining budget `< 15 ms`, and cap client retries using a **10% retry budget**.

### 5. Breaking Rolling Deploys via Incompatible Protobuf / JSON Schema Edits
- **Trigger**: An engineer changes Protobuf field `int32 status = 4;` to `string status = 4;` (or renames a JSON REST key `total_cents` to `amount_cents` in-place) and triggers a 10-minute rolling Kubernetes deploy while old mobile apps and old peer pods remain live.
- **Exact Cascade**: During the rollout, v1 pods and v2 pods exchange binary messages where field tag `4` carries incompatible wire types (`VARINT` vs `LEN`-prefixed bytes)—causing immediate deserialization errors or silent corrupted values across 50% of in-flight checkouts!
- **Architectural Fix**: Enforce **Expand-and-Contract** schema evolution: add `string status_code = 11;` as a new field, dual-write both `4` and `11` until all callers upgrade, then remove `4` and declare `reserved 4, "status";` in `.proto` so tag `4` can never be reused in the future.

## 💡 Tips & Tricks

- **Tooling**: Evaluate **ConnectRPC** (`connectrpc.com`) when TypeScript/browser frontends and Go/Rust/Java backends share an organization; from a single `.proto` schema, Connect servers speak native binary gRPC over HTTP/2 to backend peers *and* clean, standard `fetch`-compatible JSON/Protobuf over HTTP/1.1, HTTP/2, or HTTP/3 (`GET` & `POST`) to browsers without needing an Envoy gRPC-Web translation proxy!
- **Security**: Place **authorization checks inside domain services / DataLoaders**, never solely on root GraphQL queries or top-level REST controllers; if `Order` doesn't check ownership inside `OrderService`, a user blocked from `GET /orders/999` will eventually reach Order 999 through a newly added `merchant → recentDisputes → order` GraphQL edge!
- **CI Governance**: Block breaking wire changes automatically in pull requests using **`buf breaking --against '.git#branch=main'`** (Protobuf), **`graphql-inspector`** (GraphQL SDL), and **`oasdiff`** (OpenAPI 3.1).
- **Pagination**: Standardize on **opaque cursor pagination** (`first: 50, after: "eyJpZCI6..."` backed by keyset `WHERE (created_at, id) < (:ts, :id)`) across all three protocols; `OFFSET 100000` forces databases to scan and discard 100,000 rows per request.
- **Protobuf Optimization**: Assign Protobuf field tags **`1` through `15`** exclusively to your hottest, most frequently populated fields; tags `1..15` encode tag + wire-type in **1 byte**, whereas tags `16..2047` consume **2 bytes** on every message. Also prefer `packed = true` (default in `proto3`) for repeated numeric arrays.
- **gRPC Keepalive Alignment**: Configure gRPC client `keepalive_time = 30s` and `keepalive_timeout = 10s` *only after* raising server `permit_keepalive_time = 15s`—otherwise gRPC servers automatically disconnect chatty ping clients with `ENHANCE_YOUR_CALM` (`GOAWAY`) frames!

## ⚠️ Edge Cases & Gotchas

- **Protobuf `proto3` Zero-Value Ambiguity (`0` vs Omitted)**: In `proto3`, non-`optional` scalar fields (`int64 discount_cents = 1; bool active = 2;`) do not serialize on the wire when set to `0`, `false`, or `""`—making it **impossible** for a PATCH/update handler to distinguish *"caller omitted `discount_cents` (keep existing discount)"* from *"caller explicitly set `discount_cents = 0` (remove discount)"*! Always declare mutable/patchable `proto3` scalars **`optional`** (restoring `has_discount_cents()` presence bits) or require an explicit `google.protobuf.FieldMask`.
- **Module-Singleton `DataLoader` Cross-Tenant Data Leak**: `DataLoader` caches every fetched ID in an in-memory `Map` for the lifetime of the `DataLoader` object with **no TTL and no user-ACL scoping**. Declaring `const userLoader = new DataLoader(...)` at global module scope instead of inside `createRequestContext(req)` leaks User A's private record to User B and leaks RAM until the pod crashes!
- **`DataLoader` Batch-Order Contract Bug**: `DataLoader`'s batch function `batchFn(keys)` **must** return an array of the **exact same length and exact same index order** as `keys` (placing `null` or an `Error` instance at index `i` if `keys[i]` was missing in SQL `WHERE id = ANY($1)`!). Returning raw unsorted SQL rows directly shifts every subsequent user's record by 1 index—handing User B's bank balance to User A!
- **JavaScript `53-Bit` Integer Corruption in REST & GraphQL JSON**: IEEE-754 double-precision numbers in browser `JSON.parse` lose precision above `Number.MAX_SAFE_INTEGER` (`2^53 - 1 = 9,007,199,254,740,991`). Returning a 64-bit Snowflake ID `7291837465918273645` as a JSON number silently mutates it to `7291837465918273500` in the browser! Always serialize 64-bit IDs (`int64`/`uint64` in Protobuf JSON mapping too!) as **JSON Strings** (or GraphQL `ID`).
- **gRPC `4 MB` Default Max Message Ceiling**: gRPC defaults `MaxRecvMsgSize` to **4 MB** to prevent memory-exhaustion DoS. Unbounded list RPCs (`GetAllMerchantTransactions` without pagination) work in staging with 200 rows and suddenly hard-fail in production with `RESOURCE_EXHAUSTED: Received message larger than max` the day a power merchant hits 15,000 rows! Paginate every list RPC or use server-streaming `stream Transaction`.
- **Binary Uploads Through API Gateways**: Never send a 30 MB image/PDF as base64 inside REST JSON / GraphQL (`+33%` size inflation + multi-hundred-MB heap parse spike) or as a single giant gRPC message. Mint a **short-lived pre-signed S3/GCS PUT URL** via RPC and upload bytes directly from client to object storage.

### Key Takeaways for Production Reviews
1. Use **REST + OpenAPI 3.1** for public B2B contracts and cacheable URL resources; **GraphQL (Persisted Queries + per-request `DataLoader`)** for multi-screen UI read aggregation over high-latency mobile networks; and **gRPC + Protobuf** for typed, low-CPU internal service meshes.
2. Always load-balance gRPC at **Layer 7** (Envoy/mesh or headless client `round_robin` + `MaxConnectionAge`), propagate **end-to-end deadlines**, and enforce schema compatibility checks (`buf breaking`, `oasdiff`, `graphql-inspector`) in CI.
3. Instantiate GraphQL **`DataLoader`s strictly per request**, cap query cost/depth/aliases before execution, alert on **GraphQL payload error ratios** rather than HTTP `200` transport codes, and serialize 64-bit IDs as strings for browser clients.
4. Evolve schemas exclusively through **additive expand-and-contract changes**—marking patchable `proto3` scalar fields `optional` and reserving retired tag numbers forever.

## 🧠 Spot the Architecture Flaw

A digital banking team rolls out a new microservice architecture:
1. Mobile WebViews call `POST /graphql` through Cloudflare CDN to **10 Node.js GraphQL Gateway pods**, where loaders are initialized once at file import time (`export const accountLoader = new DataLoader(fetchAccountsBatch)`) *"to cache hot accounts in memory across requests."*
2. The 10 GraphQL pods query a **25-pod Go Ledger gRPC service** routed via a standard Kubernetes **`ClusterIP` Service** (`ledger-grpc.prod.svc:50051`).
3. Transaction IDs are 64-bit integers (`8192736455192837461`) returned as GraphQL `Float` / JSON numeric fields, and partial account-limit updates use a `proto3` message `message UpdateLimitReq { string account_id = 1; int64 daily_limit_cents = 2; }` where `if req.DailyLimitCents != 0` updates the column.

Identify **four critical production bugs** across security, load balancing, client integrity, and business logic—and state the exact fix for each.

<details>
<summary>Check your reasoning</summary>

1. **Cross-Customer Account Leak & Unbounded Memory Leak (Global `DataLoader`)**: Initializing `accountLoader` at module import scope caches every loaded bank account in Node.js heap forever without TTL or per-user authorization—serving stale balances, leaking memory until OOM, and exposing cached objects across user requests! **Fix**: Instantiate `new DataLoader(...)` fresh inside every per-request context (`context: ({ req }) => ({ accountLoader: createAccountLoader(req.auth) })`).
2. **15 Idle Ledger Pods / Hot-Spot Collapse (gRPC over L4 `ClusterIP`)**: Each of the 10 Node.js pods opens 1 persistent HTTP/2 TCP connection through the L4 `ClusterIP` Service at boot—pinning 100% of fleet RPCs onto **at most 10 of the 25 Go Ledger pods** while 15 pods sit at `0% CPU` (and future HPA scale-ups receive zero traffic!). **Fix**: Use L7 Envoy/mesh balancing or a Headless Service (`clusterIP: None`) with gRPC `round_robin` client balancing + `MaxConnectionAge = 5m`.
3. **Silent 64-Bit Transaction ID Corruption in WebViews**: `8192736455192837461` exceeds `2^53 - 1`; `JSON.parse` silently corrupts the low digits into `8192736455192837000`, breaking receipt lookups and dispute submissions! **Fix**: Serialize 64-bit IDs as GraphQL `ID` / `String` scalars.
4. **Impossible to Freeze an Account to `$0` Limit (`proto3` Default `0` Trap)**: Because `int64 daily_limit_cents` lacks `optional`, setting a compromised user's limit to **`0` cents** transmits zero bytes and evaluates `req.DailyLimitCents == 0`—which the server skips as "field not provided," leaving the compromised account's spending limit open! **Fix**: Declare `optional int64 daily_limit_cents = 2;` (checking `req.DailyLimitCents != nil`) or pass a `google.protobuf.FieldMask`.

</details>
