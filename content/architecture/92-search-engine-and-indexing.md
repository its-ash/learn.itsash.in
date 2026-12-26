---
title: "Search engine and indexing"
description: "Keep results recent while rebuilding an index."
section: "Design challenges"
tags: ["design challenges", "source changes", "tokenizer", "inverted index", "ranked results"]
---

# Search engine and indexing

Design product search with price changes, removals and multilingual text. Reindexing must not take search offline.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Publish updates and deletions with monotonic revisions.|Normalize text consistently at index and query time.|Map each term to candidate document IDs.|Check visibility and apply the selected ranking policy." actions="Capture,Index,Rank,Build" fork="2" branch="New index" reason="Backfill during migration" steps="Source changes/Tokenizer/Inverted index/Ranked results"}
::

Map normalized terms to document IDs in an inverted index. Combine candidates, rank and check current visibility. Build a second index from a snapshot, replay later changes and switch an alias after parity checks.

**Worked estimate** · At 10,000 documents/s a 90-million-document rebuild takes 2.5 hours. Live updates arriving at 500/s create another 4.5 million changes during that interval.

</details>

## 💡 Tips & Tricks

**Field check** · Track indexing lag and compare representative queries. Include deletion events in replay.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can old snapshot rows resurrect removed products?

<details>
<summary>Check your reasoning</summary>

Yes. Apply revisions monotonically and retain deletion markers through the rebuild window.

</details>

**Related lesson** · [WebSockets vs server-sent events](/architecture/32-websockets-vs-server-sent-events)
