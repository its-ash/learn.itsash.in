---
title: "Optimistic vs pessimistic locking"
description: "Prevent lost updates on scarce resources."
section: "Database architecture"
tags: ["database architecture", "read version", "validate", "conditional write", "commit"]
---

# Optimistic vs pessimistic locking

Two support agents edit the same ticket after reading revision 7.

::request-flow{notes="Read the record together with its current revision.|Compute an edit using that exact version.|Update only if the revision still matches.|Treat a zero-row update as a conflict requiring reconciliation." actions="Fetch,Check,Apply,Reject" fork="2" branch="Conflict" reason="Stored version changed" steps="Read version/Validate/Conditional write/Commit"}
::

## Design decision

Optimistic control updates only if the stored revision still equals 7. A conflict requires a fresh read. Pessimistic control locks a row during a short transaction. Use it when conflicts are frequent and work is bounded.

**Worked estimate** · If 20 of 100 attempts conflict, 80 succeed on the first try. Retrying all 20 once adds 20 operations.

## 💡 Tips & Tricks

**Field check** · Keep user think time outside locks. Acquire multiple locks in a consistent order.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a failed version check be retried with the newest version alone?

<details>
<summary>Check your reasoning</summary>

That can overwrite the other agent’s edit. Recompute or ask the user to merge.

</details>
