---
title: "Serverless execution"
description: "Handle bursty jobs with bounded concurrency."
section: "Architecture patterns"
tags: ["architecture patterns", "object upload", "trigger", "function", "result"]
---

# Serverless execution

A document converter sits idle at night and receives large batches each morning.

::request-flow{notes="Store the original document under an immutable key.|Enqueue the object version so repeat delivery is identifiable.|Limit concurrent conversions to fit downstream capacity.|Publish to a deterministic location so retries converge." actions="Notify,Invoke,Store,Fork" fork="2" branch="Preview job" reason="Generate a smaller version" steps="Object upload/Trigger/Function/Result"}
::

## Design decision

Functions allocate execution environments on demand. Store results externally and use deterministic output names. Reserve a concurrency limit to protect downstream services. Prefer long-lived workers for sustained loads or lengthy jobs.

**Worked estimate** · At 40 jobs/s and two seconds mean execution, expect 80 busy executions in steady state. A limit of 50 implies a growing queue.

## 💡 Tips & Tricks

**Field check** · Measure startup latency separately from warm duration. Buffer spikes before the trigger.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does automatic scaling protect the database?

<details>
<summary>Check your reasoning</summary>

It can create more simultaneous clients than the database supports. Cap concurrency and reuse bounded connections.

</details>
