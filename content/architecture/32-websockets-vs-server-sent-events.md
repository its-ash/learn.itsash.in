---
title: "WebSockets vs server-sent events"
description: "Pick the simplest live update channel."
section: "Communication"
tags: ["communication", "publisher", "connection gateway", "browser", "screen"]
---

# WebSockets vs server-sent events

💡 **In plain English**: Pick the simplest transport for your direction of flow. SSE = simple HTTP response that stays open, browser auto-reconnects, works through corporate proxies — best for one-way streams (AI tokens, tickers). WebSocket = full-duplex binary/text framing — best for two-way (games, whiteboards, cursor presence). Rule of thumb: 90% of real workloads need SSE.

Imagine your sports and AI platform is shipping two live experiences in the same quarter:
1. **A Championship Match & AI Commentary Center** where **200,000 spectators** watch live play-by-play score deltas and AI tactical summaries stream token-by-token onto their screens.
2. **A Multiplayer Tactical Whiteboard** where coaches and analysts drag player markers and broadcast live cursor coordinates 30 times per second in both directions.

A well-intentioned engineer proposes adding a WebSocket endpoint directly inside your main Node/Python CRUD API monolith for *both* features—complete with custom JSON ping timers, `?token=<jwt>` authentication in the URL, sticky load-balancer sessions, and classic Redis `PUB/SUB` broadcast listeners.

### Four ways the monolith socket tier died

Two weeks into production, the design failed in four distinct ways at once:
- **Enterprise spectators behind strict corporate HTTP proxies** complain live scores never load.
- Every routine deployment of the CRUD monolith **drops all 200,000 live sockets at once**, triggering a synchronized reconnect stampede that takes down PostgreSQL.
- Mobile users switching from Wi-Fi to 5G **silently miss goals scored during the 400 ms handoff**.
- A few hundred commuters entering subway tunnels **freeze TCP send buffers** until API pods die with Out-Of-Memory kills.

A Principal Architect obeys two non-negotiable rules for real-time infrastructure:
1. **Pick the simplest transport matching message directionality**: Use **Server-Sent Events (SSE)** (`Content-Type: text/event-stream` over standard HTTP/2 or HTTP/3) whenever live traffic flows primarily **Server → Client** (AI token streaming, live scores, stock tickers, build logs, notifications—with infrequent client actions sent as ordinary HTTP `POST` calls). Reserve **WebSockets** (`wss://`, RFC 6455) for genuinely **high-frequency, low-latency bidirectional** sessions (multiplayer state/input loops, collaborative CRDT/cursor sync, interactive chat typing).
2. **Decouple stateful connection gateways from stateless CRUD business pods**: Long-lived sockets belong on a dedicated, lightweight fan-out gateway tier backed by an **offset-indexed replay buffer**—never wired straight into your database-backed monolith!

Quick thought experiment: a user opens **8 browser tabs** to your live analytics dashboard. What happens when each tab opens an SSE `EventSource` connection over **HTTP/1.1** versus **HTTP/2**—and how does that compare to opening 8 WebSockets?

<details>
<summary>Check your reasoning</summary>

Over **HTTP/1.1**, browsers enforce a hard ceiling of **6 concurrent TCP connections per `(scheme, host, port)` origin**! Tabs 1–6 grab all 6 TCP sockets and hold them open forever, **completely deadlocking Tab 7, Tab 8, and every normal `fetch()` API call** to that domain! Over **HTTP/2 or HTTP/3** (standard on modern TLS load balancers and CDNs), all 8 SSE streams and normal API fetches **multiplex cleanly as virtual streams over 1 single shared TCP/QUIC connection** (`SETTINGS_MAX_CONCURRENT_STREAMS` typically ≥ 100). Standard WebSockets (`RFC 6455` `101 Switching Protocols`), by contrast, allocate **8 separate dedicated TCP sockets** unless HTTP/2 Extended CONNECT (`RFC 8441`) is enabled end-to-end.

</details>

::request-flow{notes="Assign an ordered event ID before distribution.|Bound each connection’s outbound buffer.|Resume from the last fully applied event.|Render the newest consistent view after any gaps are filled." actions="Send,Stream,Display,Stream" fork="2" branch="Second browser" reason="Fan out a live update" steps="Publisher/Connection gateway/Browser/Screen"}
::

