---
title: "Single deployable applications"
description: "Start with the simplest reliable transaction boundary."
section: "Architecture patterns"
tags: ["architecture patterns", "http", "application", "transaction", "orders"]
---

# Single deployable applications

Two developers need to ship an order form. Inventory, orders and delivery addresses change together.

::request-flow{notes="Accept one checkout intent with a stable identifier.|Validate the basket and calculate the required stock.|Reserve and create the order together or roll both changes back.|Return success only after the order is durable." actions="Receive,Begin,Commit,Audit" fork="2" branch="Audit rows" reason="Commit both changes" steps="HTTP/Application/Transaction/Orders"}
::

## Design decision

A monolith packages these features into one release. Validate the request, conditionally decrement inventory and insert the order in one database transaction. Keep external calls outside that transaction.

**Worked estimate** · A single process measured at 80 orders/s has four times the capacity of a 20 orders/s peak, yet still represents one failure point.

## 💡 Tips & Tricks

**Field check** · Replicate the deployment before splitting code if the issue is uptime.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a single deployable require a single server?

<details>
<summary>Check your reasoning</summary>

No. Multiple copies can serve the same application when durable state lives outside each copy.

</details>
