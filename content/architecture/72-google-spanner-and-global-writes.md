---
title: "Google Spanner and global writes"
description: "Understand the cost of consistent global state."
section: "Case studies"
tags: ["case studies", "client", "transaction leader", "replicated group", "commit visibility"]
---

# Google Spanner and global writes

## Published engineering account

The Spanner paper describes synchronously replicated distributed data, multiversion storage and a time API that exposes uncertainty to support external consistency.

[Read the engineering source](https://research.google/pubs/spanner-googles-globally-distributed-database-2/)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Submit a transaction against related records.|Choose the owner near the dominant write workload.|Account for remote coordination before promising a deadline.|Expose results under the chosen consistency contract." actions="Submit,Agree,Commit,Agree,Commit" fork="2" branch="Second group" reason="Coordinate another partition" steps="Client/Transaction leader/Replicated group/Commit visibility"}
::

## Design decision

For a global directory, group frequently updated records together. Route writes to the owning region. Use historical reads for analytics that tolerate age. Budget coordination separately from local query time.

**Worked estimate** · A transaction requiring two serial wide-area exchanges of 70 ms each consumes 140 ms before processing. A 100 ms deadline cannot accommodate this path.

## 💡 Tips & Tricks

**Field check** · Count partitions touched per transaction and move related records together when one region dominates.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Would synchronizing ordinary server clocks be sufficient?

<details>
<summary>Check your reasoning</summary>

Clock readings alone cannot establish global transaction order under uncertainty. Use a database offering the required transaction guarantee.

</details>

**Related lesson** · [Distributed databases](/architecture/26-distributed-databases)
