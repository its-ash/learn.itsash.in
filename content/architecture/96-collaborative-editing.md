---
title: "Collaborative editing"
description: "Converge after disconnected edits without losing intent."
section: "Design challenges"
tags: ["design challenges", "local operation", "sync log", "merge", "shared view"]
---

# Collaborative editing

Design notes that two writers can edit offline. Both insert text at the same visible position and one deletes a nearby paragraph.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Give the edit an identity stable across reconnections.|Retain operations since the last shared state.|Use the selected concurrency algorithm to reconcile edits.|Compare replicas after replaying updates in different orders." actions="Append,Combine,Publish,Sync,Merge" fork="2" branch="Other editor" reason="Sync a second device" steps="Local operation/Sync log/Merge/Shared view"}
::

Use a proven collaborative editing library. Operational transformation adjusts concurrent operations against a history. A sequence CRDT uses stable element identities and deterministic merge rules. Persist operation IDs, periodic snapshots and causal metadata.

**Worked estimate** · At 100 editors × five edits/s × 150 bytes, raw inbound edits use 75 KB/s. Broadcasting each to 99 peers approaches 7.43 MB/s before overhead.

</details>

## 💡 Tips & Tricks

**Field check** · Replay the same operations in different delivery orders and compare resulting documents. Test offline clients after compaction.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does convergence guarantee a sensible sentence?

<details>
<summary>Check your reasoning</summary>

All replicas can agree on an awkward merge. Provide history and user-visible recovery for semantic conflicts.

</details>

**Related lesson** · [Replication vs clustering](/architecture/23-replication-vs-clustering)
