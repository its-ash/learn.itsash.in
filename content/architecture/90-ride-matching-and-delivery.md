---
title: "Ride matching and delivery"
description: "Assign one available driver despite concurrent dispatch."
section: "Design challenges"
tags: ["design challenges", "location stream", "nearby candidates", "offer lease", "assignment"]
---

# Ride matching and delivery

Design dispatch for a dense city. Two customers can receive the same driver suggestion and a phone can lose connectivity after accepting.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Expire stale positions before searching.|Expand nearby cells and compare real travel times.|Give each offer a deadline and generation.|Check rider and driver state together before confirming." actions="Locate,Offer,Accept,Expire" fork="3" branch="Lease expired" reason="Match another driver" steps="Location stream/Nearby candidates/Offer lease/Assignment"}
::

Expire stale locations, expand nearby cells, rank by travel time and issue a short-lived offer. Confirm with a conditional state transition on both rider and driver. Include a lease generation so late replies cannot reclaim an expired offer.

**Worked estimate** · 30,000 drivers reporting every three seconds create 10,000 location updates/s. Durable assignment decisions can run on a smaller separate path.

</details>

## 💡 Tips & Tricks

**Field check** · Test two acceptances at the lease boundary and a reconnect with the prior generation.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should a map position prove the driver is available?

<details>
<summary>Check your reasoning</summary>

Location and assignment state evolve independently. Consult authoritative availability before confirmation.

</details>

**Related lesson** · [Autoscaling and warm capacity](/architecture/19-autoscaling-and-warm-capacity)
