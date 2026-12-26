---
title: "Replication vs clustering"
description: "Distinguish data copies from coordinated membership."
section: "Database architecture"
tags: ["database architecture", "primary", "change log", "replica", "reader"]
---

# Replication vs clustering

A buyer edits a shipping address and immediately sees the old address on refresh.

::request-flow{notes="Commit the edit and capture its log position.|Retain ordered changes until followers can consume them.|Apply changes and report the last completed position.|Wait for the required position or read the primary." actions="Append,Replay,Read,Copy" fork="2" branch="Second replica" reason="Replay the same changes" steps="Primary/Change log/Replica/Reader"}
::

## Design decision

Replication copies updates. A cluster coordinates nodes and may also partition data or elect a leader. Asynchronous followers can lag. Send confirmation reads to the leader or wait for a replica to reach the committed position.

**Worked estimate** · At 4 MB/s of changes, a replica 20 MB behind needs five seconds just to read that gap at 4 MB/s if writes stop.

## Trace the deployment

In this example NGINX sits between the client and two application servers. It chooses one healthy server per request. The application chooses the database shard by order ID. Only the database replication process sends a second copy to a replica. Write two orders, copy one and check which order is missing on the read path.

::network-lab
::

## 💡 Tips & Tricks

**Field check** · Measure apply position and lag. Fence the old writer before promoting another.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Will a follower applying 4 MB/s catch up while writes remain at 4 MB/s?

<details>
<summary>Check your reasoning</summary>

No. It needs positive surplus capacity or a quieter period.

</details>
