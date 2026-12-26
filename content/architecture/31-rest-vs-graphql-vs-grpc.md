---
title: "REST vs GraphQL vs gRPC"
description: "Choose a contract for the caller."
section: "Communication"
tags: ["communication", "client", "api contract", "resolver", "domain service"]
---

# REST vs GraphQL vs gRPC

Mobile clients need different product fields while two internal services exchange typed messages at high volume.

::request-flow{notes="List the exact fields needed for one screen.|Choose a resource, typed operation or field selection.|Collect related IDs and batch repeated lookups.|Verify authorization and limit work per request." actions="Call,Resolve,Query,Reject" fork="2" branch="Input error" reason="Reject invalid fields" steps="Client/API contract/Resolver/Domain service"}
::

## Design decision

REST exposes resources with HTTP semantics. GraphQL lets callers select fields but requires query cost controls. gRPC uses service definitions and generated clients. Compare client compatibility and operational tooling before introducing multiple protocols.

**Worked estimate** · A query returning 100 orders with one separate customer lookup per order creates 101 calls. Batch customer IDs into one lookup to reduce that to two.

## 💡 Tips & Tricks

**Field check** · Measure backend calls per operation. Preserve backward compatibility during schema changes.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does one GraphQL request imply one database query?

<details>
<summary>Check your reasoning</summary>

Each resolver can issue its own query. Batch related field loads within the request.

</details>
