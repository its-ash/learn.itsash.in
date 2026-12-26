---
title: "Ticket booking"
description: "Keep seat holds correct at the payment deadline."
section: "Design challenges"
tags: ["design challenges", "seat selection", "expiring hold", "payment result", "ticket"]
---

# Ticket booking

Design a 30,000-seat event receiving 200,000 purchase attempts at opening. A seat can have only one valid ticket.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Read current availability without promising the seat.|Claim the seat conditionally with a unique hold generation.|Handle delayed confirmations against the recorded generation.|Issue one ticket per event and seat under a unique constraint." actions="Hold,Pay,Issue,Expire" fork="2" branch="Hold expired" reason="Allow a new buyer" steps="Seat selection/Expiring hold/Payment result/Ticket"}
::

Gate admission upstream. Use one authoritative seat state with versioned holds and server-side expiry. Validate the hold owner and generation again when confirming. Give each issued ticket a unique seat and event constraint.

**Worked estimate** · At 1,000 admission decisions/s it takes 200 seconds to process 200,000 attempts. An initial queue estimate must include likely sellout and abandoned holds.

</details>

## 💡 Tips & Tricks

**Field check** · Drive two simultaneous commits at one seat and replay a delayed payment callback after reassignment.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Is a cleanup worker required for expiry correctness?

<details>
<summary>Check your reasoning</summary>

No. Check expiry in the reservation transaction itself. A background worker can reclaim storage later.

</details>

**Related lesson** · [Distributed transactions and sagas](/architecture/38-distributed-transactions-and-sagas)
