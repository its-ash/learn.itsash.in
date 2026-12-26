---
title: "Backpressure and admission control"
description: "Reject excess work before it consumes all memory."
section: "Scaling strategies"
tags: ["scaling strategies", "ingress", "admission gate", "bounded queue", "worker"]
---

# Backpressure and admission control

A PDF service queues every submission indefinitely. Once overloaded, even a valid cancellation request waits behind exports.

::request-flow{notes="Identify the cost and priority of incoming work.|Reject excess demand before allocating scarce resources.|Keep accepted jobs within a fixed waiting budget.|Skip expired work and release capacity after completion." actions="Arrive,Accept,Dequeue,Reject" fork="2" branch="Retry later" reason="Queue is full" steps="Ingress/Admission gate/Bounded queue/Worker"}
::

## Design decision

Give the queue a finite capacity. Separate interactive and bulk work. When full, slow producers or reject early with retry guidance. Accept durable jobs only after persistence.

**Worked estimate** · At 100 jobs/s of service, 500 queued jobs represent roughly five seconds of waiting before new work starts.

## 💡 Tips & Tricks

**Field check** · Measure oldest age and expired work. Drop obsolete previews before rejecting final documents.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Why does a larger queue sometimes reduce successful responses?

<details>
<summary>Check your reasoning</summary>

More work waits beyond caller deadlines. Clients retry while the original job still consumes capacity.

</details>
