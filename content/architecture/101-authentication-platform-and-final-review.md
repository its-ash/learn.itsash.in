---
title: "Authentication platform and final review"
description: "Design identity, revocation and recovery across regions."
section: "Design challenges"
tags: ["design challenges", "sign-in", "identity service", "session", "resource policy"]
---

# Authentication platform and final review

Picture your security operations team paging you at 02:14 AM: a senior support engineer's laptop was compromised, and that account holds administrative privileges across three flagship applications running active-active in `us-east-1` and `eu-west-1`. At 02:14:30, InfoSec clicks **"Revoke All Sessions & Privileges"** — right as a transatlantic fiber cut partitions `eu-west-1` from the primary identity database in `us-east-1`.

In a textbook stateless-JWT setup where access tokens live for 60 minutes and gateways verify only the local RSA/EdDSA signature, the attacker continues exporting customer records in Europe for **59 minutes and 30 seconds** because stateless JWTs have no revocation kill switch! Conversely, in a naive centralized session setup where every API call makes a synchronous cross-region RPC to `us-east-1` to check session state, the transatlantic partition instantly takes down **100% of European customer traffic** — even read-only public pages and regular unrevoked users. A Principal Architect designs global identity around **audience-scoped short-lived tokens**, **push-replicated revocation bloom/epoch caches with bounded staleness**, **tiered fail-closed vs fail-open resource policy**, and **rigorous end-to-end production readiness review**.

### Design Challenge Brief & Capstone Review

Design a multi-region authentication and authorization platform serving **three distinct applications** (Consumer Storefront, Merchant Billing Portal, and Internal Staff Admin Console) active-active across two regions (`us-east-1` and `eu-west-1`):
- **Traffic & Latency SLA**: 5,000,000 active sessions generating **40,000 protected API requests/s** globally (`< 3 ms` p99 auth check overhead at regional gateways).
- **Hard Revocation Bound**: Revoked staff or compromised user access must be blocked globally within **10 seconds**, even during a cross-region control-plane outage or network partition.
- **Partition Behavior**: Public unauthenticated content must have **zero hard dependency** on the identity plane; during a regional revocation-stream stall exceeding 10 seconds, high-risk mutations and admin actions must **fail closed**, while low-risk read paths follow an explicit, auditable risk policy.

Sketch the sign-in, token-refresh, and revocation-propagation paths, identify the authoritative owner of identity versus resource permissions, and complete a Principal-level capacity, failure, and threat review.

### Quick Thought Experiment

If a user successfully signs in through your shared corporate Identity Provider and receives a valid signed JWT, should that token automatically authorize requests across all three applications (`Storefront`, `Merchant Billing`, and `Staff Admin`)?

<details>
<summary>Check your reasoning</summary>

Never! **Authentication** proves *who the principal is*, whereas **audience scoping (`aud`)** and **authorization policy** decide *which application that specific token was minted for* and *whether that principal currently holds permission on the target resource*. Allowing a single broadly scoped token across consumer and internal staff apps lets an XSS or browser-extension leak in the lowest-security app compromise the highest-security admin console (Cross-App Token Confusion). Each app must demand its own exact `aud` claim, appropriate authentication assurance (`acr`, such as hardware passkey MFA for staff), and independent resource policy evaluation.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Start a sign-in flow for the intended application.|Verify identity through the configured provider.|Track expiry and revocation within the required delay.|Check the requested operation against current permissions." actions="Verify,Create,Check,Revoke" fork="2" branch="Revocation" reason="Invalidate existing sessions" steps="Sign-in/Identity service/Session/Resource policy"}
::

::mask-matrix{title="Route behavior during a staleness stall" columns="Normal, Watermark stale > 5 seconds" rows="Public storefront,good;identity independent,good;never blocked|Consumer reads,good;local check,good;allow to token exp|Money moves,good;OPA tenant check,bad;fail closed 503|Staff admin,good;aud + FIDO2 passkey,bad;hard fail closed 503"}
::

