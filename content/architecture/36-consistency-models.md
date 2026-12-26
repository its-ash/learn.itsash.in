---
title: "Consistency models"
description: "Match read guarantees to user promises."
section: "Distributed systems"
tags: ["distributed systems", "writer", "commit position", "replica", "reader"]
---

# Consistency models

After a profile edit the author expects immediate confirmation. A public directory can tolerate delay.

::request-flow{notes="Commit the user’s profile edit.|Return a revision describing the minimum acceptable state.|Check applied progress against the requested revision.|Route elsewhere if this copy is still too old." actions="Commit,Replay,Query,Read" fork="2" branch="Primary read" reason="Avoid replica delay" steps="Writer/Commit position/Replica/Reader"}
::

## Design decision

Linearizable operations respect real-time ordering. Read-your-writes protects one session’s own updates. Eventual consistency permits temporary divergence and convergence after updates stop. Select a guarantee per operation.

**Worked estimate** · With a three-second lag and 20 profile updates/s, roughly 60 updates may be waiting for visibility.

## 💡 Tips & Tricks

**Field check** · Carry a minimum revision with confirmation reads. Use a stronger read path when the follower falls behind.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can two consecutive eventual reads move backward?

<details>
<summary>Check your reasoning</summary>

Yes, if different replicas have different progress. Require monotonic reads or track the last observed revision.

</details>