::scale-bars{title="Fleet budget for the same 200k live spectators" bars="Baseline steady RAM,67,5.2 GB of socket state at 26 KB each|Subway-tunnel stall burst,100,7.76 GB peak with 2.56 GB of stalled buffers|Sustained egress,40,1.04 Gbps vs a 2.60 Gbps burst ceiling|Gateway socket headroom,80,200k sockets of 250k capacity across 10 pods"}
::

## Production Topology & Component Wiring

To hold hundreds of thousands of open sockets reliably while deploying backend application code 40 times a day without dropping viewers, split the real-time pipeline into four explicit tiers (explored further in the [WhatsApp and connection density case study](/architecture/68-whatsapp-and-connection-density)):

### 1. Stateless Publishers (Core CRUD / AI Worker Pods) → Sequenced Fan-Out Backbone
- Business pods **never hold open browser sockets**.
- When a goal is scored or an LLM emits a token chunk, the stateless worker appends an event carrying a **strictly monotonic channel sequence offset** (`channel: match:9042`, `seq: 10482`) to a bounded replay stream (e.g., **Redis Streams** with `XADD match:9042 MAXLEN ~ 5000 * ...` or **NATS JetStream** with a 15-minute ring retention).
- Separating publish compute from socket holding means you can autoscale or redeploy AI/CRUD workers continuously with zero socket churn.

### 2. Sequenced Backbone → Dedicated Stateful Connection Gateway Fleet
- A separate horizontally scaled fleet of **10 lightweight Connection Gateway pods** (Centrifugo, Go, Rust, or Elixir—tuned for high connection density via Linux `epoll` / `io_uring`) maintains **1 shared backbone subscription per active match channel per pod**—not 25,000 Redis connections for 25,000 local viewers!
- When `seq: 10482` arrives at Gateway Pod 4, Pod 4 serializes the outbound wire frame **once** into an immutable byte slice and fans that read-only pointer out across the bounded ring buffers of all local viewers subscribed to `match:9042`.
- If clients send upstream WebSocket messages (such as whiteboard shape moves or chat reactions), the gateway enforces per-socket token-bucket rate limits (e.g., `20 frames/s` max, `16 KB` max frame size) and forwards valid commands via gRPC to stateless domain pods.

### 3. Edge Reverse Proxy (Envoy / NGINX) → Browser (`EventSource` SSE or `WebSocket`)
- **SSE Delivery Path**: Envoy/NGINX negotiates **HTTP/2 or HTTP/3**, disables proxy response buffering (`X-Accel-Buffering: no`, `proxy_buffering off`), disables batch Gzip buffering on `text/event-stream`, extends read timeouts (`proxy_read_timeout 3600s`), and streams `id: 10482\nevent: score\ndata: {...}\n\n` frames. Every **20 seconds**, the gateway emits an SSE comment frame (`: keepalive\n\n`) so stateful NAT gateways and enterprise proxies never drop idle flows.
- **WebSocket Delivery Path**: Client upgrades via `101 Switching Protocols` authenticating with an `HttpOnly` `SameSite` cookie or a **30-second single-use opaque ticket** minted via `POST /v1/ws-ticket` (never putting bearer JWTs in `?token=` URLs!), exchanging frames with **25-second RFC 6455 `PING`/`PONG` heartbeats**.

### 4. Gap-Free Cursor Resynchronization Path
- Mobile networks routinely drop sockets for 300–2,000 ms during cell-tower handoffs and elevator rides.
- On reconnect, SSE automatically sends **`Last-Event-ID: 10482`** (and WebSocket clients send `{ "type": "subscribe", "channel": "match:9042", "since_seq": 10482 }`).
- If `10482` is still inside the gateway/backbone's 15-minute ring buffer (`oldest_retained_seq <= 10482`), the gateway replays missed events `10483..10489` in exact order before switching to live push (**zero PostgreSQL queries!**).
- If the client was offline for 2 hours (`10482 < oldest_retained_seq`), the gateway emits a `resync_required` control event instructing the client to fetch 1 cached REST snapshot (`GET /v1/matches/9042/state`, returning `seq: 14920` from CDN/Redis) and resume streaming live deltas from `14920`.

## Technology Choices & Critical Parameters

