---
title: "GitHub Spokes and repository resilience"
description: "Keep repository replicas usable during repair."
section: "Case studies"
tags: ["case studies", "git push", "repository owner", "replica set", "read routing"]
---

# GitHub Spokes and repository resilience

## Published engineering account

GitHub’s Spokes article describes its Git repository replication system and maintaining multiple copies to survive server and network failures.

[Read the engineering source](https://github.blog/engineering/infrastructure/building-resilience-in-spokes/)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Identify the repository and expected prior reference.|Serialize competing updates through the current authority.|Transfer the objects before publishing references to them.|Exclude incomplete copies until their references resolve." actions="Submit,Replicate,Route,Repair" fork="2" branch="Repair queue" reason="Replace missing copies" steps="Git push/Repository owner/Replica set/Read routing"}
::

## Design decision

Route pushes through a fenced writer. Copy immutable objects before exposing references that need them. Exclude incomplete replicas from read routing. Schedule repair with a bandwidth cap so clones remain responsive.

**Worked estimate** · Rebuilding 600 GB at 100 MB/s takes at least 6,000 seconds, or 100 minutes, before verification and competing traffic.

## 💡 Tips & Tricks

**Field check** · Validate that every published reference resolves to available objects. Test a replica that fails midway through transfer.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does having three copies guarantee a correct repository?

<details>
<summary>Check your reasoning</summary>

A logical deletion can propagate to all copies. Keep independent recovery points and verify restores.

</details>

**Related lesson** · [Failover and health checks](/architecture/42-failover-and-health-checks)
