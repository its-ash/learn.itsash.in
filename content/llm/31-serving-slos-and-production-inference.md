---
title: "31 — Serving, SLOs, and Production Inference"
description: "TTFT, TPOT, goodput, admission control, prefix routing, and why production serving is not a generate() loop."
section: "Inference"
tags: ["serving", "slos", "inference", "vllm", "sglang", "batching"]
---

# 31 — Serving, SLOs, and Production Inference

A chat replica reports 180 tokens/s and still misses its latency target. Prefill of a 3k-token prompt takes 420 ms, the first user-visible token arrives late, and decode then crawls because the GPU is packed with other long prompts. Average throughput looked healthy. The SLO did not.

**Practice goal** · Reject a request whose prompt plus `max_new_tokens` exceeds `max_model_len`.

::request-flow{steps="Request queue/Admission/Inference worker/Token stream" actions="Budget,Schedule,Emit" notes="Record arrival time before waiting begins. Otherwise queueing disappears from first-token latency.|Admit work only when prompt and expected generation fit available memory and the latency target.|Separate prefill time from incremental generation. A long prefix can delay many short requests.|Measure first-token delay and gaps between tokens. Release worker capacity when clients disconnect."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
max_model_len = 4096
prompt_tokens = 4000
max_new_tokens = 200
print(prompt_tokens + max_new_tokens <= max_model_len)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `False`. The scheduler must refuse or shorten the request before it enters the batch. Letting it in later causes a mid-decode length error or a silent truncation.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
def admit(prompt_tokens, max_new_tokens, max_model_len):
    total = prompt_tokens + max_new_tokens
    if prompt_tokens < 1:
        return False, "empty prompt"
    if total > max_model_len:
        return False, f"need {total} > max_model_len {max_model_len}"
    return True, "ok"

print(admit(4000, 200, 4096))
print(admit(3900, 196, 4096))
```
::

Admission is a length check plus a policy decision. Truncating the prompt without telling the caller changes the task. Rejecting with a clear error keeps the SLO honest.

</details>

## TTFT, TPOT, and ITL

Time to first token (TTFT) is wall time from request arrival to the first generated token leaving the server. Prefill dominates TTFT for long prompts. Time per output token (TPOT), also called inter-token latency (ITL), is the mean gap between later tokens. Users feel TTFT as “did it start?” and TPOT as “is the stream smooth?”

::code-wrapper{language="python"}
```python
import numpy as np

# One request: 2048 prompt tokens, 64 generated tokens
arrival = 0.000
first_token = 0.380          # prefill + queue wait
token_times = first_token + np.arange(64) * 0.028

ttft = first_token - arrival
itl = np.diff(token_times)
tpot = itl.mean()
print(round(ttft, 3), round(tpot, 3), round(itl.max(), 3))
```
::

A single mean TPOT hides stalls. Report p50 and p99 ITL. A 28 ms mean with a 400 ms p99 is a visible hitch.

**Tricky**: including prompt tokens in “tokens per second” inflates the number. Prefill processes many tokens in one forward pass. Decode emits one token per step. Mix them and you measure neither phase.

::code-wrapper{language="python"}
```python
prompt, gen = 2048, 64
prefill_s, decode_s = 0.38, 64 * 0.028
naive = (prompt + gen) / (prefill_s + decode_s)
decode_only = gen / decode_s
print(round(naive, 1), round(decode_only, 1))  # 404.6 vs 35.7
```
::

See [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation) for why prefill and decode have different arithmetic intensity.

## Throughput vs Goodput

Throughput counts completed tokens or requests per second. Goodput counts only work that met the SLO. A server can raise throughput by admitting more concurrent sequences, then miss TTFT for everyone.

::code-wrapper{language="python"}
```python
# 120 requests finished in 10 s. SLO: TTFT <= 500 ms and TPOT <= 40 ms.
ttft_ms = [180, 220, 610, 190, 540] * 24
tpot_ms = [22, 25, 24, 48, 21] * 24
ok = [(a <= 500) and (b <= 40) for a, b in zip(ttft_ms, tpot_ms)]
throughput = len(ttft_ms) / 10
goodput = sum(ok) / 10
print(throughput, goodput)  # 12.0 req/s vs 4.8 req/s
```
::

Publish both. Capacity planning on throughput alone oversells the cluster.

| Metric | What it answers | Easy to game by |
|---|---|---|
| Throughput | How much work finished | Admitting overload, counting prompt tokens |
| Goodput | How much work met the SLO | Tightening the SLO after the fact |
| TTFT p99 | Did the stream start on time | Measuring after the queue, not at arrival |
| TPOT p99 | Was decode smooth | Reporting the mean |

## Admission Control and `max_model_len`

`max_model_len` is the longest sequence the engine will hold: prompt plus generated tokens, including special tokens from the chat template. Admission control decides whether a request may enter the running batch given free KV blocks, current queue depth, and that length cap.

::code-wrapper{language="python"}
```python
def kv_blocks_needed(seq_len, block_size=16):
    return (seq_len + block_size - 1) // block_size

free_blocks = 40
need = kv_blocks_needed(3900 + 196)
print(need, need <= free_blocks)  # 256 False — length fits 4096, memory does not
```
::

Length can pass while KV memory fails. The reverse also happens: plenty of free blocks, but one request asks for 8k tokens on a 4k engine.

Queueing without a bound converts overload into TTFT collapse. Prefer a fast 429 or a bounded wait over an unbounded queue.

::code-wrapper{language="python"}
```python
def admit_or_reject(queue_depth, max_queue, prompt_len, max_new, max_model_len):
    if queue_depth >= max_queue:
        return 429, "overloaded"
    if prompt_len + max_new > max_model_len:
        return 400, "context too long"
    return 200, "queued"

print(admit_or_reject(64, 64, 100, 32, 4096))
print(admit_or_reject(3, 64, 4000, 200, 4096))
```
::

## Batching Tradeoffs

Continuous batching raises GPU occupancy by mixing prefills and decodes. Larger batches improve tokens/s and often worsen TTFT and TPOT because each step waits for the slowest sequence in the batch. Chunked prefill splits a long prompt so decode steps can run between chunks.

::code-wrapper{language="python"}
```python
# Toy model: decode step time grows with batch size
def step_ms(batch, base=12.0, per_seq=1.4):
    return base + per_seq * batch

for b in (1, 8, 32):
    tpot = step_ms(b)
    toks = 1000 * b / tpot
    print(b, round(tpot, 1), round(toks, 1))
# batch 32: higher tokens/s, TPOT 56.8 ms — may miss a 40 ms SLO
```
::

Pick the batch cap from the TPOT SLO, then measure TTFT under mixed prefill. A decode-only microbenchmark lies about production traffic.

Sampling settings also change load. A high `max_tokens` with a weak stop condition holds KV blocks longer. See [28 — Decoding and Sampling](/llm/28-decoding-and-sampling).

## Prefix-Aware Routing

Many requests share a system prompt, a tool schema, or a document prefix. If replica A already holds that prefix in KV cache, routing the next matching request to A skips most of prefill. Round-robin routing throws that reuse away.

::code-wrapper{language="python"}
```python
import hashlib

def prefix_key(token_ids, n=64):
    head = tuple(token_ids[:n])
    return hashlib.sha256(repr(head).encode()).hexdigest()[:12]

sys_prompt = [1, 7, 9, 3, 3, 8] * 12
req_a = sys_prompt + [42, 11]
req_b = sys_prompt + [99, 4]
req_c = [5, 5, 5] + [42, 11]
print(prefix_key(req_a) == prefix_key(req_b))  # True — same prefix
print(prefix_key(req_a) == prefix_key(req_c))  # False
```
::

Hash a stable prefix, not the whole prompt. User text after the shared prefix must not split the key. Sticky routing without a load cap overheats one replica; combine prefix affinity with a fallback when that replica is saturated.

## vLLM and SGLang Roles

vLLM is a serving engine built around paged KV cache and continuous batching. SGLang is a serving engine with a runtime aimed at structured programs, prefix reuse, and constrained generation. Both replace a Python `generate()` loop with a scheduler, a memory manager, and an HTTP or gRPC frontend.

| Role | Engine concern | Your concern |
|---|---|---|
| Scheduler | Which sequences run this step | SLO, max batch, preemption policy |
| KV allocator | Blocks, prefix cache, eviction | `max_model_len`, GPU memory fraction |
| Tokenizer / template | Chat format, stop tokens | Same template as SFT — [24](/llm/24-supervised-fine-tuning-and-chat-templates) |
| Frontend | Auth, timeouts, streaming | Admission, request IDs, cancellation |

Treat the engine as a dependency with versioned flags. A default `max_model_len` from the model card can exceed the memory you actually reserved.

Quantized weights change both memory and kernels. Re-measure TTFT and TPOT after quantization; do not assume the fp16 SLO still holds. See [30 — Quantization and Compression](/llm/30-quantization-and-compression).

## Do Not Serve Production with Raw `generate()`

A Hugging Face `model.generate()` call is the right tool for a notebook and for offline eval. It is the wrong default for a multi-user service. It typically runs one batch policy, holds the GIL or a single CUDA stream without a request scheduler, and has no admission control, cancellation, or prefix routing.

::code-wrapper{language="python"}
```python
# Notebook path — fine for a correctness check, not a server
# out = model.generate(input_ids, max_new_tokens=64)

# Production path — engine owns batching, KV, and streaming
# POST /v1/chat/completions  with max_tokens, stop, and a timeout
print("use an inference engine for concurrent serving")
```
::

Keep `generate()` in tests that compare token IDs against the engine on a fixed prompt. Divergence there is a serve bug, not a reason to ship the notebook loop.

## Health Checks and Warmup

A process that has loaded weights is not ready. CUDA graphs, kernel autotune, allocator caches, and the first prefill of the max batch all happen on the first real requests. If the load balancer sends traffic at “weights loaded,” the first users pay the compile tax as TTFT.

::code-wrapper{language="python"}
```python
def ready(weights_loaded, warmup_ok, free_kv_blocks, min_blocks):
    return weights_loaded and warmup_ok and free_kv_blocks >= min_blocks

print(ready(True, False, 200, 32))  # False — still warming
print(ready(True, True, 200, 32))   # True
```
::

Warmup should run a representative mix: short chat, long prefill, and a streamed decode. A health check that only returns 200 from `/health` without touching the GPU will mark a wedged worker as live.

Liveness asks “is the process up?” Readiness asks “can this worker take a request within SLO?” Separate the two probes.

## Timeouts, Cancellation, and Streaming

A client that disconnects must free KV blocks. If the server keeps decoding after the socket closes, goodput falls while throughput counters still climb. Set a server-side deadline from TTFT plus `max_tokens * TPOT_budget`, and abort on cancel.

::code-wrapper{language="python"}
```python
def deadline_s(ttft_budget, max_tokens, tpot_budget, slack=0.25):
    return ttft_budget + max_tokens * tpot_budget + slack

print(round(deadline_s(0.5, 256, 0.04), 2))  # 11.49 s
```
::

Stream tokens as they are produced. Buffering the full completion before the first byte makes TTFT equal to end-to-end latency.

## Tips & Tricks

- Measure TTFT at arrival, including queue wait. Engine-internal timers hide overload.
- Report p50/p99 for TTFT and ITL, plus goodput at the stated SLO.
- Cap `max_tokens` per route. An unbounded completion is an unbounded KV lease.
- Warm up before readiness. Keep liveness independent of warmup.
- Route on a prefix hash of the shared system prompt, then fall back on load.
- Re-benchmark after every quant, template, or `max_model_len` change.
- Log request ID, prompt tokens, generated tokens, TTFT, TPOT, and finish reason.

## Edge Cases & Gotchas

- **Chat template tokens** count toward `max_model_len`. A prompt that “fits” as raw text can overflow after the template is applied. See [14 — Tokenization](/llm/14-tokenization).
- **Stop strings vs EOS**. A stop string that never appears lets the model run to `max_tokens` and pin memory.
- **Prefix cache false hit**. Two prompts that share 64 tokens and then diverge must not reuse KV past the shared span.
- **Preemption**. Under memory pressure the engine may swap or recompute a sequence. That shows up as an ITL spike, not as an error.
- **Tokenizer mismatch**. Serving with a different tokenizer than training shifts IDs and can look like a latency issue when it is a quality issue. Debug with [35](/llm/35-debugging-training-and-inference).
- **Mean TPOT**. One stalled token can hide inside a healthy mean. Watch p99 ITL.
- **Health without warmup**. The first request after deploy becomes the benchmark.

## Quick Quiz

What does each snippet print, and what is the serving lesson?

::code-wrapper{language="python"}
```python
print(2048 + 64, 0.38 + 64 * 0.028)
print(4000 + 200 <= 4096)
print(sum([t <= 40 for t in [22, 25, 24, 48, 21]]))
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="bash"}
```bash
2112 2.172
False
4
```
::

1. Total tokens and total seconds. Dividing them gives a mixed prefill/decode rate. Report TTFT and TPOT separately.
2. The request exceeds `max_model_len` and must not be admitted.
3. Four of five decode streams met a 40 ms TPOT bar. Goodput uses the SLO, not the count of finished requests.

</details>

## Key Takeaways

- TTFT is start latency; TPOT/ITL is stream smoothness. Do not collapse them into one tokens/s number.
- Throughput counts finished work. Goodput counts finished work that met the SLO.
- Admit on `max_model_len`, KV capacity, and queue depth before the request runs.
- Larger batches raise occupancy and can break TPOT. Tune from mixed traffic.
- Prefix-aware routing reuses KV for shared prompts. Round-robin discards that reuse.
- Production serving belongs on an engine such as vLLM or SGLang, with warmup, readiness, cancellation, and streaming. Raw `generate()` stays in notebooks and evals.
- Next: measure quality without fooling yourself — [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination).
