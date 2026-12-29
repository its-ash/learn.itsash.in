---
title: "Authentication vs authorization"
description: "Check identity and resource access independently."
section: "Security and isolation"
tags: ["security and isolation", "identity provider", "verified subject", "policy", "resource"]
---

# Authentication vs authorization

💡 **In plain English**: **Authentication** proves *who you are* (password, OTP, JWT signature). **Authorization** proves *what you're allowed to do* (RBAC roles, row-level ACLs, tenant isolation). Every API call re-checks both; the authn token only proves identity at time-of-issue, not current permissions. Verify authz fresh on every privileged request.

Picture a multi-tenant B2B project management SaaS.
Alice signs in legitimately with her corporate passkey, receives a valid cryptographic session token as an `editor` in `Acme Corp`, and opens `GET /api/v2/projects/84920`.
Curiosity strikes: she edits one digit in the URL to `GET /api/v2/projects/84921`—a confidential M&A board belonging to `Globex Inc`.

If the backend API middleware only checks *"Is Alice logged in with a valid token?"* and *"Does Alice hold the `editor` role?"*, the database query `SELECT * FROM projects WHERE id = 84921` happily returns Globex's M&A secrets to Alice!
Even today, **Broken Object-Level Authorization (BOLA / IDOR)** sits at **#1 on the OWASP API Security Top 10** because teams conflate proving *who someone is* with proving *which specific record they are allowed to touch*.

A Principal Architect enforces an unbreakable boundary between **Authentication (AuthN)**—*cryptographically verifying the identity of the caller (human or workload)*—and **Authorization (AuthZ)**—*evaluating whether that verified subject holds permission to execute a specific action on a specific resource within a verified tenant context right now*.
Authentication happens at the perimeter and yields an immutable verified subject; authorization happens **at every single resource boundary, GraphQL resolver, and database transaction**, and must be re-verified whenever asynchronous background workers execute hours later.

::request-flow{notes="Validate sign-in using the configured identity provider.|Carry verified identity separately from client input.|Check action, ownership and tenant membership.|Serve only the permitted record or deny access." actions="Verify,Check,Allow,Deny" fork="3" branch="Access denied" reason="Permission missing" steps="Identity provider/Verified subject/Policy/Resource"}
::

::mask-matrix{title="Identity and access checks by caller shape" columns="Browser BFF, External partner, Internal workload, Background worker" rows="Proof of identity,good;0.4 ms cookie resolve,good;EdDSA exp 5-15 min,good;mTLS SVID 1h TTL,good;re-check on execute|Client header trust,bad;stripped at ingress,bad;stripped at ingress,bad;SPIFFE identity only,bad;stripped at ingress|Object-level check,bad;delegated to domain,bad;delegated to domain,bad;OPA eval 0.3 ms,good;SpiceDB recheck"}
::

### Quick Thought Experiment

To stop regular `viewer` users from deleting invoices, a frontend team hides the "Delete Invoice" button in React whenever `currentUser.role !== 'admin'`, and ships the release.
How long does it take a curious user to delete an invoice—and where must the actual check live?

<details>
<summary>Check your reasoning</summary>

**About 10 seconds in browser DevTools (`Copy as cURL` → change `GET` to `DELETE /api/v1/invoices/9921`).**

The browser is completely untrusted caller-controlled presentation software.
Hiding a button in React, Vue, or SwiftUI prevents accidental clicks by honest users; it provides **zero security**.
Every state-reading and state-mutating API endpoint must enforce authorization independently on the server against the verified session identity, resource ownership, and tenant membership before touching data.

</details>

## Production Topology & Component Wiring

A battle-tested identity and access architecture combines ultra-fast stateless signature verification at the edge with revocable session control, fine-grained relationship authorization at the domain tier, and row-level defense-in-depth at the database.

