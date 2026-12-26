---
title: "Tenant isolation"
description: "Prevent data leakage and noisy neighbors."
section: "Security and isolation"
tags: ["security and isolation", "tenant context", "scoped query", "scoped cache", "export"]
---

# Tenant isolation

A SaaS dashboard uses a shared cache keyed only by report ID. Two customers both have report 42.

::request-flow{notes="Resolve membership before accepting the requested tenant.|Apply the same ownership condition to each query.|Include the tenant in every reusable result key.|Recheck access when the background job runs." actions="Scope,Read,Render,Isolate,Render" fork="2" branch="Isolated store" reason="Move a large tenant" steps="Tenant context/Scoped query/Scoped cache/Export"}
::

## Design decision

Derive a verified tenant context. Include it in storage keys, cache keys, object paths and queue messages. Apply authorization on reads and writes. Use separate stores when recovery or isolation needs justify the cost.

**Worked estimate** · A 60-worker pool capped at 15 workers per tenant leaves at least 45 slots outside one tenant’s control.

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## 💡 Tips & Tricks

**Field check** · Run cross-tenant denial tests for background exports, cache hits and support tools.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Is a tenant-prefixed URL enough?

<details>
<summary>Check your reasoning</summary>

The server must verify membership and scope the lookup. A URL segment alone is caller-controlled.

</details>
