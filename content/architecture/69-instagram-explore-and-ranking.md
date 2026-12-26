---
title: "Instagram Explore and ranking"
description: "Reduce candidate volume before expensive scoring."
section: "Case studies"
tags: ["case studies", "candidate retrieval", "lightweight rank", "detailed rank", "diversity pass"]
---

# Instagram Explore and ranking

## Published engineering account

Meta describes Instagram Explore as a staged recommendation system using retrieval, multiple ranking steps, caching and precomputation.

[Read the engineering source](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Collect plausible items from several interest sources.|Discard weak matches cheaply before expensive scoring.|Spend more computation on the smaller candidate set.|Reduce repetition and remove ineligible items before display." actions="Retrieve,Score,Mix,Explore,Blend" fork="2" branch="Fresh items" reason="Reserve exploration slots" steps="Candidate retrieval/Lightweight rank/Detailed rank/Diversity pass"}
::

## Design decision

Generate candidates from recent interests and cached similarity lists. Filter ineligible items before expensive scoring. Mix fresh material with high-confidence items and apply final policy checks after retrieval.

**Worked estimate** · Scoring 10,000 items at 50 microseconds each costs 500 ms of serial compute. Narrowing to 500 leaves 25 ms for the expensive stage, plus retrieval cost.

## 💡 Tips & Tricks

**Field check** · Measure recall of the first stage on a held-out set. Track content freshness alongside engagement.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a better final model recover an item lost in retrieval?

<details>
<summary>Check your reasoning</summary>

No. Once discarded it cannot reach the final scorer. Inspect candidate coverage before tuning rank weights.

</details>

**Related lesson** · [Kafka vs RabbitMQ](/architecture/34-kafka-vs-rabbitmq)