The matrix condenses the staleness policy: once a region's revocation watermark ages past 5 seconds, money-moving and staff-admin routes fail closed with `503` while public and read-only paths continue.

Use OAuth 2.1 / OIDC Authorization Code Flow with **PKCE** (and WebAuthn/Passkeys MFA for staff), issuing **strictly audience-scoped (`aud`)** short-lived EdDSA access tokens (`5-minute` TTL for consumers, `60-second` PoP/mTLS-bound tokens for staff) paired with rotating `HttpOnly` refresh tokens stored in a multi-region consensus database (CockroachDB / Spanner). Meet the **10-second revocation SLA without 40,000 cross-region RPCs/s** by pushing revocation events + **heartbeat watermarks every 2 seconds** to regional Redis Clusters and Envoy L7 in-memory caches. If a region's revocation watermark ages past `5 seconds` (leaving `5 seconds` for L1 cache + NTP skew), Envoy automatically **fails closed** on staff/admin and protected write routes while serving public content completely unaffected.

### Concrete Multi-Region Identity Wiring Summary

- **Public Unauthenticated Path**: `Browser` → `Cloudflare CDN / Regional Origin` (100% decoupled from Identity Service, Redis, and Spanner).
- **Sign-In & Token Refresh Path**: `Client (OIDC + PKCE + Passkey/DPoP)` → `Regional Envoy` → `Identity Service (Isolated Argon2id Pool for Passwords)` → `3-Region Consensus Store (Spanner / CockroachDB: us-east-1, us-east-2, eu-west-1)` → `Audience-Scoped Ed25519 JWT + __Host- Rotating Refresh Cookie`.
- **40,000 RPS Protected Check & 10s Revocation Path**: `Spanner Outbox` → `Cross-Region Stream (Revocations + 2s Signed Watermark)` → `Dedicated Regional Redis (noeviction) + Pub/Sub` → `Envoy L1 Cache (<0.5 ms Ed25519 + aud + sid + auth_version + Watermark Freshness Gate)` → `OPA / Cedar Sidecar Resource Policy` → `Application Service`.

</details>

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## Production Topology & Component Wiring

A resilient multi-region identity architecture separates **authentication (who you are)**, **revocation freshness (is your credential still alive right now)**, and **authorization (what this specific app allows you to touch)**:

1. **Public vs Protected Edge Split (Cloudflare CDN + Regional Envoy L7 Gateways)**: Public routes (`/catalog`, `/docs`, static assets) are served directly from CDN/origin caches with **zero middleware dependency** on the Identity Service — removing identity as a single point of failure for public availability. Protected traffic enters regional **Envoy L7 proxies** in `us-east-1` and `eu-west-1`.
2. **OIDC Identity Service & Passkey/MFA Engine**: Sign-in initiates an **OIDC Authorization Code + PKCE** flow (never Implicit flow) pinned to the requesting application's `client_id` and `aud` (e.g., `aud = "app.merchant-billing"`). Staff accounts require phishing-resistant **FIDO2 / WebAuthn Passkeys** and device posture attestation. Password verification runs on isolated compute pools tuned for memory-hard **Argon2id** hashing so a credential-stuffing attack cannot starve token-validation or refresh CPU.
3. **Global Consensus Session & Identity Ledger (CockroachDB / Cloud Spanner)**: User credentials, `auth_version` (per-user global revocation epoch integer), refresh-token families, and staff role bindings live in a multi-region strongly consistent database (**3-region quorum** across `us-east-1`, `us-east-2`, and `eu-west-1` so losing any single region preserves write quorum!). Refresh token rotation detects replay: if a stolen already-rotated refresh token is presented twice, the Identity Service immediately increments `user.auth_version` and kills the entire session family.
4. **Low-Latency Revocation Stream & Heartbeat Watermark (Kafka / NATS JetStream → Regional Redis + Envoy Local Cache)**:
   - Every access JWT carries `(sub, sid, aud, auth_version, iat, exp)` signed with **Ed25519** (asymmetric public keys distributed via JWKS cached locally in Envoy with key-rotation `kid` overlap).
   - Whenever an admin revokes a session, disables a staff user, or rotates roles, the Identity Service commits to Spanner/CockroachDB and publishes `{sid, sub, min_valid_auth_version}` via transactional outbox to a cross-region revocation stream, updating **Regional Redis** (`SETEX revoked:sid:{id} 360` and `SET user:ver:{sub} {ver}`) and broadcasting via Redis Pub/Sub to **Envoy local worker memory** within `< 400 ms`.
   - Crucially, the publisher also emits a monotonically timestamped **Revocation Heartbeat Watermark** (`watermark_ts`) every **2 seconds**.