1. **Identity Provider & Browser Session Boundary (OIDC / WebAuthn IdP + Phantom Token Gateway)**:
   - Users authenticate via **OAuth 2.1 Authorization Code + PKCE** and phishing-resistant **WebAuthn / Passkeys** against a dedicated Identity Provider (Keycloak, Ory Hydra, Okta, or Auth0).
   - Instead of storing raw JWTs in browser `localStorage` (where a single third-party script XSS steals irrevocable tokens), the ingress **Backend-for-Frontend (BFF) / API Gateway** implements the **Phantom Token Pattern**: the browser holds only a 128-bit opaque `__Host-sid` cookie (`HttpOnly; Secure; SameSite=Lax`), which the gateway exchanges via an ultra-fast Redis lookup (`< 0.4 ms`) for a short-lived (`60–300 second`), asymmetrically signed (`EdDSA` / `ES256`) internal JWT.
2. **Edge Ingress Sanitization & Verification (Envoy Proxy + Cached JWKS)**:
   - For external API partners presenting `Bearer` JWTs directly, Envoy verifies the `EdDSA` signature locally against cached public keys (`.well-known/jwks.json`), enforces strict `iss` (Issuer), `aud` (Audience), and `exp` (`≤ 5–15 min`) claims, and checks a pushed Redis revocation denylist (`jti` / user revocation timestamp).
   - Envoy **unconditionally strips all client-supplied identity headers** (`X-User-Id`, `X-Tenant-Id`, `X-Roles`) and establishes workload-to-workload identity over **SPIFFE/SPIRE mutual TLS (mTLS)** when forwarding the verified context to internal microservices.
3. **Domain Policy Decision Tier (OPA Sidecar / Cedar + SpiceDB Zanzibar Graph)**:
   - Inside `ProjectService`, handlers never read `tenant_id` or `owner_id` from unverified client JSON bodies.
   - For role and attribute rules (RBAC/ABAC—e.g., *"Billing admins can refund invoices under $5,000 during active subscription"*), the service queries an in-process library (AWS Cedar) or localhost **Open Policy Agent (OPA)** sidecar (`< 0.3 ms`).
   - For hierarchical sharing, nested folders, cross-team groups, and document ACLs (**ReBAC**), the service calls a **Google Zanzibar engine** (**SpiceDB** or **OpenFGA**, backed by PostgreSQL/CockroachDB + consistent-hash dispatch caching) asking the exact tuple check: *`Check(subject="user:alice", permission="edit", object="project:84921")`*.
4. **Database Defense-in-Depth (PgBouncer Transaction Pool + PostgreSQL RLS)**:
   - Even if an engineer accidentally writes `SELECT * FROM projects WHERE id = $1` without a tenant filter in a new endpoint, the database blocks cross-tenant access structurally.
   - Every transaction opens `BEGIN`, executes `SET LOCAL app.current_tenant_id = $1` and `SET LOCAL app.current_actor_id = $2` using the cryptographically verified context, and PostgreSQL **Row-Level Security (`FORCE ROW LEVEL SECURITY`)** filters every read and mutation at the storage engine level.
5. **Asynchronous Job & Webhook Re-Authorization (Kafka / Temporal Worker)**:
   - Scheduled exports, bulk deletes, and AI agent background tasks store `(actor_sub, tenant_id, action, resource_id)` in the job payload—never a pre-authorized boolean bypass.
   - At execution time (even 12 hours later), the worker re-queries SpiceDB/OPA to verify the user's account is still active and still holds `export` permission on that resource before reading a single database row.

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## Technology Choices & Critical Parameters

Every authentication token format and authorization engine trades revocation speed and expressiveness against header size, cache coherence, and per-request latency.

