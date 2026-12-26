---
title: "Sharding vs partitioning"
description: "Divide ownership without creating hot spots."
section: "Database architecture"
tags: ["database architecture", "tenant key", "routing map", "shard", "local partition"]
---

# Sharding vs partitioning

Old telemetry dominates storage while one large customer dominates writes.

::request-flow{notes="Identify the owner of each record before routing.|Resolve the key against the current placement version.|Select the independent database responsible for that range.|Narrow the query again by time or another local key." actions="Lookup,Route,Locate,Route,Locate" fork="2" branch="Shard B" reason="Route a different key" steps="Tenant key/Routing map/Shard/Local partition"}
::

## Design decision

Partitioning divides a logical dataset. Time partitions simplify retention. Sharding places partitions across independently served stores. Route by tenant for locality, then subdivide oversized tenants by stable device buckets.

**Worked estimate** · A tenant producing 60% of 10,000 writes/s still sends 6,000 writes/s to one tenant shard even with 100 shards.

## Trace the deployment

In this example NGINX sits between the client and two application servers. It chooses one healthy server per request. The application chooses the database shard by order ID. Only the database replication process sends a second copy to a replica. Write two orders, copy one and check which order is missing on the read path.

::network-lab
::

## 💡 Tips & Tricks

**Field check** · Backfill a new bucket, replay changes, compare counts and switch routing by version. Retain a rollback window.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Will adding shards fix a single hot key?

<details>
<summary>Check your reasoning</summary>

The key still maps to one owner. Split the work or combine updates before they reach that owner.

</details>
