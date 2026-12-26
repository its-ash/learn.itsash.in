---
title: "Airbnb and map search"
description: "Adapt ranking to the way results are displayed."
section: "Case studies"
tags: ["case studies", "viewport", "spatial candidates", "ranking", "visible pins"]
---

# Airbnb and map search

## Published engineering account

Airbnb’s engineering article explains why search presented on a map has different ranking and display constraints from an ordered list.

[Read the engineering source](https://airbnb.tech/ai-ml/improving-search-ranking-for-maps/)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Capture the current map bounds and a request generation.|Filter by visible area before running expensive ranking.|Limit collisions between pins competing for screen space.|Discard responses to an outdated pan or zoom." actions="Filter,Rank,Display,Rank" fork="2" branch="List results" reason="Rank for a different layout" steps="Viewport/Spatial candidates/Ranking/Visible pins"}
::

## Design decision

Retrieve candidates inside the viewport. Divide the screen into display regions, rank within them and limit overlapping pins. Treat availability as a search hint until the authoritative booking transaction succeeds.

**Worked estimate** · A map showing 40 pins from 4,000 candidates displays only 1%. A dense central cluster can otherwise hide viable options in outer areas.

## 💡 Tips & Tricks

**Field check** · Measure visible coverage and bookings after panning. Cancel obsolete viewport responses using request generations.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a high-ranked result still be invisible?

<details>
<summary>Check your reasoning</summary>

Yes. Overlapping pins compete for the same screen space. Evaluate the final rendered map, not just the sorted list.

</details>

**Related lesson** · [Search engine and indexing](/architecture/92-search-engine-and-indexing)
