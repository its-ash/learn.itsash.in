---
title: "Canary and blue-green releases"
description: "Limit exposure while comparing versions."
section: "Infrastructure"
tags: ["infrastructure", "traffic split", "new version", "metrics gate", "promotion"]
---

# Canary and blue-green releases

A new order endpoint changes serialization. A complete cutover could affect every client.

::request-flow{notes="Assign a stable cohort to the candidate release.|Process requests against a backward-compatible schema.|Compare equivalent endpoints and error rates.|Increase traffic gradually and keep rollback possible." actions="Canary,Observe,Approve,Control" fork="1" branch="Stable version" reason="Keep the control cohort" steps="Traffic split/New version/Metrics gate/Promotion"}
::

## Design decision

Canary releases send a small production cohort to the candidate. Blue-green keeps two environments and switches routing. Keep database changes compatible with both versions. Roll back routing when error or latency budgets regress.

**Worked estimate** · At 2,000 RPS a 2% canary receives 40 RPS, or 12,000 requests in five minutes.

## 💡 Tips & Tricks

**Field check** · Compare equivalent cohorts. Inspect rare routes separately before increasing exposure.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can traffic rollback repair corrupted writes?

<details>
<summary>Check your reasoning</summary>

No. Keep a repair plan, audit mutations and perform destructive schema changes only after the rollback window.

</details>
