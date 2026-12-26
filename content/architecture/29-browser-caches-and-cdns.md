---
title: "Browser caches and CDNs"
description: "Serve immutable assets near the viewer."
section: "Caching"
tags: ["caching", "browser", "edge cache", "regional cache", "origin"]
---

# Browser caches and CDNs

A global learning site deploys a new script while some users still have yesterday’s HTML.

::request-flow{notes="Check whether a local response is still fresh.|Use a shared copy only for appropriate public content.|Combine misses from multiple edges before contacting origin.|Publish immutable versions and keep old assets reachable." actions="Request,Miss,Miss,Hit" fork="2" branch="Viewer response" reason="Serve a local hit" steps="Browser/Edge cache/Regional cache/Origin"}
::

## Design decision

Give content-hashed assets long freshness lifetimes. Revalidate HTML so it discovers new filenames. A content delivery network (CDN) shares public responses across visitors. Exclude personalized responses from shared caching.

**Worked estimate** · A 2 MB bundle fetched by 50,000 visitors moves 100 GB. A 98% edge byte hit rate leaves 2 GB at origin.

## 💡 Tips & Tricks

**Field check** · Retain earlier bundles while older HTML can reference them. Check cache keys for language and encoding variants.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does purging the CDN clear a fresh browser copy?

<details>
<summary>Check your reasoning</summary>

No. A changed URL reaches browsers that would otherwise reuse their local asset.

</details>