| Operational Dimension | Server-Sent Events (SSE over HTTP/2+3) | WebSockets (`wss://` RFC 6455) | Exact Tuning Knobs & Failure Ceilings |
|---|---|---|---|
| **Traffic Direction & Format** | Unidirectional `Server → Client` UTF-8 text; client mutations use standard HTTP `POST`/`PATCH` | Full-duplex `Server ↔ Client` UTF-8 text **or raw binary** frames on 1 persistent socket | Use **SSE** for AI tokens, tickers, dashboards, notifications; use **WebSockets** for ≥ 5 Hz client upstream streams (whiteboards, games, binary audio). |
| **Enterprise Proxy & Auth Ergonomics** | Standard HTTPS request; supports `Authorization` headers (via `@microsoft/fetch-event-source`) or cookies; passes strict L7 proxies | `Upgrade: websocket` often blocked by old corporate proxies; browser `new WebSocket()` **forbids custom HTTP headers** | **Never pass permanent JWTs in `?token=eyJ...`** (exposes credentials in ALB/Envoy access logs & proxy histories!). Mint a 30s single-use random ticket via `POST` first. |
| **Automatic Reconnect & Replay** | Native browser `EventSource` reconnect (`retry: <ms>`) + automatic `Last-Event-ID` HTTP header | **None built-in**; client SDK must implement jittered exponential backoff + sequence cursor handshake | Emit a **per-connection randomized `retry: <2500..10000>`** field on SSE connect so a crashed gateway pod doesn't synchronize 25,000 browsers on a fixed 3,000 ms retry pulse! |
| **Kernel File Descriptors & Ports** | Multiplexes multiple tabs over 1 HTTP/2 TCP socket per client | 1 dedicated socket FD per connection (`fs.file-max`, `LimitNOFILE=1048576`) | Leaving Linux `ulimit -n` at default **`1024`** crashes gateways at ~950 users! Also watch **proxy→upstream 64k ephemeral port exhaustion** per `(proxy_ip, upstream_ip, port)` 4-tuple! |
| **Slow-Consumer Memory Guard** | Per-stream bounded channel (`64` messages / `64 KB`) + drop/close policy | Per-socket `max_write_buffer = 128 KB` + `SetWriteDeadline(5s)` + disabled `permessage-deflate` context takeover | Default `permessage-deflate` allocates **`~300 KB` zlib window per socket** (`25,000 × 300 KB = 7.5 GB` RAM!). Always disable context takeover or disable deflate on `< 1 KB` frames! |

### Linux Kernel & Reverse-Proxy Tuning for High-Density Gateways (`50k+` Sockets/Node)

Default Linux VMs are tuned for short-lived batch HTTP transfers, not 50,000 long-lived concurrent streams. Before taking live traffic on a dedicated Connection Gateway node, verify four OS and Envoy/NGINX settings:

1. **Open File Descriptors (`fs.file-max` & `LimitNOFILE`)**:
   - Every TCP socket consumes 1 file descriptor. Raise system-wide `fs.file-max = 2097152` and systemd/container `LimitNOFILE = 1048576` (default `1024` fails immediately with `EMFILE: too many open files`).
2. **Kernel TCP Buffer Auto-Tuning (`net.ipv4.tcp_rmem` / `tcp_wmem`)**:
   - Oversized default socket buffers multiply across 50,000 connections (`50,000 × 128 KB = 6.4 GB` kernel slab memory!). Keep minimum/default TCP buffers lean (`4096 16384 262144`) so idle listeners sit around `~10–12 KB` in kernel space while active bursts still scale up cleanly.
3. **Conntrack Table Capacity (`net.netfilter.nf_conntrack_max`)**:
   - On Kubernetes nodes running iptables/conntrack, default `nf_conntrack_max` (`65536` or `131072`) overflows and silently **drops brand-new TCP `SYN` packets** (`nf_conntrack: table full, dropping packet` in `dmesg`) once a node hosts 65k sockets! Raise `nf_conntrack_max = 1048576`.
4. **Envoy / NGINX Upstream Keepalive & Stream Timeouts**:
   - Configure Envoy `stream_idle_timeout: 3600s` (default `300s` drops quiet SSE/WS streams after 5 minutes if heartbeats pause!), disable Envoy buffer filters on streaming routes, and spread upstream gateway pods across distinct Pod IPs so no single `(proxy_ip, pod_ip, port)` tuple approaches the 64,511 ephemeral source-port ceiling.

### Comparing Modern Real-Time Transports at a Glance

