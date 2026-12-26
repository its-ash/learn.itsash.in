---
title: "Bottleneck analysis"
description: "Find the first saturated stage."
section: "Foundations"
tags: ["foundations", "gateway", "worker", "database", "reply"]
---

# Bottleneck analysis

CPU utilization is low while order latency rises. Workers spend most of their time waiting to borrow database connections.

::request-flow{notes="Bound incoming work before allocating a worker.|Check whether each slot is computing or waiting.|Divide connection slots by time held per operation.|Compare completed orders with arrivals to detect a growing queue." actions="Route,Query,Return,Reject" fork="1" branch="Rejected work" reason="Limit exhausted" steps="Gateway/Worker/Database/Reply"}
::

## Design decision

Measure service time and parallel slots at each stage. Divide slots by mean busy time for an optimistic ceiling. The smallest stage bounds sustained throughput. Verify under load because contention changes service time.

**Worked estimate** · Eight connections held for 40 ms each imply 200 operations/s. Two operations per order leave at most 100 orders/s.

## 💡 Tips & Tricks

**Field check** · Shorten transaction scope before adding connections. Check lock wait and disk latency.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Would twice as many API servers double throughput?

<details>
<summary>Check your reasoning</summary>

The same database ceiling remains. More clients can deepen the queue and increase latency.

</details>
