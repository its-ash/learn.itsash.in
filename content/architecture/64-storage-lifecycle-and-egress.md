---
title: "Storage lifecycle and egress"
description: "Remove avoidable bytes without sacrificing recovery."
section: "Cost and evolution"
tags: ["cost and evolution", "hot store", "compaction", "cold archive", "expiry"]
---

# Storage lifecycle and egress

A media team retains every intermediate file indefinitely. Rare restores incur unexpected transfer and retrieval fees.

::request-flow{notes="Keep frequently accessed originals immediately available.|Group smaller files to control overhead where appropriate.|Price retrieval delays as well as monthly storage.|Check retention exceptions before deleting anything." actions="Select,Archive,Expire,Keep" fork="2" branch="Hot objects" reason="Keep frequently read items" steps="Hot store/Compaction/Cold archive/Expiry"}
::

## Design decision

Classify objects by access frequency and rebuild cost. Keep hot originals available, move cold recoverable assets to cheaper storage and expire disposable derivatives. Include restore time and retrieval fees in the comparison.

**Worked estimate** · Moving 10,000 GB from 0.02 to 0.005 per GB-month saves 150/month before retrieval. A 200 retrieval charge erases that month’s saving.

## 💡 Tips & Tricks

**Field check** · Measure actual reads before archiving. Apply retention exceptions before deletion.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should every old object move to cold storage?

<details>
<summary>Check your reasoning</summary>

Age alone misses popular evergreen files and objects needed for rapid recovery.

</details>