- **SSE over HTTP/2+3**: Best default for **AI token streaming, live feeds, notifications, and dashboards** (unidirectional push + standard HTTP `POST` for user actions).
- **WebSockets (`RFC 6455`)**: Best default for **collaborative editing, live chat with typing presence, and turn-based/20 Hz interactive apps** needing universal browser bidirectional framing (see [Real-time chat](/architecture/88-real-time-chat) and [Collaborative editing](/architecture/96-collaborative-editing)).
- **WebTransport (HTTP/3 QUIC)**: Best for **60 Hz action games, cloud gaming telemetry, and ultra-low-latency live media signaling** where one lost packet must not stall subsequent frames behind TCP Head-of-Line blocking.
- **WebRTC DataChannels**: Best only when **peer-to-peer browser-to-browser** encrypted UDP transport (or synchronized A/V media + data) justifies STUN/TURN NAT traversal complexity.

## Capacity & Sizing Math

Let us size our live tournament broadcast tier for **200,000 concurrent connected spectators**, receiving **2 score/commentary updates per second** (`250 bytes` JSON payload each) plus **1 keepalive heartbeat every 20 seconds** (`16 bytes`):

1. **Memory Sizing (Kernel Socket Buffers + User-Space Gateway State)**:
   - Tuned Linux kernel TCP socket metadata + idle buffers: **`~12 KB` / socket**.
   - Go / Rust / Centrifugo user-space connection struct + TLS 1.3 session state + lazy-allocated ring buffer (~`14 KB` average resident): **`~14 KB` / socket**.
   - **Baseline Steady RAM**: `200,000 connections × 26 KB =` **`5.20 GB`** across the entire fleet.
   - **Worst-Case Subway-Tunnel Burst** (10% of clients = `20,000` sockets stall simultaneously up to a hard `128 KB` per-client outbound buffer cap before disconnection): `5.20 GB + (20,000 × 128 KB) = 5.20 GB + 2.56 GB =` **`7.76 GB` peak fleet RAM**.

2. **Outbound Network Bandwidth (Almost Always the First True Bottleneck!)**:
   - Application bytes/s per client: `(2 updates/s × 250 B) + (0.05 ping/s × 16 B) =` **`500.8 B/s`**.
   - Protocol framing overhead per pushed packet (TLS 1.3 record tag + HTTP/2 `DATA` or WebSocket frame header + TCP/IPv4 headers ≈ `75 B` × 2 frames/s): **`+150 B/s`**.
   - Total wire rate per connected spectator: **`~651 B/s`**.
   - **Sustained Fleet Egress**: `200,000 spectators × 651 B/s = 130.2 MB/s =` **`1.04 Gbps`** (`2.60 Gbps` during 5-updates/s final-minute excitement bursts!).

3. **Gateway Pod Count & Ephemeral Port Verification**:
   - Cap each gateway pod at **`25,000` concurrent sockets** (limiting single-pod crash blast radius to `12.5%` of viewers and keeping per-pod burst egress around `325 Mbps`).
   - Provision **10 Gateway Pods (`4 vCPU, 4 GB RAM` each)** (`250,000` socket capacity = N+2 rolling-drain headroom; `40 GB` total fleet RAM >> `7.76 GB` peak).
   - **Proxy-to-Upstream Port Check**: With **4 Envoy Ingress Pods** load-balancing to **10 Gateway Pod IPs**, each `(envoy_ip, gateway_pod_ip)` pair carries `200,000 / (4 × 10) =` **`5,000` TCP connections**—safely at **8.3%** of Linux's ~60,000 ephemeral port limit (`net.ipv4.ip_local_port_range = 1024 65535`)! *(Had all 4 Envoys routed through 1 single upstream VIP IP:Port, each Envoy would hit `50,000` ports and risk `EADDRNOTAVAIL` exhaustion during scaling!)*

## Failure Modes: What Happens When You Skip This

