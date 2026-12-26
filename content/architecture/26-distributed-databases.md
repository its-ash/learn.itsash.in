---
title: "Distributed databases"
description: "Price cross-region agreement into write latency."
section: "Database architecture"
tags: ["database architecture", "client", "leader", "voting replicas", "commit"]
---

# Distributed databases

A global account directory needs one canonical owner per username.

::request-flow{notes="Submit a unique username claim.|Order competing requests through the responsible leader.|Collect enough durable votes for the selected protocol.|Only acknowledge once the required agreement holds." actions="Submit,Replicate,Confirm,Isolate" fork="2" branch="Minority node" reason="Cannot commit alone" steps="Client/Leader/Voting replicas/Commit"}
::

## Design decision

Choose a store with an appropriate uniqueness guarantee. A leader replicates proposed writes to a voting majority. Place related records together to reduce cross-partition coordination. A regional primary is simpler if global writes are rare.

**Worked estimate** · With one voter in each of three regions, a leader counting its own vote needs one remote response. Remote round trips of 40 and 90 ms put a roughly 40 ms network floor on this example.

## 💡 Tips & Tricks

**Field check** · Benchmark writes from every region and include leader movement in the test.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a local read replica guarantee fresh usernames?

<details>
<summary>Check your reasoning</summary>

Only with an appropriate read protocol. A nearby follower may lack a recent committed update.

</details>
