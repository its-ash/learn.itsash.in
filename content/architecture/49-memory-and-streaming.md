---
title: "Memory and streaming"
description: "Keep working memory independent of file size."
section: "Performance"
tags: ["performance", "source", "bounded buffer", "transform", "sink"]
---

# Memory and streaming

A nightly export loads an entire dataset into memory before writing a file.

::request-flow{notes="Read one bounded page under a stable cursor.|Stop accepting chunks when the buffer fills.|Process records without retaining earlier pages.|Checkpoint only output the destination has acknowledged." actions="Read,Consume,Write,Pause" fork="2" branch="Pause source" reason="Sink slows down" steps="Source/Bounded buffer/Transform/Sink"}
::

## Design decision

Read small pages using a stable cursor. Transform records incrementally. Respect sink backpressure and checkpoint completed output. If a consistent snapshot is essential, specify snapshot isolation and retention limits.

**Worked estimate** · Eight concurrent streams with two 4 MB buffers each consume 64 MB of buffer space before runtime overhead.

## 💡 Tips & Tricks

**Field check** · Measure peak resident memory and queue depth while deliberately slowing the sink.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can an iterator still exhaust memory?

<details>
<summary>Check your reasoning</summary>

Yes. Queuing every produced chunk into unbounded asynchronous writes recreates the original problem.

</details>