### 1. NGINX / Proxy Buffering Turning Real-Time SSE Into 15-Second Frozen Chunks
- **Trigger**: An engineer tests an AI token-streaming SSE endpoint locally (where tokens appear smoothly every 30 ms) and deploys it behind standard NGINX / Kubernetes Ingress defaults (`proxy_buffering on`, `proxy_buffers 8 16k`, `gzip on`).
- **Exact Cascade**: NGINX intercepts the `text/event-stream` response and refuses to flush packets to the viewer until 16 KB of text accumulates (or Gzip fills a compression block)—causing the browser UI to **hang blank for 12 seconds** and then dump the entire answer at once! Worse, if a live dashboard sits quiet for 61 seconds between plays, NGINX's default `proxy_read_timeout 60s` severs every viewer's connection simultaneously.
- **Architectural Fix**: Always send `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, and **`X-Accel-Buffering: no`** from your SSE handler, exclude `text/event-stream` from dynamic proxy Gzip filters, set `proxy_read_timeout 3600s`, and flush a `: ping\n\n` heartbeat every **20 seconds**.

### 2. Synchronized Reconnect Stampede After Gateway Node Drain or Crash
- **Trigger**: Gateway Pod 2 terminates during an upgrade, disconnecting **25,000 WebSockets** in the same 50 ms window. Client JavaScript catches `ws.onclose` and schedules `setTimeout(connect, 2000)`—and on `ws.onopen` immediately queries `GET /api/match/full-history` backed by PostgreSQL.
- **Exact Cascade**: Exactly `2,000 ms` later, all **25,000 browsers hammer your ingress simultaneously** with TLS handshakes, auth checks, and **25,000 concurrent PostgreSQL history queries**. Postgres and Auth pods time out with `503`, causing all 25,000 browsers to fail together and fire *another* synchronized 25,000-request wave 2 seconds later—cascading outages across the remaining 9 gateway pods!
- **Architectural Fix**: Drain terminating gateways gradually by sending close frames (`1012 Service Restart`) to **500 sockets per second over 50 seconds** (`terminationGracePeriodSeconds: 90`), implement **exponential backoff with full random jitter** (`sleep = random(0, min(30000, 1000 * 2^attempt))`) in client SDKs, verify short-lived JWT signatures statelessly in gateway memory, and serve short gaps from the **in-memory/Redis Stream offset buffer** so reconnects almost never touch PostgreSQL.

### 3. Slow-Consumer Heap Explosion ("Half-Open Zombie Sockets")
- **Trigger**: Thousands of mobile viewers enter elevators or underground transit where radio packets vanish without transmitting a TCP `FIN` or `RST` packet. Meanwhile, a busy ticker pushes 15 messages/s into an unbounded per-client queue (or awaits `socket.write()` synchronously inside the broadcast loop).
- **Exact Cascade**: If synchronous, **1 single stalled socket blocks the broadcast loop** for all 24,999 healthy users on that pod! If queued asynchronously without a strict byte cap, once the kernel's TCP send buffer fills, frames accumulate infinitely in user-space heap until the pod hits its memory limit and **Kubernetes `OOMKill`s all 25,000 connections**!
- **Architectural Fix**: Enforce a non-blocking **bounded outbound ring buffer** per client (e.g., max `64` frames or `128 KB`, see [Backpressure and admission control](/architecture/20-backpressure-and-admission-control)). On buffer full: for **latest-state snapshots** (scoreboard totals, stock quotes, cursors), drop stale queued frames in place; for **strict delta streams**, immediately close the stalled socket (`4008 Slow Consumer`) so it reconnects and catches up cleanly once cell reception returns. Pair with **25-second `PING`/`PONG` read deadlines** to evict half-open TCP zombies within 35 seconds.

### 4. Silent Event Loss via Classic Fire-and-Forget Redis `PUB/SUB`
- **Trigger**: You distribute live order-execution or chat events to gateway pods via classic Redis `PUBLISH channel msg` without sequence offsets or stream retention.
- **Exact Cascade**: Classic `PUB/SUB` has **zero persistence and zero buffer**—any event published during the 350 ms window while a user's phone transitions between Wi-Fi and LTE (or while a gateway pod restarts) disappears permanently. The user's chat thread or trading blotter silently misses critical executions until a manual page refresh.
- **Architectural Fix**: Back every reliable live channel with a **monotonic offset log** (**Redis Streams**, **NATS JetStream**, or **Centrifugo** history streams) so clients detect `incoming_seq > local_seq + 1` or pass `Last-Event-ID` on reconnect to recover missed events deterministically.

### 5. Cross-Site WebSocket Hijacking (CSWSH) via Cookie-Only Handshake
- **Trigger**: Your WebSocket server authenticates `wss://api.app.co/live` solely using ambient browser cookies without validating the HTTP `Origin` handshake header or requiring a CSRF/ticket token.
- **Exact Cascade**: Because WebSocket upgrade requests are **not restricted by browser CORS preflight checks**, a malicious site `evil.example` opened in another tab executes `new WebSocket("wss://api.app.co/live")`—the browser attaches the victim's cookies automatically (unless `SameSite=Strict`), giving the attacker a full-duplex live read/write channel into the victim's account!
- **Architectural Fix**: Strictly validate the `Origin` header against an exact allowlist during the WebSocket `Upgrade` handshake (`403 Forbidden` on mismatch) **and** require a short-lived single-use connection ticket fetched via a CORS-protected `POST /v1/ws-ticket` endpoint.

