---
title: "Autoscaling and warm capacity"
description: "Scale before slow startup becomes an outage."
section: "Scaling strategies"
tags: ["scaling strategies", "metrics", "controller", "new replicas", "readiness"]
---

# Autoscaling and warm capacity

A scheduled product drop reaches peak load before newly started workers finish loading models.

::request-flow{notes="Measure arrival rate and age of the oldest pending job.|Estimate the backlog that will accumulate during startup.|Load dependencies before counting the new capacity.|Admit traffic only after a real request can succeed." actions="Sample,Scale,Probe,Drain" fork="2" branch="Scale down" reason="Drain excess replicas" steps="Metrics/Controller/New replicas/Readiness"}
::

## Design decision

Estimate demand over the startup interval. Prewarm predictable events and use backlog age for asynchronous scaling. Scale down gradually so a short dip cannot remove all spare capacity.

**Worked estimate** · If demand exceeds service by 300 jobs/s for 90 seconds, startup produces 27,000 queued jobs. Add 450 jobs/s of surplus to drain them in one minute.

## 💡 Tips & Tricks

**Field check** · Measure readiness after warmup. Include deployment overlap in resource quotas.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Why can CPU stay low during overload?

<details>
<summary>Check your reasoning</summary>

Workers may wait on remote calls. Scaling on CPU alone misses the backlog and adding callers can amplify downstream contention.

</details>
