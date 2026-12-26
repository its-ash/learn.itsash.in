---
title: "Distributed transactions and sagas"
description: "Repair partial completion across services."
section: "Distributed systems"
tags: ["distributed systems", "order", "reserve stock", "authorize payment", "confirm"]
---

# Distributed transactions and sagas

A payment authorization succeeds while shipping reservation fails.

::request-flow{notes="Create a durable pending order.|Hold stock with an expiry and operation ID.|Record the payment outcome before continuing.|Finalize only when every required step has succeeded." actions="Hold,Approve,Confirm,Release" fork="3" branch="Release hold" reason="Authorization fails" steps="Order/Reserve stock/Authorize payment/Confirm"}
::

## Design decision

Two-phase commit asks participants to prepare before one commit decision, which can hold resources during failures. A saga commits local steps and records compensating actions. Use it when intermediate states are acceptable and business reversals exist.

**Worked estimate** · For 10,000 orders with 2% failing after authorization, plan for 200 releases plus any retries.

## 💡 Tips & Tricks

**Field check** · Persist each step and its compensation status. Route unresolved reversals to reconciliation.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a refund undo a sent email?

<details>
<summary>Check your reasoning</summary>

No. Compensation creates another business event. Defer irreversible actions until the required decisions are final.

</details>
