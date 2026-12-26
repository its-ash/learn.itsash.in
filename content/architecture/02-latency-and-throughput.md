---
title: "Latency and throughput"
description: "Separate response time from completed work."
section: "Foundations"
tags: ["foundations", "arrival", "wait", "service", "response"]
---

# Latency and throughput

A support dashboard averages 100 ms, yet operators report long freezes. The slowest queries cluster at shift change.

::request-flow{notes="Timestamp requests before any queue.|Subtract the arrival time from the service start time to measure queue delay.|Measure actual execution and downstream blocking separately.|Record end-to-end latency even for failed requests." actions="Queue,Run,Return,Expire" fork="2" branch="Timeout" reason="Caller deadline expires" steps="Arrival/Wait/Service/Response"}
::

## Design decision

Latency measures elapsed time. Throughput counts completions per second. Plot a histogram. The 99th percentile (p99) marks the time by which approximately 99% finish. Include timeouts in the failure count.

**Worked estimate** · At 500 RPS and 0.2 seconds mean time in a stable system, Little’s law gives 100 requests in flight on average.

## 💡 Tips & Tricks

**Field check** · Measure queue time separately from execution. More workers help only when downstream capacity exists.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can p99 replace the mean in this calculation?

<details>
<summary>Check your reasoning</summary>

No. Little’s law relates long-run averages. A tail percentile describes a different part of the distribution.

</details>