## 💡 Tips & Tricks

- **Default Choice**: Reach for **SSE over HTTP/2+3** first whenever clients only *listen* to a live stream (LLM completions, CI logs, notifications, sports feeds, price tickers); it works natively with cookies, standard L7 proxies, CORS, and browser auto-reconnect without upgrading protocols.
- **CPU Efficiency**: Pre-marshal each broadcast message into wire bytes **once per gateway pod** outside the subscriber loop, then write that shared read-only byte buffer to all 25,000 local sockets—serializing JSON inside the per-client loop wastes **25,000× the CPU and garbage-collector allocations**!
- **Channel Separation**: Never mix **high-frequency ephemeral awareness** (60 Hz mouse cursors, "user is typing…") with **durable ordered state** (document edits, chat messages) on the same persisted stream; send cursors over an unpersisted, lossy-ok awareness channel that drops old frames freely under backpressure.
- **Edge Economics**: For workloads with tens of thousands of tiny, mostly idle rooms (e.g., 5-person document collaboration where users pause 30 seconds between bursts), **Cloudflare Durable Objects with WebSocket Hibernation** keeps edge WebSockets connected while hibernating room compute RAM to zero cost during quiet intervals.
- **Next-Gen Transport**: Building browser 60 Hz twitch games or live telemetry where one lost TCP packet causes **TCP Head-of-Line blocking** across unrelated frames? Use **WebTransport over HTTP/3 (QUIC)**, which gives browser JS both reliable streams and unreliable UDP-like QUIC datagrams over one congestion-controlled handshake.
- **Battery & Radio Stewardship**: On mobile clients, coalesce rapid server bursts into **50–100 ms UI batch frames** (`10–20 Hz` max for text/feeds) and pause non-essential streams when `document.visibilityState === "hidden"` for > 60 seconds; continuous trickles keep 5G cellular radios locked in high-power `RRC_CONNECTED` state and drain user batteries fast.

## ⚠️ Edge Cases & Gotchas

- **HTTP/1.1 Downgrade Deadlocking Multi-Tab Apps**: If an old corporate SSL-inspection proxy or misconfigured local dev server downgrades a viewer from HTTP/2 to **HTTP/1.1**, opening **6 tabs** with SSE freezes the entire web app on Tab 7 because all 6 origin connections are pinned! Always confirm `h2`/`h3` negotiation at your ingress, or multiplex SSE/WebSocket across tabs inside a single browser **`SharedWorker`** (1 network stream feeding `N` local tabs via `BroadcastChannel`!).
- **WebSocket `permessage-deflate` Memory Amplification**: Turning on WebSocket compression with default zlib sliding windows (`server_max_window_bits=15`) quietly allocates **`~256–300 KB` of native C zlib memory per idle socket**—turning 30,000 tiny connections into **9 GB of unexpected off-heap RAM**! Disable `permessage-deflate` for small messages or mandate `server_no_context_takeover` and `client_no_context_takeover`.
- **Multi-Line Data Truncation in Raw SSE Formatting**: In the `text/event-stream` wire grammar, a blank line (`\n\n`) terminates an event! If an AI token chunk or chat message contains an embedded newline (`"Hello\n\nWorld"`) and your formatter naively writes `data: Hello\n\nWorld\n\n`, the browser parses `"Hello"` and **silently drops `"World"`** as malformed header garbage! Always JSON-encode payloads onto a single line or prefix *every* split line with `data: `.
- **Revoked User Listening Forever on Long-Lived Streams**: Checking authentication *only* during the initial `HTTP GET /events` or WebSocket `101` handshake lets a fired employee or expired subscriber keep receiving live stream data for days as long as their laptop stays awake! Store `session_expires_at` on each connection state in the gateway and force periodic token renewal or disconnect (`4001 Unauthorized`) upon IAM revocation events.
- **Sticky Load-Balancer Imbalance After Scaling**: Never rely on IP-hash or cookie sticky sessions for WebSocket gateways—long-lived connections stay glued to older pods for hours while newly autoscaled pods sit empty! Because every gateway pod subscribes to the shared Redis Stream / NATS backbone, **any client can land on any least-connections pod** statelessly.
- **Proxy Idle Timeout Mismatch**: AWS ALB, Cloudflare, and Envoy default idle connection timeouts to **`60–100 seconds`**. Always set your server heartbeat interval (`15–25s`) to **less than half** the shortest intermediate proxy idle timeout along the path.

