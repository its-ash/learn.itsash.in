---
title: "WhatsApp and connection density"
description: "Separate connection count from messaging capacity."
section: "Case studies"
tags: ["case studies", "socket", "session process", "router", "recipient queue"]
---

# WhatsApp and connection density

## Published engineering account

Rick Reed’s WhatsApp presentation describes scaling simultaneous connections with Erlang and FreeBSD, including work to locate runtime and operating-system bottlenecks.

[Read the engineering source](https://www.erlang-factory.com/upload/presentations/558/efsf2012-whatsapp-scaling.pdf)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Budget memory for the connection and its buffers.|Track the current connection generation for this device.|Forward messages to the process owning that generation.|Bound the queue and retain a cursor for reconnects." actions="Open,Locate,Deliver,Fan out" fork="3" branch="Second device" reason="Deliver another copy" steps="Socket/Session process/Router/Recipient queue"}
::

## Design decision

Benchmark idle sockets first. Add heartbeat traffic, message bursts and reconnects separately. Maintain a routing directory with connection generations so a stale disconnect cannot erase the replacement session.

**Worked estimate** · One million connections at 32 KiB each use about 30.5 GiB before kernel buffers. Heartbeats every 30 seconds average about 33,333/s if uniformly staggered.

## 💡 Tips & Tricks

**Field check** · Drain one gateway and plot reconnect rate, memory and scheduling delay. Randomize reconnects to reduce synchronization.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does accepting a million idle sockets prove message capacity?

<details>
<summary>Check your reasoning</summary>

No. Delivery adds serialization, routing, buffering and persistence. Test an active conversation mix separately.

</details>

**Related lesson** · [Stateless sessions](/architecture/18-stateless-sessions)
