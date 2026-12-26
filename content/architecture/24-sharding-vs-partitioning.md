---
title: "Sharding vs partitioning"
description: "Divide ownership without creating hot spots."
section: "Database architecture"
tags: ["database architecture", "tenant key", "routing map", "shard", "local partition"]
---

# Sharding vs partitioning

Old telemetry dominates storage while one large customer dominates writes.

::request-flow{steps="Tenant key/Routing map/Shard/Local partition"}
::

## Design decision

Partitioning divides a logical dataset. Time partitions simplify retention. Sharding places partitions across independently served stores. Route by tenant for locality, then subdivide oversized tenants by stable device buckets.

**Worked estimate** · A tenant producing 60% of 10,000 writes/s still sends 6,000 writes/s to one tenant shard even with 100 shards.

## 💡 Tips & Tricks

**Field check** · Backfill a new bucket, replay changes, compare counts and switch routing by version. Retain a rollback window.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Will adding shards fix a single hot key?

<details>
<summary>Check your reasoning</summary>

The key still maps to one owner. Split the work or combine updates before they reach that owner.

</details>
