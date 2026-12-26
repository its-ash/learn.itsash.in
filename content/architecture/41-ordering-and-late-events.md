---
title: "Ordering and late events"
description: "Handle delayed and out-of-order updates."
section: "Distributed systems"
tags: ["distributed systems", "sensor", "partition", "window", "aggregate"]
---

# Ordering and late events

A disconnected sensor uploads yesterday’s readings after today’s chart is published.

::request-flow{notes="Attach device identity, observation time and sequence.|Keep related events together for ordered processing.|Group by observation time with a lateness allowance.|Publish a corrected result when accepted late data arrives." actions="Publish,Group,Reduce,Correct" fork="2" branch="Late events" reason="Repair a closed window" steps="Sensor/Partition/Window/Aggregate"}
::

## Design decision

Event time describes when a reading happened. Processing time describes when it arrived. Use per-device sequence numbers to identify gaps and a watermark to close windows after a chosen lateness allowance. Publish corrections for accepted late data.

**Worked estimate** · At 2,000 readings/s, holding five minutes of raw events retains 600,000 records before overhead.

## 💡 Tips & Tricks

**Field check** · Separate duplicate detection from time ordering. Test device resets and clock drift.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a timestamp alone identify duplicates?

<details>
<summary>Check your reasoning</summary>

Two legitimate samples can share a timestamp. Use a device, session and sequence tuple.

</details>
