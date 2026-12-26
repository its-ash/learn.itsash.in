---
title: "Distributed tracing"
description: "Locate the critical path across concurrent services."
section: "Observability"
tags: ["observability", "trace context", "parent span", "child calls", "timeline"]
---

# Distributed tracing

A page calls pricing and availability in parallel. Summing their durations makes the reported page time impossible.

::request-flow{notes="Propagate trace identity across the first boundary.|Record the entire parent operation’s elapsed time.|Measure downstream spans and which ones overlap.|Follow the longest dependent path to find the critical delay." actions="Link,Invoke,Merge,Invoke,Merge" fork="2" branch="Parallel call" reason="Compare overlapping spans" steps="Trace context/Parent span/Child calls/Timeline"}
::

## Design decision

A trace groups timed spans for one operation. Propagate context across queues as well as HTTP. Follow the longest dependent chain and separate waiting from work. Retain representative fast traces for comparison.

**Worked estimate** · Parallel calls taking 90 and 140 ms followed by 20 ms of rendering contribute 160 ms when both start together.

## 💡 Tips & Tricks

**Field check** · Check clock skew and missing spans before attributing a gap to a remote service.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Will one percent random sampling capture every rare failure?

<details>
<summary>Check your reasoning</summary>

No. Retain selected errors and slow traces with a bounded sampling policy.

</details>
