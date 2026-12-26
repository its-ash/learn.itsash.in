---
title: "Event sourcing"
description: "Rebuild history from immutable business events."
section: "Architecture patterns"
tags: ["architecture patterns", "command", "version check", "event stream", "snapshot"]
---

# Event sourcing

A subscription service must explain every plan change. Overwriting a current row loses the sequence that led to it.

::request-flow{notes="Submit an intended change to one subscription.|Compare the expected stream revision to prevent lost edits.|Append the accepted fact without rewriting history.|Replay only events newer than the snapshot revision." actions="Submit,Append,Reduce,Replay" fork="3" branch="Audit view" reason="Replay into a second projection" steps="Command/Version check/Event stream/Snapshot"}
::

## Design decision

Append domain facts to an ordered stream per subscription. Require the expected stream version. Fold events into current state and snapshot periodically. For simple audit needs, an append-only audit table may cost less.

**Worked estimate** · With a snapshot every 100 events, a current snapshot schedule leaves at most 99 newer events to apply.

## 💡 Tips & Tricks

**Field check** · Version event readers and isolate replay from external effects. Verify rebuilt balances against known totals.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should replay resend every welcome email?

<details>
<summary>Check your reasoning</summary>

No. Rebuild state using pure transformations. External delivery belongs in separately deduplicated processing.

</details>
