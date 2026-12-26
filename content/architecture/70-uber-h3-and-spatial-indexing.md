---
title: "Uber H3 and spatial indexing"
description: "Locate nearby supply without scanning every driver."
section: "Case studies"
tags: ["case studies", "location", "cell lookup", "neighbor candidates", "travel-time ranking"]
---

# Uber H3 and spatial indexing

## Published engineering account

Uber introduced H3 as a hierarchical geographic index for grouping and analyzing locations in cells at different resolutions.

[Read the engineering source](https://www.uber.com/us/en/blog/h3/)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Reject driver positions that are too old to trust.|Map the pickup to a geographic cell.|Expand across cell boundaries before discarding nearby choices.|Rank by actual road travel time before offering the trip." actions="Index,Expand,Rank,Expand,Rank" fork="2" branch="Adjacent cell" reason="Check boundary candidates" steps="Location/Cell lookup/Neighbor candidates/Travel-time ranking"}
::

## Design decision

Index available drivers by cell and expand into neighboring cells until enough candidates exist. Reject stale coordinates and rank the shortlist by road travel time. Use a conditional claim to prevent double assignment.

**Worked estimate** · Seven cells with 20 drivers each yield 140 candidates instead of a 50,000-driver scan. A crowded venue can break this uniform-density estimate.

## 💡 Tips & Tricks

**Field check** · Tune resolution against candidate count and update traffic. Test pickups on both sides of a river.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Is the closest driver necessarily in the pickup cell?

<details>
<summary>Check your reasoning</summary>

No. A driver across a cell boundary may be meters away. Neighbor expansion avoids a hard artificial boundary.

</details>

**Related lesson** · [Load balancing](/architecture/17-load-balancing)
