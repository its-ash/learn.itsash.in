---
title: "Cloudflare and tiered caching"
description: "Protect origin capacity across many edge sites."
section: "Case studies"
tags: ["case studies", "viewer", "local edge", "upper tier", "origin"]
---

# Cloudflare and tiered caching

## Published engineering account

Cloudflare documents tiered caching in which lower-tier caches consult upper tiers to reduce the number of locations directly contacting the origin.

[Read the engineering source](https://developers.cloudflare.com/cache/how-to/tiered-cache/)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Request a public asset with its correct representation key.|Serve a fresh local copy or contact a parent cache.|Combine matching regional misses into fewer upstream requests.|Monitor the residual traffic during simultaneous expiration." actions="Request,Miss,Miss,Hit" fork="2" branch="Edge hit" reason="Bypass upper tiers" steps="Viewer/Local edge/Upper tier/Origin"}
::

## Design decision

Group edge sites behind a small number of regional caches. Coalesce identical fills. Route only cacheable public objects through the hierarchy and preserve representation variants.

**Worked estimate** · With a 90% local hit rate and 80% upper-tier hit rate on the remaining requests, 2% reach origin. At 50,000 RPS that means 1,000 RPS.

## 💡 Tips & Tricks

**Field check** · Inspect upper-tier latency and origin load during mass invalidation. Distinguish conditional and overall hit ratios.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can another tier increase latency?

<details>
<summary>Check your reasoning</summary>

A miss at every layer adds another hop. Compare cold paths as well as steady-state savings.

</details>

**Related lesson** · [Browser caches and CDNs](/architecture/29-browser-caches-and-cdns)
