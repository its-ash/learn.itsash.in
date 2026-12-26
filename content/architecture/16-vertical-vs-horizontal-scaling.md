---
title: "Vertical vs horizontal scaling"
description: "Choose bigger hosts or more copies."
section: "Scaling strategies"
tags: ["scaling strategies", "traffic", "router", "app replicas", "shared state"]
---

# Vertical vs horizontal scaling

A catalog process runs out of memory during imports. A larger host is immediately available, but future traffic is uncertain.

::request-flow{notes="Measure peak traffic with one host missing.|Distribute independent requests to available workers.|Keep only disposable state in each application process.|Budget connections across every copy of the application." actions="Receive,Route,Access,Scale,Access" fork="2" branch="More replicas" reason="Share the same state" steps="Traffic/Router/App replicas/Shared state"}
::

## Design decision

Vertical scaling increases resources on one machine. Horizontal scaling distributes independent work. Measure the working set first. If each replica must load the entire dataset, more small hosts may all run out of memory.

**Worked estimate** · A 12 GB working set cannot fit on any of four 8 GB machines without partitioning, despite 32 GB aggregate RAM.

## 💡 Tips & Tricks

**Field check** · Separate background imports and stream records in batches before buying capacity.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can another replica fix a memory leak?

<details>
<summary>Check your reasoning</summary>

It may delay failure. Track retained memory after repeated identical jobs and remove the unintended references.

</details>
