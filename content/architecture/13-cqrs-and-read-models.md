---
title: "CQRS and read models"
description: "Build specialized queries without weakening write rules."
section: "Architecture patterns"
tags: ["architecture patterns", "command", "write model", "projector", "read model"]
---

# CQRS and read models

An operations dashboard repeatedly joins millions of order lines while buyers submit new orders.

::request-flow{notes="Ask the authority to change order state.|Validate stock and commit the authoritative record.|Consume changes in sequence and checkpoint progress.|Serve dashboard totals with a visible freshness indicator." actions="Validate,Publish,Build,Reply" fork="2" branch="Confirmation" reason="Read committed state" steps="Command/Write model/Projector/Read model"}
::

## Design decision

Command Query Responsibility Segregation separates changes from reads. Validate commands in the authoritative store. Project committed changes into a precomputed view. Start with two models in one database before separating infrastructure.

**Worked estimate** · A projector consuming 600 records/s against 500 new records/s clears a 30,000-record backlog in 300 seconds.

## 💡 Tips & Tricks

**Field check** · Show a projection watermark. Read the write model for immediate confirmation.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can the dashboard decide whether stock is available?

<details>
<summary>Check your reasoning</summary>

Its projection may lag. Reserve against current authoritative inventory and treat the dashboard as advisory.

</details>
