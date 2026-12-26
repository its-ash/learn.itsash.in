---
title: "Structured logs"
description: "Reconstruct one failed operation without collecting excess data."
section: "Observability"
tags: ["observability", "request id", "event fields", "log pipeline", "query"]
---

# Structured logs

An order appears twice in support reports. Free-form text makes it unclear whether the request retried or two purchases occurred.

::request-flow{notes="Keep one operation ID across retries.|Record a separate attempt ID with the stage and outcome.|Remove sensitive fields before centralized storage.|Group by operation before counting distinct purchases." actions="Capture,Send,Search,Audit" fork="2" branch="Audit stream" reason="Keep accountability events" steps="Request ID/Event fields/Log pipeline/Query"}
::

## Design decision

Log a stable operation ID and a different attempt ID for each execution. Record stage, outcome, duration and version. Allowlist fields and exclude sensitive payloads. Retain detailed logs for a bounded period.

**Worked estimate** · At 5,000 records/s and 400 bytes each, daily raw logs reach 172.8 GB.

## 💡 Tips & Tricks

**Field check** · Use high-cardinality IDs in searchable logs rather than unbounded metric labels.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Do two success logs prove two orders exist?

<details>
<summary>Check your reasoning</summary>

Both might describe the same committed operation. Reconcile using durable order identifiers.

</details>
