---
title: "URL shortener"
description: "Keep redirect reads fast while respecting link expiry."
section: "Design challenges"
tags: ["design challenges", "short code", "cache", "mapping store", "redirect"]
---

# URL shortener

Design expiring campaign links that owners can disable. Reads outnumber new links by a factor of 1,000.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Validate the requested code before lookup.|Use a cached destination only within its expiry window.|Verify ownership rules, destination and current validity.|Use a response policy compatible with future link edits." actions="Lookup,Miss,Resolve,Hit,Return" fork="2" branch="Hit" reason="Redirect without lookup" steps="Short code/Cache/Mapping store/Redirect"}
::

Generate unique opaque codes with a database uniqueness check. Store destination, expiry and owner. Validate allowed URL schemes. Use temporary redirects for editable links and cap cache freshness at remaining lifetime.

**Worked estimate** · Ten million links at 300 bytes each require 3 GB before indexes. At 10,000 redirects/s and 99% hits the store sees roughly 100 misses/s.

</details>

## 💡 Tips & Tricks

**Field check** · Test expiration between cache fill and use. Include a rapid invalidation path for disabled links.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Why can a permanent redirect defeat later edits?

<details>
<summary>Check your reasoning</summary>

A browser may reuse its cached destination without asking the shortener again. Choose cache directives consistent with revocation needs.

</details>

**Related lesson** · [Sharding vs partitioning](/architecture/24-sharding-vs-partitioning)