### Key Takeaways for Production Reviews
1. Choose **SSE over HTTP/2+3** for unidirectional live streams (AI tokens, tickers, feeds) and **WebSockets** only when frequent bidirectional messaging is genuinely required.
2. **Decouple stateful connection gateways** from stateless CRUD monoliths behind an **offset-indexed replay stream** (Redis Streams / NATS JetStream / Centrifugo) so backend deploys never drop sockets and mobile reconnects recover missed deltas without hitting PostgreSQL.
3. Bound **every client's outbound send buffer**, disable `permessage-deflate` sliding context takeover, validate `Origin` + short-lived tickets on handshake, and jitter all client reconnect timers.

## 🧠 Spot the Architecture Flaw

An AI workspace startup serves **80,000 concurrent online users** across **4 Node.js monolith pods (`8 GB RAM` each, `20,000` connections per pod)** behind an AWS Application Load Balancer:
1. Every browser tab opens a **WebSocket** (`wss://api.work.ai/live?jwt=<24h_bearer_token>`) directly to the Node.js monolith with **`permessage-deflate` enabled at library defaults** (`~300 KB` zlib sliding context per connection).
2. Backend workers broadcast workspace updates via classic **Redis `PUB/SUB`**; inside `redisSub.on('message')`, each pod loops over local sockets and calls `ws.send(JSON.stringify(event))` without checking `ws.bufferedAmount`.
3. When a socket closes, the frontend runs `setTimeout(connectWebSocket, 1000)` and immediately calls `GET /api/workspace/bootstrap` (a 90 ms PostgreSQL join) upon `onopen`.

Calculate the baseline memory footprint on each 8 GB pod right now, and trace the exact chain reaction when Pod 1 restarts during a routine code deploy.

<details>
<summary>Check your reasoning</summary>

1. **Immediate Off-Heap OOM Hazard (`6.0 GB` Zlib Contexts Alone per `8 GB` Pod)**:
   - On each pod, `20,000 sockets × 300 KB default permessage-deflate sliding window =` **`6.0 GB` of native C++ zlib memory** *before* Node.js V8 heap (`~1.5–2.0 GB`), kernel buffers, or normal CRUD HTTP requests! Unbounded `ws.send(JSON.stringify(...))` without `ws.bufferedAmount` caps pushes slow mobile sockets straight past `8.0 GB` into an `OOMKill`.
2. **Cascading OOM Domino + `20,000 QPS` PostgreSQL Stampede on Deploy**:
   - The instant Pod 1 restarts for a monolith code change, **20,000 sockets drop simultaneously**.
   - Exactly `1,000 ms` later (zero jitter!), all 20,000 clients reconnect onto the surviving **3 pods**—raising each surviving pod to **`26,667` sockets (`8.0 GB` in zlib buffers alone!)**, immediately **OOM-killing Pods 2, 3, and 4 in a complete cluster blackout**!
   - Simultaneously, because classic Redis `PUB/SUB` kept zero offset history, all reconnecting clients fire **20,000 concurrent 90 ms `GET /api/workspace/bootstrap` queries** at PostgreSQL (`1,800` concurrent DB connections needed!), collapsing the database.
3. **Credential Leak in Plaintext Logs**: Putting `?jwt=<24h_bearer_token>` in the WebSocket query URL writes every user's 24-hour credential into AWS ALB access logs and proxy logs.

**The Fix**: Extract real-time connections out of the CRUD monolith into a **dedicated connection gateway fleet**; use **SSE over HTTP/2** for unidirectional AI/notification streams (or disable `permessage-deflate` context takeover on WebSockets); authenticate via `HttpOnly` cookies or 30s single-use opaque tickets; back channels with **Redis Streams / Centrifugo** carrying monotonic `Last-Event-ID` offsets so brief reconnects replay missed deltas from memory without querying PostgreSQL; pre-serialize broadcast bytes once per pod, cap `bufferedAmount <= 128 KB`, drain sockets gradually over 60s on deploy, and add **full random jitter exponential backoff** on client reconnects.

</details>
