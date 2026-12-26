---
title: "Failover and health checks"
description: "Remove failed instances without triggering a cascade."
section: "High availability"
tags: ["high availability", "probe", "routing pool", "ready host", "dependency"]
---

# Failover and health checks

A database slowdown causes every web process to fail its health check and restart simultaneously.

::request-flow{notes="Test whether a process can serve traffic.|Remove unready hosts without restarting healthy processes.|Drain existing requests before replacement.|Protect a failing shared service from additional connection churn." actions="Check,Select,Call,Exclude" fork="2" branch="Draining host" reason="Stop new assignments" steps="Probe/Routing pool/Ready host/Dependency"}
::

## Design decision

Separate liveness, which detects a wedged process, from readiness, which controls traffic. Keep liveness independent of shared dependency outages. Drain connections before removal and admit recovered hosts gradually.

**Worked estimate** · A pool of four hosts running at 60% reaches 80% average after losing one if the load redistributes evenly.

## 💡 Tips & Tricks

**Field check** · Reserve capacity for failure and rolling deploys. Test partial dependency outages under real traffic shapes.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Would a fifth process restart fix a slow database?

<details>
<summary>Check your reasoning</summary>

Restarts add connection churn. Limit database concurrency and preserve a degraded response path.

</details>
