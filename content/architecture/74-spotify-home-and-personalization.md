---
title: "Spotify Home and personalization"
description: "Separate recommendation freshness from playback continuity."
section: "Case studies"
tags: ["case studies", "listening history", "candidate shelves", "ranking", "home screen"]
---

# Spotify Home and personalization

## Published engineering account

Spotify Engineering describes using machine learning to personalize the Home experience, including how recommendations are selected and ordered.

[Read the engineering source](https://engineering.atspotify.com/2020/01/for-your-ears-only-personalizing-spotify-home-with-machine-learning)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Record listening events once, including offline plays.|Generate reusable candidate lists ahead of time.|Use fresh context to reorder the candidates.|Measure starts and skips alongside position and exposure." actions="Generate,Score,Display,Blend,Display" fork="2" branch="Recent plays" reason="Blend current interests" steps="Listening history/Candidate shelves/Ranking/Home screen"}
::

## Design decision

Compute longer-lived candidate shelves in batches. Incorporate recent listening at request time and fall back to a locally cached shelf if ranking stalls. Track offline plays with stable event IDs for later synchronization.

**Worked estimate** · A daily job for 12 million profiles spread evenly needs about 139 profiles/s. Finishing within two hours requires about 1,667/s.

## 💡 Tips & Tricks

**Field check** · Track starts and skips by shelf position. Rotate evaluation samples to distinguish placement effects from relevance.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does the most clicked shelf necessarily have the best model?

<details>
<summary>Check your reasoning</summary>

Prominent placement changes exposure. Compare similarly exposed cohorts and longer-term outcomes before attributing gains.

</details>

**Related lesson** · [Event sourcing](/architecture/14-event-sourcing)
