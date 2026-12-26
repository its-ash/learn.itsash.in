---
title: "Redis vs Memcached"
description: "Match cache features to failure semantics."
section: "Caching"
tags: ["caching", "app", "key router", "memory store", "expiration"]
---

# Redis vs Memcached

A team stores rendered pages and maintains per-user ranked lists.

::request-flow{notes="Classify each value as disposable or durable.|Map a stable key to the appropriate cache owner.|Measure actual bytes including metadata and allocator overhead.|Ensure the original value can be reconstructed after eviction." actions="Lookup,Route,Evict,Route,Evict" fork="2" branch="Another server" reason="Different key owner" steps="App/Key router/Memory store/Expiration"}
::

## Design decision

Memcached fits disposable byte values with simple operations. Redis offers structures such as sorted sets and configurable durability. Use a plain cache when replacement is cheap. Separate critical state from evictable entries.

**Worked estimate** · Two million values at 2 KB use 4 GB before keys, allocator overhead and replication.

## 💡 Tips & Tricks

**Field check** · Measure actual resident memory and eviction rate. Compare workloads at the same object size.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can an eviction policy safely remove the only copy of a job?

<details>
<summary>Check your reasoning</summary>

No. Persist jobs independently or use a store configured and tested for the required durability.

</details>
