---
title: "Hexagonal architecture"
description: "Replace external dependencies without rewriting policy."
section: "Architecture patterns"
tags: ["architecture patterns", "cli adapter", "use case", "delivery port", "email adapter"]
---

# Hexagonal architecture

A notification provider changes its API. The application currently exposes vendor response codes throughout order logic.

::request-flow{notes="Translate terminal arguments into a delivery request.|Choose the recipient and content under business rules.|Expose accepted, rejected and uncertain outcomes.|Translate vendor responses without leaking vendor codes into policy." actions="Invoke,Send,Deliver,SMS" fork="3" branch="SMS adapter" reason="Select another delivery channel" steps="CLI adapter/Use case/Delivery port/Email adapter"}
::

## Design decision

Define a port in business terms such as queue receipt. Adapters translate vendor failures into accepted, rejected or unknown. A second adapter can send to a local test inbox.

**Worked estimate** · Two input channels and three delivery providers need five adapters around one policy instead of six separate end-to-end implementations.

## 💡 Tips & Tricks

**Field check** · Test identical failure semantics across adapters. Keep vendor-specific diagnostics at the boundary.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should a timeout become a rejection?

<details>
<summary>Check your reasoning</summary>

The provider may have accepted delivery. Return an unknown outcome and reconcile by message identifier.

</details>
