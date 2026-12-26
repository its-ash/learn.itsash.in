---
title: "Schema migration without downtime"
description: "Evolve stored data while old clients remain active."
section: "Infrastructure"
tags: ["infrastructure", "expand schema", "backfill", "switch reads", "contract"]
---

# Schema migration without downtime

A user directory must replace one address field with structured data without pausing writes.

::request-flow{notes="Add optional fields before removing old ones.|Copy old records in batches under version checks.|Compare both representations before changing the reader.|Remove legacy fields only after the final client migrates." actions="Add,Reconcile,Remove,Retry" fork="2" branch="Conflict queue" reason="Retry newer edits" steps="Expand schema/Backfill/Switch reads/Contract"}
::

## Design decision

Add nullable fields first. Update writers compatibly. Backfill bounded batches with version checks so older copies cannot overwrite fresh edits. Compare representations before switching reads. Remove the old field after clients migrate.

**Worked estimate** · At 2,500 rows/s a 90 million row backfill takes ten hours without pauses.

## 💡 Tips & Tricks

**Field check** · Throttle on replication lag. Keep a restartable cursor and count unresolved records separately.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a completed cursor prove every row migrated?

<details>
<summary>Check your reasoning</summary>

Concurrent edits and skipped conflicts can leave holes. Run a final reconciliation query.

</details>
