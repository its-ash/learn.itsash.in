---
title: "Availability budgets"
description: "Turn a reliability goal into an operational limit."
section: "Foundations"
tags: ["foundations", "attempt", "result", "good event count", "budget"]
---

# Availability budgets

A search service promises 99.9% successful requests. A short outage during a launch hurts more users than a longer outage at dawn.

::request-flow{notes="Count one eligible operation under a documented rule.|Mark success only if the result meets the user promise.|Divide good events by all eligible events in the same window.|Subtract observed failures from the allowed failure count." actions="Observe,Count,Compare,Fail" fork="2" branch="Failed events" reason="Count failures separately" steps="Attempt/Result/Good event count/Budget"}
::

## Design decision

Define an eligible request, what qualifies as good and a measurement window. The service level indicator is the measured fraction. The objective sets a target. Its complement is the error budget.

**Worked estimate** · Ten million eligible requests allow 10,000 failures at 99.9%. A single incident consuming 6,000 leaves 4,000.

## 💡 Tips & Tricks

**Field check** · Track fast and slow budget burn. Protect critical actions before optional recommendations.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Is this always 43.2 minutes of downtime in thirty days?

<details>
<summary>Check your reasoning</summary>

That conversion assumes a time-based metric or uniform traffic. A request budget depends on when the outage occurs.

</details>
