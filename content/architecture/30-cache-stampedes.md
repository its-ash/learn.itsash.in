---
title: "Cache stampedes"
description: "Prevent synchronized misses from exhausting the origin."
section: "Caching"
tags: ["caching", "miss", "shared refresh", "origin", "waiting readers"]
---

# Cache stampedes

Thousands of requests arrive when a popular scoreboard expires.

::request-flow{notes="Identify all concurrent requests for the same expired key.|Choose one refresh owner with a bounded lifetime.|Fetch once per owner rather than once per waiting reader.|Share the result or return a bounded fallback." actions="Wait,Fetch,Share,Serve" fork="2" branch="Stale response" reason="Serve during refresh" steps="Miss/Shared refresh/Origin/Waiting readers"}
::

## Design decision

Let one caller refresh each key and share the result with local waiters. Add bounded expiry jitter across different keys. Serve stale results during refresh only where the freshness contract allows it.

**Worked estimate** · At 4,000 requests/s and a 250 ms rebuild, about 1,000 callers can overlap one refresh.

## 💡 Tips & Tricks

**Field check** · Set a refresh deadline and recover from a crashed refresher. Warm a small hot set after restart.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does randomizing key expiration solve one extremely hot key?

<details>
<summary>Check your reasoning</summary>

It spreads different keys over time. Requests for the same expired value still need coalescing.

</details>
