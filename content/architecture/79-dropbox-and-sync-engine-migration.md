---
title: "Dropbox and sync engine migration"
description: "Preserve user changes across offline edits and upgrades."
section: "Case studies"
tags: ["case studies", "filesystem change", "local journal", "remote revision", "reconciliation"]
---

# Dropbox and sync engine migration

## Published engineering account

Dropbox describes rewriting the core sync engine in Rust after encountering limitations in its earlier data model. The report also discusses the risks of a rewrite.

[Read the engineering source](https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Recognize a file by stable identity across renames.|Record changes while the device is disconnected.|Find the most recent common version before reconciling edits.|Preserve both conflicting edits when automatic merge is unsafe." actions="Record,Compare,Merge,Preserve" fork="2" branch="Conflict copy" reason="Preserve divergent edits" steps="Filesystem change/Local journal/Remote revision/Reconciliation"}
::

## Design decision

Track stable file IDs separately from paths. Compare local and remote revisions with the last common version. Preserve both conflicting edits until resolution. Replay recorded operations through both implementations before rollout.

**Worked estimate** · A 1 GB file split into 4 MB fixed blocks has 250 blocks in decimal units. A same-length edit inside one block may transfer only 4 MB plus metadata.

## 💡 Tips & Tricks

**Field check** · Test rename during offline editing and interruption between writing a temporary file and replacing the original.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does inserting one byte always change only one block?

<details>
<summary>Check your reasoning</summary>

Fixed offsets shift following content. Content-defined boundaries can reduce retransmission at added CPU cost.

</details>

**Related lesson** · [Schema migration without downtime](/architecture/53-schema-migration-without-downtime)
