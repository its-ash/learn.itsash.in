---
title: "Connection pools"
description: "Budget scarce connections across every replica."
section: "Performance"
tags: ["performance", "request", "pool wait", "borrowed connection", "release"]
---

# Connection pools

Each application instance opens a large pool. A deployment briefly doubles instances and exhausts the database limit.

::request-flow{notes="Set a deadline for acquiring a connection.|Measure time spent waiting separately from query time.|Release before calling unrelated remote services.|Return capacity even on errors or cancellation." actions="Borrow,Acquire,Return,Expire" fork="2" branch="Timeout" reason="Pool deadline exceeded" steps="Request/Pool wait/Borrowed connection/Release"}
::

## Design decision

Subtract administrative and other workload reserves from the database budget. Divide the remainder across peak simultaneous replicas. Set borrow deadlines, release on every path and avoid remote calls while holding a connection.

**Worked estimate** · A limit of 300 with 60 reserved across 20 overlapping replicas allows 12 connections per replica.

## 💡 Tips & Tricks

**Field check** · Chart borrow wait alongside query time. Persistent high wait with low database utilization may indicate a leak.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can increasing replicas reduce throughput?

<details>
<summary>Check your reasoning</summary>

Yes. Too many connections can increase scheduling and lock contention. Limit aggregate concurrency.

</details>
