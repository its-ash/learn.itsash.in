---
title: "Profiling and load testing"
description: "Identify the limiting resource using measurements."
section: "Performance"
tags: ["performance", "load model", "instrumented service", "profile", "experiment"]
---

# Profiling and load testing

A new release doubles p99 despite similar average CPU. An aggregate dashboard hides short bursts of contention.

::request-flow{notes="Replay the observed mix of cheap and expensive requests.|Measure waiting, execution and error outcomes together.|Identify the dominant bottleneck in slow requests.|Change one constraint and compare equivalent runs." actions="Drive,Sample,Compare,Trace" fork="2" branch="Latency trace" reason="Inspect waiting time" steps="Load model/Instrumented service/Profile/Experiment"}
::

## Design decision

Replay a representative mix at a controlled arrival rate. Sample CPU stacks for compute and trace wall time for blocking. Compare warm and cold runs. Change one variable and record error rate as well as latency.

**Worked estimate** · If a stage consumes 20% of total time, removing it entirely gives at most 1 / 0.8 = 1.25 times the serial speed.

## 💡 Tips & Tricks

**Field check** · Keep test clients independent of server speed. Otherwise slow responses can silently reduce offered load.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Why can a faster benchmark hide a regression?

<details>
<summary>Check your reasoning</summary>

A changed request mix or rising rejection rate can lower the measured time of successful requests.

</details>
