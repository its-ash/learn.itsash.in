---
title: "Multi-tenant SaaS"
description: "Balance customization with isolation and recovery."
section: "Design challenges"
tags: ["design challenges", "tenant lookup", "policy", "shared pool", "tenant partition"]
---

# Multi-tenant SaaS

Design a reporting application for 2,000 tenants. One customer demands independent restoration and regularly consumes half the compute budget.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Resolve the tenant using verified account context.|Check whether the requested operation is allowed.|Limit the number of workers one customer can occupy.|Route to the assigned storage location using a versioned map." actions="Resolve,Place,Query,Place,Query" fork="2" branch="Dedicated pool" reason="Isolate a large customer" steps="Tenant lookup/Policy/Shared pool/Tenant partition"}
::

Use a placement directory that maps verified tenants to storage. Start smaller tenants in shared partitions with scoped keys. Move the large tenant into an isolated pool through snapshot, change capture and a fenced routing switch.

**Worked estimate** · If 200 workers handle the fleet and one customer consumes 100, a cap of 60 releases 40 slots for others while increasing the large customer’s wait.

</details>

## 💡 Tips & Tricks

**Field check** · Restore a single tenant into a temporary namespace and compare counts before reattaching it.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a shared database snapshot be restored directly for one tenant?

<details>
<summary>Check your reasoning</summary>

That would revert unrelated customers. Extract only the authorized tenant data and reconcile cross-resource references.

</details>

**Related lesson** · [API gateways](/architecture/59-api-gateways)
