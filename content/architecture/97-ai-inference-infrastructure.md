---
title: "AI inference infrastructure"
description: "Balance time to first token against throughput."
section: "Design challenges"
tags: ["design challenges", "prompt", "admission", "batch scheduler", "token stream"]
---

# AI inference infrastructure

Design an assistant serving short chat and long document requests. Large prompts must not starve interactive users.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Estimate input tokens and expected output length.|Reserve memory before adding a sequence to active work.|Batch compatible sequences and release completed slots.|Measure first-token delay separately from subsequent gaps." actions="Estimate,Batch,Decode,Queue,Decode" fork="2" branch="Long job pool" reason="Protect short chats" steps="Prompt/Admission/Batch scheduler/Token stream"}
::

Estimate input and output tokens at admission. Separate prompt processing from incremental decoding in measurements. Batch compatible requests, reserve memory for active sequences and cancel abandoned streams. Isolate long jobs when latency diverges.

**Worked estimate** · Twenty requests/s averaging 150 output tokens need 3,000 generated tokens/s before prompt work. A measured 750 tokens/s per replica implies four saturated replicas with no reserve.

</details>

## 💡 Tips & Tricks

**Field check** · Benchmark realistic context lengths. Record first-token delay and inter-token gaps separately.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can requests per second alone predict capacity?

<details>
<summary>Check your reasoning</summary>

A hundred-token reply and a long analysis consume different decode time and memory. Plan around the actual length distribution.

</details>

**Related lesson** · [Search engine and indexing](/architecture/92-search-engine-and-indexing)
