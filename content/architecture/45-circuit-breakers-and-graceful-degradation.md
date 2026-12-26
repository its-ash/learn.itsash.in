---
title: "Circuit breakers and graceful degradation"
description: "Stop optional calls from consuming the whole request budget."
section: "High availability"
tags: ["high availability", "checkout", "deadline", "recommendation call", "fallback"]
---

# Circuit breakers and graceful degradation

An optional recommendation service hangs, filling the same worker pool used by checkout.

::request-flow{notes="Reserve the main budget for the order itself.|Limit the time an optional feature can consume.|Isolate recommendation calls in their own worker pool.|Omit the panel without bypassing checkout checks." actions="Budget,Call,Timeout,Skip" fork="2" branch="Skip panel" reason="Circuit is open" steps="Checkout/Deadline/Recommendation call/Fallback"}
::

## Design decision

Bound call time and isolate capacity in separate pools. A circuit breaker opens after sustained failures, fails fast during cooldown and admits limited probes before closing. Show a cached list or omit the panel.

**Worked estimate** · At 300 calls/s, a two-second timeout can occupy 600 simultaneous slots. A 100 ms deadline bounds typical exposure to roughly 30 at that arrival rate.

## 💡 Tips & Tricks

**Field check** · Count fallback use separately from successful personalization. Restore traffic gradually.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can the same fallback approve a failed stock check?

<details>
<summary>Check your reasoning</summary>

No. Optional presentation can degrade. A critical inventory decision must remain pending or fail safely.

</details>
