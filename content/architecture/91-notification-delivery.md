---
title: "Notification delivery"
description: "Control duplicate sends and provider outages."
section: "Design challenges"
tags: ["design challenges", "event", "preference check", "channel queue", "provider"]
---

# Notification delivery

Design email, push and SMS reminders. A user can opt out while a reminder is queued and a provider can time out after accepting it.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Identify the recipient and business event.|Check channel consent again immediately before sending.|Reserve separate capacity for urgent and bulk messages.|Record provider acceptance separately from final delivery." actions="Check,Enqueue,Send,Skip" fork="2" branch="Suppressed" reason="Respect opt-out" steps="Event/Preference check/Channel queue/Provider"}
::

Create a notification intent per recipient, event and channel. Recheck current preferences before dispatch. Store provider references and distinguish accepted from delivered. Retry transient failures under a deadline.

**Worked estimate** · A million reminders over ten minutes need about 1,667 deliveries/s. A provider capped at 1,000/s leaves 400,000 queued at the deadline.

</details>

## 💡 Tips & Tricks

**Field check** · Stagger nonurgent sends and expire obsolete reminders. Track permanent bounces separately.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should a timeout automatically switch to SMS?

<details>
<summary>Check your reasoning</summary>

It may duplicate a successful send and violate channel preferences. Reconcile first and apply an explicit fallback policy.

</details>

**Related lesson** · [Distributed databases](/architecture/26-distributed-databases)
