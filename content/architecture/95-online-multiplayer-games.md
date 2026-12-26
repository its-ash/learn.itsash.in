---
title: "Online multiplayer games"
description: "Keep authoritative state responsive under network jitter."
section: "Design challenges"
tags: ["design challenges", "input stream", "server tick", "snapshot", "client interpolation"]
---

# Online multiplayer games

Design a 20-player match at 30 simulation updates per second. Players experience packet loss and occasional reordering.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Number inputs to recognize reordering.|Advance the authoritative simulation within one tick budget.|Publish numbered state updates and occasional full snapshots.|Smooth movement and correct local predictions against server state." actions="Submit,Simulate,Render,Save" fork="2" branch="State checkpoint" reason="Persist a recovery point" steps="Input stream/Server tick/Snapshot/Client interpolation"}
::

The server validates inputs and advances authoritative state. Clients predict local movement and reconcile against numbered snapshots. Send deltas where possible and periodic full snapshots for recovery. Separate durable rewards from transient positions.

**Worked estimate** · A 30 Hz simulation has 33.3 ms per tick. A 24 ms simulation leaves roughly 9.3 ms for surrounding work before falling behind.

</details>

## 💡 Tips & Tricks

**Field check** · Test a slow client without blocking the simulation loop. Record input traces for deterministic replay where supported.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should every movement update wait for durable storage?

<details>
<summary>Check your reasoning</summary>

That couples frame timing to storage latency. Persist checkpoints and durable outcomes separately.

</details>

**Related lesson** · [Load balancing](/architecture/17-load-balancing)
