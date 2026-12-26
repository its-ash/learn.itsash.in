---
title: "Cache-aside and invalidation"
description: "Balance freshness against repeated database work."
section: "Caching"
tags: ["caching", "reader", "cache lookup", "database on miss", "cache fill"]
---

# Cache-aside and invalidation

A product page repeatedly reads a description that rarely changes.

::request-flow{notes="Ask for a product description in a specific language.|Include version and locale in the key and check freshness.|On a miss, retrieve the authoritative revision.|Prevent a late refresh from replacing a newer value." actions="Check,Miss,Refill,Hit" fork="2" branch="Cached response" reason="Hit skips the database" steps="Reader/Cache lookup/Database on miss/Cache fill"}
::

## Design decision

On a miss, fetch from the database and cache the result with a time to live (TTL). Commit edits before invalidating cached copies. Use versioned keys for races where an earlier read finishes after invalidation.

**Worked estimate** · At 12,000 reads/s and a 95% hit ratio, about 600 reads/s reach the database before refresh traffic.

## 💡 Tips & Tricks

**Field check** · Track misses by key family. Keep negative results short-lived so newly created products appear quickly.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does deleting a cache entry after commit guarantee freshness?

<details>
<summary>Check your reasoning</summary>

An in-flight read can refill the old value. Check the revision during publication or change the key version.

</details>
