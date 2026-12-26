---
title: "Modular monolith vs distributed monolith"
description: "Keep ownership clear without forced network calls."
section: "Architecture patterns"
tags: ["architecture patterns", "checkout", "inventory interface", "inventory module", "stock table"]
---

# Modular monolith vs distributed monolith

A reporting team edits stock rows directly. A schema change now breaks checkout and reports together.

::request-flow{notes="Ask for a reservation using a product ID and quantity.|Expose a business operation instead of raw table access.|Enforce stock rules inside the owning module.|Restrict writes so other modules cannot bypass the rule." actions="Reserve,Call,Update,Read" fork="1" branch="Report view" reason="Use a separate read model" steps="Checkout/Inventory interface/Inventory module/Stock table"}
::

## Design decision

Give each module its own tables and public operations. Enforce import rules and publish read models for reports. A distributed monolith has separate processes that still require coordinated releases or circular synchronous calls.

**Worked estimate** · Four serial cross-service calls at 8 ms each add 32 ms before business work. Local calls avoid that network cost.

## 💡 Tips & Tricks

**Field check** · Extract only after callers use the interface exclusively. Compare outputs before moving writes.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Did moving each table into its own service remove coupling?

<details>
<summary>Check your reasoning</summary>

Shared assumptions remain if callers still coordinate every schema change. Version the contract and test independent deployments.

</details>
