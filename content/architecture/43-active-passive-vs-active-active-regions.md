---
title: "Active-passive vs active-active regions"
description: "Plan for losing an entire location."
section: "High availability"
tags: ["high availability", "global router", "regional service", "data owner", "replica"]
---

# Active-passive vs active-active regions

An international application must remain usable during regional maintenance.

::request-flow{actions="Route,Write,Copy,Fail over" fork="1" branch="Region B" reason="Divert after failover" steps="Global router/Regional service/Data owner/Replica"}
::

## Design decision

Active-passive sends traffic to a primary and maintains a standby. Active-active serves from multiple locations. Route conflicting writes to one owner per record or implement explicit conflict resolution. Test routing and data ownership together.

**Worked estimate** · Two equal regions each serving 4,000 RPS need 8,000 RPS capacity apiece to survive a complete peer loss without shedding work.

## 💡 Tips & Tricks

**Field check** · Measure actual client reconnection time. Drain optional features during failover.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does redirecting DNS transfer write ownership?

<details>
<summary>Check your reasoning</summary>

No. Fence the prior writer, verify replication state and establish the new authority before admitting writes.

</details>
