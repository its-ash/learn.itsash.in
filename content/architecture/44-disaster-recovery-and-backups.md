---
title: "Disaster recovery and backups"
description: "Prove restore time and acceptable data loss."
section: "High availability"
tags: ["high availability", "snapshot", "archived changes", "isolated restore", "verification"]
---

# Disaster recovery and backups

An erroneous bulk update reaches every live replica. Switching replicas reproduces the corruption.

::request-flow{notes="Choose a snapshot from before the damaging update.|Identify the last safe point in the change history.|Recover in a separate environment before switching traffic.|Compare totals and reconcile later valid changes." actions="Restore,Replay,Verify,Copy" fork="2" branch="Recovery copy" reason="Retain an independent copy" steps="Snapshot/Archived changes/Isolated restore/Verification"}
::

## Design decision

Recovery point objective (RPO) limits acceptable data loss. Recovery time objective (RTO) limits downtime. Restore a clean snapshot, replay changes to just before the bad update and reconcile later valid writes.

**Worked estimate** · Restoring 900 GB at 250 MB/s takes 3,600 seconds before verification. A 30-minute RTO needs a different path.

## 💡 Tips & Tricks

**Field check** · Run timed restores in isolation. Include credentials, configuration and routing in the clock.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Is an hourly snapshot enough for a five-minute RPO?

<details>
<summary>Check your reasoning</summary>

No. Archive changes frequently enough to close the gap and monitor archive lag.

</details>