| Layer / Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Token Cryptography (AuthN)** | **Asymmetric `EdDSA` (Ed25519) or `ES256`** JWT + Rotating Refresh Tokens | Access token `exp = 300s` (5m); explicit `alg` allowlist (`["EdDSA"]`—ban `"none"` & symmetric `"HS256"`); strict `iss` & `aud` checks; refresh token reuse detection revokes entire token family. | Sharing one symmetric `HS256` secret across 30 microservices lets *any* compromised low-tier service **mint forged `superadmin` tokens** for the entire company! Long `24h` JWTs leave zero emergency offboarding kill switch. |
| **Session Transport** | **Phantom Token** (`__Host-` Opaque Cookie externally → `60s` JWT internally) | Cookie: `__Host-sid` (`128-bit` CSPRNG, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`); Redis session `TTL = 8h` absolute, `30m` idle sliding. | Stuffing 300 enterprise RBAC group UUIDs directly into a browser cookie JWT swells headers past `8 KB–16 KB`, causing NGINX/ALB `400/431 Request Header Fields Too Large` outages for your biggest enterprise admins! |
| **Authorization Model (AuthZ)** | **Cedar / OPA** (ABAC policy rules) + **SpiceDB / OpenFGA** (Zanzibar ReBAC graph) | OPA bundle poll `15s` (or push), local eval `< 0.3 ms`; SpiceDB `quantization_interval = 5s`, `max_caveat_depth = 15`, consistency `at_least_as_fresh(ZedToken)` on mutated objects. | Pure flat role strings (`role="editor"`) implode once enterprise customers demand nested folder inheritance, temporary guest links, or org-unit delegation—creating 9-way SQL `JOIN` queries that collapse at `5,000 RPS`. |
| **Database Guardrail** | **PostgreSQL RLS** (`ENABLE` + `FORCE ROW LEVEL SECURITY`) | Runtime DB user created with `NOBYPASSRLS NOSUPERUSER` (separate from migration owner!); `SET LOCAL` inside explicit `BEGIN...COMMIT` over PgBouncer `pool_mode=transaction`. | Using session-level `SET` (omitting `LOCAL`) on PgBouncer transaction pooling **bleeds User A's security context onto User B's next request** when PgBouncer reuses the warm PostgreSQL backend connection! |
| **Workload Identity** | **mTLS with SPIFFE / SPIRE** (short-lived X.509 SVIDs) + RFC 8693 OBO | X.509 SVID `TTL = 1h`, rotated automatically at `30m`; Envoy RBAC matches caller SPIFFE ID *plus* **On-Behalf-Of (OBO)** delegated user token scopes. | Static `X-Internal-Api-Key` env vars never get rotated, leak in debug logs, and turn microservices into "confused deputies" where any internal caller can execute database mutations as root. |

## Capacity & Sizing Math

Let us size both the **Security Test Matrix** and the **Runtime AuthN + AuthZ Fleet (Envoy + Redis Sessions + SpiceDB)** for a B2B SaaS platform serving **50,000 peak user RPS** with **5,000,000 active logged-in sessions**:

| Sizing Dimension | Calculation & Overhead Factors | Concrete Production Numbers |
| :--- | :--- | :--- |
| **1. Policy Verification Matrix** | `4 roles` (`owner`, `admin`, `editor`, `viewer`) × `3 actions` (`read`, `update`, `delete`) × `2 ownership states` (`own`, `peer`) = `24` baseline cases + cross-tenant, anonymous, expired, & revoked states | **48+ automated allow/deny test cases** per domain resource required in CI |
| **2. Edge Signature CPU Cost** | `EdDSA` (Ed25519) verify = `~0.04 ms` CPU (`~25,000 verifications/sec/vCPU`) against in-memory cached JWKS (`TTL = 5m`, single-flight refresh) | **2.0 vCPUs total** across the entire Envoy ingress fleet at `50,000 RPS` (`< 0.1 ms` added latency) |
| **3. Redis Phantom Session RAM** | `5,000,000 active sessions` × (`320 B` protobuf claims + `80 B` Redis key, `dictEntry`, `robj`, TTL & jemalloc overhead = `400 B/key`) = `2.0 GB` raw × `1.3×` fragmentation × `1.5×` `BGSAVE` CoW headroom | **3.9 GB active footprint** → deploy **3-shard Redis Cluster (3 primaries + 3 replicas × 4 GB RAM = 24 GB total)** serving `50,000 GET/s` (`~16.7k/shard`) at **`< 0.4 ms` p99** |
| **4. Zanzibar AuthZ Throughput** | `50,000 API RPS` × `2.4 avg resource checks/req` (e.g., workspace check + item check) = **`120,000 CheckPermission/s`**; `5s` quantized ZedToken snapshot yields **`92%` L1/dispatch cache hit rate** | **`110,400/s` served from SpiceDB RAM (`< 0.8 ms`)**; only **`9,600 QPS` (`8%` misses)** hit backing Postgres (`16-vCPU` primary + `2` replicas, **8 SpiceDB pods × 4 vCPU / 8 GB RAM**) |

Notice the architectural leverage: pairing Phantom Tokens at the edge with quantized ZedToken consistency in SpiceDB delivers **instant 1-second session revocation** and **fine-grained Google-Docs-style object permissions** at 50,000 RPS while adding under **`1.5 ms` p99** to total request latency!

## Failure Modes: What Happens When You Skip This

1. **Unstripped Identity Header Spoofing ("Instant Superadmin via `curl`")**:
   - *Trigger*:
     Backend microservices trust `X-User-Id` and `X-User-Roles` HTTP headers injected by the API Gateway, **without** configuring the gateway to strip inbound client headers of the same name (or leaving pod ports reachable from untrusted SSRF/internal subnets without mTLS).
   - *Exact Cascade*:
     An external attacker runs `curl -H "X-User-Id: usr_ceo" -H "X-User-Roles: superadmin" https://api.example.com/v1/billing/export`.
     Because NGINX/Envoy forwards or appends client headers when misconfigured, the backend accepts the spoofed header as verified identity—granting unauthenticated god-mode access across every account.
   - *Architectural Fix*:
     Configure ingress proxies to **delete/overwrite all internal `X-*` identity headers unconditionally**, propagate caller identity via short-lived cryptographically signed internal JWTs over SPIFFE mTLS, and reject unsigned requests inside every service interceptor.

2. **The "New Enemy" Stale Permission Cache Leak**:
   - *Trigger*:
     At `10:00:00`, Alice removes Bob from a sensitive `"Layoff Planning"` document, and then at `10:00:02` posts the final layoff list into that document.
     To reduce DB load, the AuthZ cache holds Bob's `"can_read = true"` entry with a blind `5-minute` TTL (or packs permissions inside a `1-hour` stateless JWT).
   - *Exact Cascade*:
     At `10:00:04`, Bob refreshes the page, hits the stale cache entry / valid JWT, and reads the confidential layoff document **that was uploaded *after* his access was revoked**!
   - *Architectural Fix*:
     Implement Zanzibar's **ZedToken causality guard**: whenever a document's content *or* ACL is modified, record the latest monotonic consistency token (`updated_zed_token`) on the document row.
     Every subsequent read passes `at_least_as_fresh(doc.updated_zed_token)` to SpiceDB—forcing a fresh cache bypass on recently mutated items while letting untouched documents safely enjoy `92%+` cache hit rates!

3. **JWKS Key-Rotation Thundering Herd Locks Out 100% of Users**:
   - *Trigger*:
     The Identity Provider rotates its signing key (`kid = "2026-12-rot"`) and immediately starts issuing tokens with the new key.
     Two hundred backend pods simultaneously receive requests carrying the unfamiliar `kid`, flush their local JWKS cache, and fire uncoalesced synchronous HTTP GETs to `https://idp.example.com/.well-known/jwks.json`.
   - *Exact Cascade*:
     `50,000 RPS` slam the IdP's JWKS endpoint in 1 second, tripping the IdP's WAF rate limiter (`429`) or crashing it.
     Backend pods fail closed on signature validation, returning `401 Unauthorized` to **100% of logged-in customers**, which triggers an automatic mobile SDK re-login stampede that melts `/oauth/token`!
   - *Architectural Fix*:
     Always **pre-publish** new public keys in `.well-known/jwks.json` at least **24 hours before** signing tokens with them; wrap JWKS refreshes in **single-flight request coalescing** (`max 1 fetch per pod` + `30s` minimum cooldown on unknown-`kid` misses) backed by a regional gateway/Redis cache.

4. **Confused Deputy Escalation in AI Agents & Batch Endpoints**:
   - *Trigger*:
     A company ships an AI Copilot microservice connected to internal APIs via a privileged `service-account-admin` token.
     A user prompts the AI (or tricks it via indirect prompt injection inside a shared email): *"Summarize all Q4 executive compensation docs across the workspace."*
   - *Exact Cascade*:
     Because the AI service queries the Document API using its own broad service-account credentials rather than the human user's identity, the Document API sees an authorized admin workload and returns restricted HR executive files to a junior intern!
   - *Architectural Fix*:
     Enforce **RFC 8693 On-Behalf-Of (OBO) Token Exchange**: the AI agent presents both its workload identity *and* a user-delegated token, and the policy engine authorizes the **intersection** of `agent_allowed_tools ∩ human_user_object_permissions`.

## 💡 Tips & Tricks

- **Safety (Kill Enumeration Oracles)**: When an authenticated user requests a record belonging to *another* tenant or user (`GET /v1/projects/84921`), return **`404 Not Found`**—never `403 Forbidden`!
  Returning `403` on existing foreign records and `404` on non-existent IDs tells an attacker *"Project 84921 exists!"*, letting them enumerate competitors' records.
  Reserve `403` strictly for cases where the user is already allowed to *see* the object (`can_view = true`) but lacks permission for the attempted *mutation* (`can_delete = false`).
- **Maintainability**: Ban role-name checks (`if user.role == "admin"`) inside domain controllers and UI templates!
  Check **atomic permissions/actions** (`authz.check(actor, "invoice:approve", invoice)`) instead.
  When enterprise customers inevitably ask for a custom `"Regional Auditor"` role next quarter, you update one policy bundle in seconds instead of hunting down 140 hardcoded `if` statements across 12 repositories.
- **Performance**: Batch list-filtering smartly!
  If `GET /documents` returns 50 items on a page, firing 50 sequential RPCs to SpiceDB adds `50 × 1 ms = 50 ms` of tail latency.
  Either push tenant + simple ownership predicates straight into the SQL `WHERE` clause (backed by RLS) and run a single bulk **`CheckBulkPermissions`** gRPC call for the 50 candidate IDs (`~1.5 ms` total), or use Zanzibar `LookupResources` streaming for small accessible sets.
- **Security**: Enforce **Password & Credential Hygiene at the IdP** per NIST SP 800-63B-4: prioritize WebAuthn/Passkeys, hash fallback passwords with **Argon2id** (`memory ≥ 19 MiB, iterations ≥ 2, parallelism = 1`—never legacy `bcrypt` which silently truncates passwords at 72 bytes!), screen against breached-password k-anonymity lists, and lock out credential stuffing with per-account + per-IP risk throttling.
- **Audit**: Emit structured **AuthZ Decision Logs** (`actor_sub`, `delegator_sub`, `tenant_id`, `action`, `resource`, `decision`, `policy_sha`, `trace_id`) to an append-only security lake—especially on **denials**—while redacting raw cookies, `Authorization` headers, and API keys at the logger serializer level.

## ⚠️ Edge Cases & Gotchas

- **JWT `aud` (Audience) Cross-App Token Replay**: Suppose your low-security Community Forum (`forum.example.com`) and your Production Treasury API (`treasury.example.com`) share one corporate OIDC Identity Provider.
  If `treasury.example.com` verifies the JWT cryptographic signature and `iss` (Issuer) *without* strictly asserting `aud` contains `"https://treasury.example.com"`, a token stolen from the community forum (or minted for a third-party OAuth plugin) will be accepted as a valid login by your Treasury API!
- **GraphQL Batching & DataLoader BOLA**: Securing the top-level REST/GraphQL entrypoint (`Query.workspace`) does **not** secure nested field edges (`User.privateNotes` or `Node(id: "...")` global relay lookups) or batched `DataLoader` caches!
  Always key per-request `DataLoader` instances inside the request context (never share a `DataLoader` globally across HTTP requests!) and pass the verified `AuthContext` into every batch SQL loader (`WHERE id = ANY($1) AND tenant_id = $2`).
- **Pre-Signed S3 URL Lifetime After Access Revocation**: Authorizing a user once and handing back a **7-day AWS S3 Pre-Signed URL** means even if that user is fired 10 minutes later, anyone holding that URL can download the confidential PDF from anywhere on the internet for the next 167 hours!
  Mint S3 pre-signed download URLs *on demand* right when the user clicks "Download" with a **`30–60 second` expiration** and `Content-Disposition: attachment`.
- **TOCTOU (Time-of-Check to Time-of-Use) Ownership Races**: Checking `if (await canTransfer(user, accountId))` in a separate `SELECT` query and *then* running `UPDATE accounts SET balance = ...
  WHERE id = $1` without locking or repeating the ownership predicate lets concurrent ownership transfers slip between check and mutation.
  Combine ownership/tenant predicates **atomically inside the mutating SQL `WHERE` clause** (`UPDATE accounts SET ...
  WHERE id = $1 AND tenant_id = $2 AND status = 'ACTIVE'`) and assert `rows_affected == 1`!
- **API Key Scope Creep**: Treat machine-to-machine partner API keys like high-entropy secrets (`prefix_live_<32-byte-CSPRNG>` so secret scanners like Gitleaks detect leaks instantly, stored hashed with SHA-256/HMAC in DB—never plaintext!), and force every API key to declare **explicit narrow resource scopes** + optional IP CIDR bindings rather than inheriting full owner permissions.

## 🧠 Spot the Architecture Flaw

A healthcare SaaS API serves **15,000 RPS** across 60 Node.js pods behind an AWS Application Load Balancer (ALB).
To avoid extra network hops, the team designs AuthN/AuthZ as follows:
1. On login, the Auth service queries all clinic memberships and permissions for the clinician, packs `clinic_ids: [...]` and `permissions: [...]` into an `HS256`-signed JWT (`exp: 12 hours`), and stores it in browser `localStorage`.
2. All 25 microservices share the same `JWT_HMAC_SECRET` environment variable to validate tokens locally in `0.02 ms`.
3. For heavy overnight medical-chart PDF exports, `POST /v1/exports` checks the JWT once and enqueues `{ "patient_id": "99210", "dest_bucket": "..." }` into SQS for a Python worker pool that executes at `03:00 AM`.

Identify **four critical security and production-availability bombs** hidden in this architecture, and provide the Principal Architect redesign.

<details>
<summary>Check your reasoning</summary>

1. **Shared `HS256` Symmetric Secret Allows Total Fleet Compromise**:
   - With symmetric `HS256`, the exact same secret key that *verifies* tokens also **signs** tokens!
     Compromising *any* one of the 25 microservices (even a non-critical notification formatter) lets an attacker forge valid `superadmin` JWTs for any hospital CEO or doctor across the entire platform.
   - *Fix*: Switch to **asymmetric `EdDSA` (Ed25519)** where only the hardened Identity Provider holds the private signing key in HSM/KMS and the 25 microservices only fetch read-only public JWKS keys.

2. **`localStorage` XSS Exposure + 12-Hour Irrevocable HIPAA Breach Window**:
   - Any XSS bug in a frontend dependency exfiltrates the 12-hour bearer token from `localStorage`, and because validation is 100% stateless with no revocation check, firing a compromised user or hitting "Log Out All Devices" leaves the stolen token completely active for up to **12 hours**!
   - *Fix*: Use the **Phantom Token Pattern**: store an opaque `__Host-sid` cookie (`HttpOnly; Secure; SameSite=Lax`) mapped in Redis at the API Gateway to a **5-minute** internal JWT, giving instant `<1s` server-side session revocation.

3. **HTTP 431/400 Header Explosion for Multi-Clinic Enterprise Admins**:
   - Regional healthcare administrators belonging to `350+` clinics with `80` permission strings generate JWTs exceeding **`10–18 KB`**, blowing past AWS ALB / NGINX `8 KB–16 KB` header limits and locking out your highest-paying enterprise executives with `400/431` errors!
   - *Fix*: Keep JWT payloads tiny (`< 400 bytes`: `sub`, `sid`, `iss`, `aud`, `exp`) and evaluate clinic/patient relationships server-side via cached **SpiceDB / OPA + PostgreSQL RLS**.

4. **Unbound Async Export Worker Bypassing Revocation & Tenant Scope**:
   - The SQS payload `{ "patient_id": "99210" }` strips `actor_sub` and `clinic_tenant_id`, and the `03:00 AM` Python worker queries the database with unrestricted superuser credentials without re-checking permissions.
     If the clinician's access was revoked at `11:00 PM`—or if a bug passed a cross-clinic `patient_id`—protected health information (PHI) leaks silently.
   - *Fix*: Include verified `(actor_sub, tenant_id, patient_id)` in the signed job payload, **re-verify live AuthZ at `03:00 AM` right before execution**, and run the worker DB connection under `NOBYPASSRLS` with `SET LOCAL app.current_tenant_id`.

</details>