5. **Bounded-Staleness Gateway Enforcement (`10s` SLA Guarantee)**: On each of the 40,000 protected requests/s, Envoy verifies the Ed25519 JWT signature in `~40 µs` locally and checks local memory / local-region Redis (`< 0.5 ms`) for `sid` revocation and `watermark_ts`:
   - **Normal (`now - watermark_ts <= 8s`)**: Fast local allow/deny decision with zero cross-region calls.
   - **Partitioned / Stale (`now - watermark_ts > 8s`)**: Envoy knows its revocation feed might have missed an event during the last 8+ seconds! For `aud = "app.staff-admin"` and all mutating HTTP/gRPC methods (`POST/PUT/PATCH/DELETE`, billing exports, PII reads), Envoy **fails closed** (attempts a direct fallback quorum read or rejects with `503 Service Unavailable — Policy Freshness Unverified`), guaranteeing the **10-second revocation bound is never violated** even during total regional isolation!
6. **Fine-Grained Resource Policy Engine (Open Policy Agent / Zanzibar Sidecars)**: Authentication (`sub` is Alice) is never confused with authorization (can Alice refund Order #992 in Tenant #44?). Downstream services evaluate `(sub, aud, tenant_id, action, resource_owner)` locally via **OPA / Cedar** policy bundles and regional permission replicas, enforcing strict tenant and audience boundaries.

### Partition & Staleness Degradation Policy Matrix

| Route / Operation Tier | Token & Binding Requirement | Normal Mode (`Watermark <= 5s`) | Partitioned / Stale Mode (`Watermark > 5s`) | Rationale & Blast-Radius Guarantee |
| :--- | :--- | :--- | :--- | :--- |
| **Public Storefront & Docs** | None (Anonymous CDN / Origin) | **Allow** (Zero Identity dependency) | **Allow 100%** (Zero Identity dependency) | Identity outage never takes down public revenue catalog or marketing pages. |
| **Consumer Read-Only APIs** | `aud=storefront`, `300s` Ed25519 JWT | **Allow** (`<0.5 ms` local Envoy check) | **Allow up to token `exp`** (logged as degraded-read) | Preserves shopping cart viewing during brief WAN blips where financial mutation isn't occurring. |
| **Consumer & Merchant Writes** | `aud=billing/storefront` + Idempotency Key | **Allow** + OPA tenant ownership check | **Fail Closed (`503`)** or fallback direct Spanner quorum check | Prevents revoked/compromised account from moving money or altering payout bank details. |
| **Staff Admin Console (All Ops)** | `aud=staff-admin`, `60s` JWT + FIDO2 Passkey + `mTLS/DPoP` | **Allow** + real-time OPA audit log | **Hard Fail Closed (`503`) at `Watermark > 5s`** (+ `5s` max clock skew = **`<= 10s` hard bound**) | Mathematically guarantees terminated/compromised staff access stops globally within `10 seconds`. |

## Technology Choices & Critical Parameters

| Layer | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Token Cryptography** | EdDSA (Ed25519) + OIDC PKCE | Consumer Access TTL `300s`, Staff Access TTL `60s` + mTLS/DPoP binding, Refresh TTL `14d` with single-use rotation (`3s` network-retry grace), JWKS overlap `24h` | Using symmetric `HS256` forces every downstream microservice to hold the master signing secret — one compromised microservice can forge global admin tokens! |
| **Password Hashing** | Dedicated Argon2id Worker Pool | `memory=64MB (65536 KiB)`, `iterations=3`, `parallelism=1`, max concurrent hashes per node capped by semaphore (`CPU_cores * 2`) | Running unbounded Argon2id hashes inside the main API pool during a 5,000-RPS credential-stuffing attack allocates `320 GB/s` of RAM and triggers instant container OOMKills. |
| **Global Session Store** | Cloud Spanner / CockroachDB (3-Region Quorum) | Quorum across `us-east-1`, `us-east-2`, `eu-west-1`; `statement_timeout=1500ms`; indexed on `(user_id)` and `(refresh_token_hash)` | Putting the session DB in a single region without cross-region consensus blocks all token refreshes, sign-ins, and revocations when that single region goes dark. |
| **Revocation Cache** | Regional Redis Cluster 7 + Envoy L1 RAM | Heartbeat watermark interval `2s`, stale cutoff `8s` (leaving `2s` safety margin under `10s` SLA), `maxmemory-policy=noeviction` on revocation keys | Using `allkeys-lru` on a shared Redis instance allows noisy product-catalog cache fills to silently evict active `revoked:sid:*` entries and **re-admit banned attackers**! |
| **Policy Engine** | OPA / AWS Cedar Sidecar | Signed policy bundle polling/push `5s`, strict `aud` exact-match check, default-deny (`allow = false`) on missing attribute or stale policy state | Accepting any valid IdP JWT without checking `aud == "app.staff-admin"` lets a token stolen from a low-security consumer forum authenticate directly against internal admin APIs. |

## Capacity & Sizing Math

Let us verify the capacity sheet for **5,000,000 active sessions**, **40,000 protected RPS**, and **peak morning login storms**:

| Subsystem | Formula / Sizing Equation | Calculated Load / Footprint | Production Deployment Target |
| :--- | :--- | :--- | :--- |
| **Gateway JWT Verify** | `40,000 RPS` Ed25519 verify (`~25,000 ops/s/vCPU`) | `1.6 vCPU` cores globally (`< 6%` of 32 Envoy cores) | **4 Envoy pods/region × 4 vCPU** (`< 0.1 ms` crypto overhead, zero cross-region RPCs) |
| **Token Refresh Traffic** | `5,000,000 sessions / 300s` (or `900s` consumer + `60s` staff) | `5,600–16,667 refreshes/s` globally | **3-region Spanner / CockroachDB** (`6 nodes × 16 vCPU`), `p99 < 12 ms` quorum commit |
| **Revocation Redis RAM** | `5M users × (8B auth_ver + 112B key/jemalloc)` + `200k` revoked `sid`s | `600 MB + 31 MB = 631 MB` × `1.3` frag = `~820 MB` | **Dedicated `noeviction` Redis (`2 × 4 GB` nodes/region)** — `< 21%` RAM used |
| **Argon2id Password Pool** | `400 logins/s × 0.12s CPU` (`64 MB` RAM per concurrent hash) | `48 vCPUs` saturated + `3.1 GB` active hashing RAM | **Isolated 12-pod Login Pool (`8 vCPU, 16 GB RAM` each)** capped by concurrency semaphore |
| **10-Second Revocation Budget** | `2s` watermark tick (`fail-closed > 5s`) + `1s` Envoy L1 + `4s` NTP/transit | **`<= 10.0 seconds` strict upper bound** | Never violated even under 100% transatlantic fiber cut |

### Step-by-Step Sizing Walkthrough

- **Protected Request Validation vs Central Bottleneck**:
  - At **40,000 protected requests/s**, calling a single central introspection DB on every API call requires 40,000 cross-AZ/cross-region DB reads/s and adds `80–120 ms` transatlantic latency to European users.
  - With `300s` access JWTs + local Envoy Ed25519 verification (`~25,000 verifications/sec per single vCPU core` → across 16 Envoy cores per region, consumes `< 6%` CPU) + local L1/Redis revocation lookup:
    - Token refresh rate at steady state: `5,000,000 active sessions / 300s` ≈ **16,667 refreshes/s** (or `~5,555 refreshes/s` with `900s` consumer TTL + `60s` staff TTL).
    - Envoy L1 negative-revocation cache (`1-second` local TTL) reduces regional Redis checks from 40,000 RPS down to local memory hits + pub/sub instant invalidations while still staying comfortably inside `1s + 8s watermark = 9s < 10s` revocation SLA!
- **Revocation & Session Redis Memory Math**:
  - Only **revoked** tokens need denylist storage until their short `300s` natural JWT `exp` elapses! Even during an extreme security incident revoking `200,000` sessions within a 5-minute window: `200,000 keys × (64B key/value + 90B Redis dict/jemalloc overhead) = 30.8 MB`!
  - Storing `auth_version` integers for all `5,000,000` active users (`user:ver:{uuid}` → 8-byte int + 90B Redis metadata = `~120 bytes/user`): `5,000,000 × 120 bytes = 600 MB raw`.
  - With `1.3×` allocator fragmentation and dedicated isolation (`noeviction`), **two 4 GB Redis nodes per region** (primary + replica) hold the entire global active revocation state in `< 20%` RAM utilization.
- **Argon2id Login Pool Sizing (The Hidden CPU/RAM Trap)**:
  - Morning enterprise login peak: **400 password sign-ins/s** (passkeys use fast ECDSA verify, passwords require Argon2id).
  - Each Argon2id hash (`64 MB RAM, ~120 ms CPU` on 1 core) handles `~8.3 logins/s per vCPU`.
  - `400 logins/s / 8.3` = **49 vCPUs continuously saturated** and `49 × 64 MB = 3.14 GB` concurrent hashing RAM.
  - Provisioning a dedicated **12-pod Login Worker Pool** (`8 vCPU, 16 GB RAM` each = `96 vCPUs` total, bounded by an entry queue + per-IP/account rate limiter) handles 2× morning peak while isolating Envoy and Refresh endpoints from password-hashing CPU starvation.

## Failure Modes: What Happens When You Skip This

1. **Cross-Application Token Confusion (Missing `aud` Validation)**:
   - *Trigger*: All three apps trust the shared company Identity Service's JWKS signing key, and the Merchant Billing API middleware checks `jwt.verify(token, jwks)` + `token.exp > now` without checking `token.aud`.
   - *Exact Cascade*: An XSS bug or malicious browser extension on the low-privilege Consumer Storefront steals a valid JWT (`aud: "app.storefront", sub: "user_88"`). The attacker replays that exact JWT against `api.merchant-billing.internal` — because `user_88` also happens to be a finance employee, the Billing API accepts the storefront token and grants full wire-transfer access!
   - *Architectural Fix*: Require **exact `aud` (Audience) and `azp` (Authorized Party) enforcement** at every service boundary, issue separate least-privilege tokens per application, and require step-up WebAuthn MFA (`acr = "phr"` phishing-resistant claim) specifically for Staff Admin audiences.
2. **Stale Revocation Cache Violating the 10-Second SLA Under Partition**:
   - *Trigger*: Regional Redis in `eu-west-1` caches `session_valid = true` (or holds a denylist) while the Kafka replication link from `us-east-1` silently drops packets for 12 minutes, and there is no heartbeat watermark check.
   - *Exact Cascade*: InfoSec revokes a rogue admin in `us-east-1` at `02:14:30`. `eu-west-1` Redis sees no `revoked:sid` key (because replication stalled!) and treats silence as "not revoked," allowing the attacker to drain European databases for 12 full minutes.
   - *Architectural Fix*: Invert silence from *implicit allow* to **explicit freshness verification**: require a cryptographically signed **revocation stream watermark** every `2 seconds`. Once `now - latest_watermark > 8 seconds`, all staff routes and sensitive mutations **fail closed** automatically until freshness is restored or re-verified against quorum.
3. **JWKS Key-Rotation Global Lockout Outage**:
   - *Trigger*: Automated secret rotation generates a new Ed25519 signing key (`kid = "key-2026-12b"`), immediately deletes the old public key from `/.well-known/jwks.json`, and starts signing tokens with the new key while Envoy gateways cache JWKS for `15 minutes`.
   - *Exact Cascade*: Every newly signed token fails verification on gateways still holding the old cached JWKS (`Unknown kid`), AND every existing user's 4-minute-old token fails on gateways that fetched the new JWKS lacking the old key — causing a **100% global authentication outage** across all three apps!
   - *Architectural Fix*: Execute **three-phase key rotation**: (1) Publish the new public key (`kid_new`) into `jwks.json` alongside `kid_old` **24 hours before** signing anything with it; (2) Switch the signer to `kid_new` once all caches hold both keys; (3) Remove `kid_old` only after `max_token_ttl + clock_skew` has elapsed (or via explicit emergency key-compromise kill list).
4. **Refresh-Token Rotation False-Positive Logout Storm**:
   - *Trigger*: Strict single-use refresh token rotation immediately revokes the entire user session family if the same refresh token arrives twice within 50 milliseconds — and a mobile app fires two parallel API tabs on wake-from-sleep, or NGINX retries a dropped response over flaky cellular.
   - *Exact Cascade*: Legitimate users on spotty train Wi-Fi get logged out across all devices 50,000 times a day, flooding support queues.
   - *Architectural Fix*: Store `replaced_by_token_id` and `rotated_at_ms` on the consumed refresh token; allow a **2-to-3-second idempotent network-retry window** from the same device binding (`DPoP` thumbprint) returning the same newly issued token pair, while triggering full family revocation on any replay arriving after the retry window or with mismatched device proof.

## 💡 Tips & Tricks: Principal Final Review Checklist

Because this chapter concludes the Architecture & System Design track, apply this **5-Pillar Principal Production Readiness Review** to this authentication platform — and to every system you ever design:

- **Capacity & Bottleneck Sheet**: Never accept RPS estimates without translating them via Little's Law (`Concurrency = RPS × Latency`), per-key memory overhead (`payload + allocator/dict metadata × fragmentation × replica headroom`), and worst-case burst multipliers (morning login wave, cellular reconnect storm, stadium opening bell).
- **Explicit Partition & Degradation Matrix**: Document ahead of time which routes **fail closed** (staff admin, money movement, PII mutation when policy watermark > `8s`) versus which routes **survive independently** (public storefront browsing, static docs, cached read-only catalog with zero auth-service coupling).
- **Region-Loss & Rollback Runbook**: Rehearse losing an entire cloud region (`us-east-1` blackhole) under synthetic load once a quarter; verify DNS/Anycast failover time, 3-region consensus quorum survival, connection pool storm limits on surviving regions, and safe zero-downtime schema/key rollback stages.
- **Threat & Blast-Radius Isolation**: Isolate memory-hard password hashing pools from fast token-refresh pools, enforce `noeviction` on dedicated security/revocation Redis clusters, bind high-privilege tokens to hardware/client keys (`mTLS` or `DPoP`), and audit every `aud` and `tenant_id` boundary with automated negative integration tests.
- **Unit Economics**: Track **monthly infrastructure cost per 1,000 active accounts (MAU)** and per 1M authenticated requests; pushing `99%` of token verification to local `40 µs` Ed25519 checks + regional watermarks instead of central cross-region DB lookups cuts cloud network egress and Spanner compute bills by `>85%`.

### Naive Auth Architectures vs Principal Bounded-Staleness Identity

| Requirement | Stateless 60m JWT Only | Central Cross-Region DB Check | Principal Short Ed25519 + Watermark + Quorum |
| :--- | :--- | :--- | :--- |
| **Normal Latency Overhead** | `< 0.1 ms` local verify | `80–140 ms` cross-region RTT | `< 0.5 ms` local Envoy Ed25519 + regional Redis/L1 |
| **10-Second Staff Revocation** | **Fails** (`3,600s` exposure window!) | Meets `10s` when up | **Guaranteed `<= 10s`** (`2s` watermark + `5s` fail-closed gate) |
| **Transatlantic Fiber Cut** | Stays up, **revocations broken** | **100% EU outage** (all traffic dies) | Public `100%` up; Consumer reads survive; Staff/Writes safely fail closed |
| **Cross-App Isolation** | Shared `HS256` secret / missing `aud` | Coupled session cookie across apps | Asymmetric `Ed25519` + strict per-app `aud` + `__Host-` cookies + OPA |
| **Credential-Stuffing Resilience** | Hash CPU starves API validation | DB connection pool exhaustion | Isolated semaphore-capped Argon2id worker pool |

## ⚠️ Edge Cases & Gotchas

- **Permission Elevation / Demotion Stale Claims**: Embedding detailed RBAC permission arrays (`roles: ["refund_approver", "export_pii"]`) inside a JWT means demoting an employee won't strip that specific permission until token refresh unless you bump `user.auth_version` on every role change! Keep JWTs minimal (`sub, sid, aud, auth_version`) and increment `user.auth_version` on any privilege reduction so gateways force an immediate token refresh or policy re-evaluation.
- **Clock Skew False Rejections (`nbf` / `iat` / `exp`)**: Container hosts with slight NTP drift (`1–3 seconds`) will reject freshly minted tokens from another host with `Token used before issued (nbf)`. Configure a bounded **`leeway = 5 seconds`** on JWT `nbf`/`exp` validation while subtracting that 5-second leeway from your watermark budget (`watermark_max_age <= 5s` if `leeway = 5s` to strictly preserve a hard `10s` mathematical upper bound!).
- **Browser Cookie Scope Leakage Across Subdomains**: Setting a shared session cookie on `Domain=.company.com` transmits that cookie automatically to *every* subdomain (`marketing-wordpress.company.com`, `staging-pr-42.company.com`). Always use **`__Host-` prefixed cookies** (which browsers enforce must have `Secure`, `Path=/`, and **no `Domain` attribute**, locking the cookie strictly to the exact origin host).
- **Fail-Open Exception Handling Bugs**: A surprisingly common CVE in auth middleware occurs when a Redis timeout throws an uncaught exception that bypasses the `if (isRevoked)` branch and falls through to `next()`. Structure every policy check as **initialized `decision = DENY`**, flipping to `ALLOW` only after positive cryptographic, audience, watermark-freshness, and non-revocation proofs succeed.
- **Service-to-Service Token Forwarding (Confused Deputy)**: If Service A receives a user's `aud = "app.storefront"` JWT and blindly forwards that raw user JWT when calling internal Service B, Service B either weakens its `aud` validation (opening cross-app confusion) or rejects legitimate downstream calls. Exchange tokens via **OAuth 2.0 Token Exchange (RFC 8693)** or attach workload mTLS SPIFFE identities (`spiffe://prod/ns/storefront/sa/checkout`) alongside explicit actor claims (`act`).
- **Break-Glass Admin Lockout Paradox**: If your Staff Admin Console relies on your own Identity Service to log in, and a bad OPA policy push locks out every engineer during an outage, nobody can log in to roll back the broken policy! Maintain an audited, hardware-YubiKey-gated, out-of-band **Break-Glass SSH / Cloud IAM Emergency Rollback Path** independent of the customer/staff OIDC plane and test it during quarterly chaos drills.

### Final Capstone Runbook: Detection, Containment & Recovery Verification

1. **Detecting Revocation Lag or Consensus Degradation**: Continuously run a synthetic **"Canary Revoke Probe"** every 15 seconds in both `us-east-1` and `eu-west-1` (mint a test staff session, call Revoke in Region A, poll protected canary endpoint in Region B every 500 ms, and page SREs immediately if revocation visibility exceeds `3.0 seconds` or watermark age crosses `4.0 seconds`).
2. **Containing Regional Partition Impact**: When transatlantic replication severs, `eu-west-1` watermark crosses `5.0 seconds` and Envoy flips protected writes and `aud = staff-admin` routes to `503 Fail-Closed` within the `10-second` bound, while public catalog browsing (`100%`) and 3-region Spanner quorum (`us-east-1` + `us-east-2` majority) continue operating safely without split-brain.
3. **Verifying Full Recovery**: Upon fiber restoration, confirm (a) `eu-west-1` consumes all queued revocation offsets from the stream catch-up log *before* advancing its regional `watermark_ts` to current wall clock (never emit a fresh watermark ahead of unapplied revocation events!), (b) Canary Revoke Probe passes `< 1s` cross-region enforcement, and (c) audit logs show zero post-revocation staff mutations beyond the `10.0s` SLA window.

## 🧠 Spot the Architecture Flaw

An enterprise architect designs a multi-region identity platform for `40,000 protected RPS` with a strict **10-second staff revocation SLA**:
1. Users receive **15-minute `RS256` JWTs** containing `{sub, roles, exp}`.
2. To avoid hitting the database, API gateways cache validated JWT results and user permissions locally in memory for **60 seconds**.
3. When an admin clicks "Revoke Staff User," the Identity Service writes `revoked:user:{id}` into a **shared regional Redis Cluster** (which also caches 18 GB of storefront product recommendations on `20 GB` nodes configured with `maxmemory-policy = allkeys-lru`), replicated asynchronously from `us-east-1` to `eu-west-1`.

**Identify three separate ways a revoked staff member can continue executing privileged admin actions well past the 10-second SLA — even when all servers are up — and fix each one.**

<details>
<summary>Check your reasoning</summary>

1. **60-Second Positive Gateway Cache Defeats 10-Second SLA**: Because API gateways cache positive auth/permission decisions locally for `60 seconds` without push invalidation, a revoked admin continues making privileged API calls against that gateway pod for up to **60 seconds** (6× slower than the 10-second SLA) even under healthy network conditions!
   - *Fix*: Keep gateway local negative-revocation cache to `<= 1 second` backed by instant Redis Pub/Sub push invalidation (`< 400 ms` propagation), and issue `60-second` PoP-bound tokens for staff accounts.
2. **Shared `allkeys-lru` Redis Evicting Security Denylist Keys**: Sharing a `20 GB` Redis cluster between `18 GB` of product-recommendation cache and `revoked:user:*` security keys under `maxmemory-policy = allkeys-lru` means a burst of storefront browsing allocates memory and **LRU-evicts `revoked:user:{id}` keys** that haven't been read in a few minutes! Once evicted while the 15-minute JWT is still unexpired, the revoked attacker regains full access!
   - *Fix*: Never co-locate security revocation state with best-effort application caches. Provision a **dedicated, isolated Revocation Redis Cluster** configured with `maxmemory-policy = noeviction` and alert at `60%` memory usage.
3. **Silent Async Replication Lag Under Cross-Region Partition**: Asynchronous Redis/stream replication between `us-east-1` and `eu-west-1` offers no delivery time bound during a WAN brownout or partition; without a heartbeat watermark, `eu-west-1` has no way to distinguish *"no revocations happened in the last 3 minutes"* from *"the replication link died 3 minutes ago."*
   - *Fix*: Broadcast a signed **2-second heartbeat watermark** from the consensus identity ledger; account for any NTP clock-skew leeway (`e.g., 5s watermark + 1s L1 cache + 4s clock/transit bound <= 10s`), and automatically **fail closed** on staff/admin and protected write endpoints whenever the regional watermark exceeds its freshness threshold.

</details>

**Related lesson** · [Tenant isolation](/architecture/61-tenant-isolation)
