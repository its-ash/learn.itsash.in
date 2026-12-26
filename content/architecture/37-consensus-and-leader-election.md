---
title: "Consensus and leader election"
description: "Keep a single ordered log through failures."
section: "Distributed systems"
tags: ["distributed systems", "proposal", "leader", "voting majority", "applied log"]
---

# Consensus and leader election

A scheduler must decide who owns a task after a leader stops responding.

::request-flow{notes="Propose one scheduling decision.|Coordinate the current term and order of entries.|Require overlapping majorities to preserve earlier decisions.|Apply committed entries in order and fence stale workers." actions="Submit,Replicate,Apply,Wait" fork="2" branch="Minority" reason="Wait for quorum" steps="Proposal/Leader/Voting majority/Applied log"}
::

## Design decision

A consensus protocol orders decisions through overlapping voting majorities. Leader terms distinguish newer authority. Use an established implementation. Pass monotonically increasing fencing tokens to storage so stale workers cannot overwrite newer work.

**Worked estimate** · Five voting members need three votes. Losing two still permits progress when the other three communicate.

## 💡 Tips & Tricks

**Field check** · Place voters across independent failure domains. Test a paused old leader that resumes after replacement.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a two-node minority elect a safe replacement in a five-node group?

<details>
<summary>Check your reasoning</summary>

It cannot form a majority. Wait for communication to recover instead of creating conflicting histories.

</details>
