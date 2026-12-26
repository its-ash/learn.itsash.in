---
title: "Indexes and access paths"
description: "Reduce rows examined for a frequent query."
section: "Database architecture"
tags: ["database architecture", "tenant filter", "ordered index", "matching rows", "page"]
---

# Indexes and access paths

A customer page needs the latest 20 orders for one tenant. Sorting the entire orders table slows every request.

::request-flow{notes="Scope the request to the authorized tenant.|Seek to the correct date and unique ID pair.|Stop after enough valid records instead of sorting everything.|Return the last pair as the next cursor." actions="Seek,Scan,Limit,Scan,Limit" fork="2" branch="Full scan" reason="Missing useful index" steps="Tenant filter/Ordered index/Matching rows/Page"}
::

## Design decision

Use a composite index starting with tenant ID, then descending creation time and a unique tie breaker. Seek after the previous pair for pagination. Compare actual rows scanned and sort steps in a representative query plan.

**Worked estimate** · Scanning 200,000 rows for 20 results examines 10,000 rows per returned order. An ordered seek can approach the page size after locating the start.

## 💡 Tips & Tricks

**Field check** · Measure insert latency and index bytes. Every extra index adds maintenance work.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Is time alone a safe cursor?

<details>
<summary>Check your reasoning</summary>

Tied timestamps can skip rows. Use the same unique ordering pair in both the cursor and query.

</details>
