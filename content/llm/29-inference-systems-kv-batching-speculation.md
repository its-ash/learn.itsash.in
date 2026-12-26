---
title: "29 — Inference Systems: KV Cache, Batching, Speculation"
description: "Prefill vs decode, KV memory, continuous batching, prefix cache, speculative decoding, chunked prefill, and paged KV."
section: "Inference"
tags: ["kv-cache", "batching", "speculation", "prefill", "inference"]
---

# 29 — Inference Systems: KV Cache, Batching, Speculation

A 7B server meets its latency SLO at batch size 1 and misses it at batch size 8, even though GPU utilization looks "better." Prefill of long prompts stalls decode of short chats. You add continuous batching, a prefix cache for the shared system prompt, and speculative decoding for greedy traffic. Throughput rises only after you measure prefill and decode as two different machines.

**Practice goal** · Compute KV-cache bytes for a given batch, layers, heads, dim, and sequence length, then show decode bytes grow linearly with generated tokens.

::request-flow{steps="Waiting prompts/Prefill/Decode batch/Released slots" actions="Admit,Cache,Retire" notes="Estimate prompt length and reserve memory for the growing cache. Bound waiting time for short requests.|Process prefix tokens together to create the initial keys and values for every layer.|Advance active sequences one step at a time. Continuous batching can admit new work when another sequence finishes.|Release cache pages on completion or cancellation. A leaked slot reduces future batch capacity."}
::

**Design experiment** · Double the context while keeping width and depth fixed. Watch the cache grow while the weight count stays constant. Reset the context, then double the width and compare the two costs.

::model-lab
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
def kv_bytes(batch, layers, kv_heads, head_dim, seq, bytes_per=2):
    return batch * layers * 2 * kv_heads * head_dim * seq * bytes_per

print(kv_bytes(1, 32, 8, 128, 1024) == 2 * kv_bytes(1, 32, 8, 128, 512))
```
::

<details>
<summary>Check your reasoning</summary>

Prints True. KV memory is linear in sequence length. Doubling context doubles cache. The `2` is keys plus values. This is why long chats OOM even when weights fit.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
def kv_bytes(batch, layers, kv_heads, head_dim, seq, bytes_per=2):
    # 2 = K and V
    return batch * layers * 2 * kv_heads * head_dim * seq * bytes_per

cfg = dict(batch=4, layers=32, kv_heads=8, head_dim=128, bytes_per=2)
prefill = kv_bytes(seq=2048, **cfg)
after_64 = kv_bytes(seq=2048 + 64, **cfg)
print(prefill, after_64, after_64 - prefill)
```
::

After 64 decode steps the cache grew by `kv_bytes(seq=64)`. Decode does not recompute past keys and values; it appends one position per layer per step. Attention math is [11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache).

</details>

## Prefill Is Compute-Bound, Decode Is Bandwidth-Bound

**Prefill** runs the prompt through the transformer once, writing K and V for every prompt token. The matmuls are large (`seq × d` by `d × d`). Arithmetic intensity is high. The GPU is usually **compute-bound**.

**Decode** generates one token at a time. Each step multiplies a `1 × d` activation by the weight matrices and reads the entire KV cache. Weights and cache traffic dominate. The GPU is usually **memory-bandwidth-bound**.

::code-wrapper{language="python"}
```python
def arithmetic_intensity(flops, bytes_moved):
    return flops / bytes_moved

# Toy: one decode step, d=4096, fp16 weights of a 4096x4096 matmul
d = 4096
flops = 2 * d * d                 # multiply-adds
bytes_moved = 2 * d * d * 2       # read W (fp16) + write? ignore write
print(round(arithmetic_intensity(flops, bytes_moved), 3))  # ~0.5 FLOP/byte — bandwidth bound

# Prefill with seq=2048 reuses W across many rows
seq = 2048
flops_p = 2 * seq * d * d
bytes_p = 2 * d * d * 2 + 2 * seq * d * 2
print(round(arithmetic_intensity(flops_p, bytes_p), 1))  # much higher
```
::

**Tricky**: a mixed batch of prefill and decode makes the kernel look busy while decode tokens wait behind a 8k-token prefill. That is why chunked prefill exists.

Sampler choice from [28 — Decoding and Sampling](/llm/28-decoding-and-sampling) does not change this roofline. It changes how many decode steps you run.

## KV Cache Memory Formula

For a decoder with grouped-query attention:

`bytes = B × L × 2 × H_kv × D_head × S × sizeof(dtype)`

- `B` batch (or number of live sequences)
- `L` layers
- `2` keys and values
- `H_kv` key/value heads (equals query heads only in MHA)
- `D_head` head dimension
- `S` cached length
- dtype: fp16/bf16 = 2 bytes, fp8/int8 = 1, int4 = 0.5 plus scales

::code-wrapper{language="python"}
```python
def kv_gb(batch, layers, kv_heads, head_dim, seq, bytes_per=2):
    n = batch * layers * 2 * kv_heads * head_dim * seq * bytes_per
    return n / (1024 ** 3)

print(round(kv_gb(8, 32, 8, 128, 4096), 3))
print(round(kv_gb(8, 32, 32, 128, 4096), 3))  # MHA vs GQA: 4x heads
```
::

Weights for a 7B fp16 model are ~14 GB. A large batch at 4k context can rival that. KV cache quantization is in [30 — Quantization and Compression](/llm/30-quantization-and-compression). Serving SLOs that depend on this memory are in [31 — Serving, SLOs, and Production Inference](/llm/31-serving-slos-and-production-inference).

**Tricky**: some stacks store K and V in head-major layout with padding to max sequence. You pay for `max_S`, not the true length, unless you page the cache.

## Continuous Batching

Static batching waits until every sequence in the batch finishes. Short requests sit idle while the longest one decodes. **Continuous batching** (iteration-level scheduling) inserts a new request into the batch as soon as a slot frees, at decode-step granularity.

::code-wrapper{language="python"}
```python
def static_steps(lengths):
    return max(lengths)  # everyone waits for the longest

def continuous_steps(lengths):
    # ideal: total tokens / slots, ignoring prefill
    return sum(lengths) / len(lengths)

lens = [8, 8, 8, 64]
print(static_steps(lens), continuous_steps(lens))
```
::

The scheduler must:

- Track per-sequence length and finished flags.
- Compact or mask finished rows so they do not consume decode compute.
- Bound the batch by KV memory, not only by a fixed `B`.
- Decide whether a waiting prefill may enter this iteration.

**Tricky**: continuous batching changes which sequences share a kernel. Floating-point reductions can differ from batch-size-1. Greedy outputs usually stay stable; sampled outputs need per-request RNG from chapter 28.

## Prefix Caching

Many requests share a prefix: system prompt, tool schema, few-shot block. **Prefix caching** stores KV for that prefix and skips prefill on a hit. The cache key is the token ids of the prefix (and the model / adapter id).

::code-wrapper{language="python"}
```python
def prefix_hit(cached_ids, request_ids):
    n = min(len(cached_ids), len(request_ids))
    i = 0
    while i < n and cached_ids[i] == request_ids[i]:
        i += 1
    return i  # matched prefix length

system = [1, 10, 11, 12, 2]
req_a = system + [50, 51]
req_b = [1, 10, 99]  # diverges
print(prefix_hit(system, req_a), prefix_hit(system, req_b))
```
::

A one-token difference in the system prompt (an extra space, a changed date) misses the cache and refills everything. Chat templates from [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates) must be byte-stable if you want hits.

LoRA adapters from [25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft) change K and V. Prefix cache entries are per adapter, or you cache only the frozen-base prefix if the adapter is applied after.

## Speculative Decoding and Rejection Sampling

A small **draft** model proposes `k` tokens. The large **target** model scores those `k` positions in one prefill-like forward. Acceptance uses rejection sampling so the output distribution matches the target sampler:

For draft token `x` with draft prob `q(x)` and target prob `p(x)`:

- Accept with probability `min(1, p(x) / q(x))`.
- On reject, sample a correction token from `norm(max(p - q, 0))` and stop the speculative window.

::code-wrapper{language="python"}
```python
import torch

def accept_prob(p, q):
    return torch.minimum(torch.ones_like(p), p / q.clamp_min(1e-12))

def residual_probs(p, q):
    r = torch.clamp(p - q, min=0)
    z = r.sum()
    return r / z if z > 0 else p

p = torch.tensor([0.5, 0.3, 0.2])
q = torch.tensor([0.6, 0.3, 0.1])
print([round(x, 3) for x in accept_prob(p, q).tolist()])
print([round(x, 3) for x in residual_probs(p, q).tolist()])
```
::

If the draft matches the target, acceptance is high and you emit several tokens per target forward. If the draft is a poor match, you pay draft cost and often accept one token — slower than plain decode.

**Tricky**: speculative decoding must use the **same** temperature and filters as the target. Greedy speculation is simpler: accept while draft argmax equals target argmax. That preserves greedy output, not the sampled distribution.

The target still writes KV for accepted tokens. Rejected draft KV is discarded.

## Chunked Prefill

A long prompt prefill can occupy the GPU for tens of milliseconds and spike time-to-first-token for everyone else. **Chunked prefill** splits the prompt into pieces (for example 512 tokens), runs one chunk, then lets decode steps run, then continues the prefill.

::code-wrapper{language="python"}
```python
def chunks(n_tokens, chunk):
    out = []
    i = 0
    while i < n_tokens:
        out.append(min(chunk, n_tokens - i))
        i += chunk
    return out

print(chunks(2000, 512))
print(sum(chunks(2000, 512)) == 2000)
```
::

Each chunk attends to KV already written for earlier chunks. Causal masking still holds. The tradeoff: more kernel launches, slightly lower prefill efficiency, much better decode latency under load.

## Paged KV Idea

A naive cache allocates `max_batch × max_seq` contiguous memory. Most sequences never reach `max_seq`, so memory sits reserved and unused. **Paged KV** splits the cache into fixed-size blocks (pages). A sequence holds a block table, like OS virtual memory. New tokens fill the current page, then allocate another.

::code-wrapper{language="python"}
```python
def pages_needed(seq, page_size=16):
    return (seq + page_size - 1) // page_size

def waste_tokens(seq, page_size=16):
    return pages_needed(seq, page_size) * page_size - seq

print(pages_needed(1), pages_needed(16), pages_needed(17))
print(waste_tokens(17), waste_tokens(16))
```
::

Internal fragmentation is at most `page_size - 1` tokens per sequence. Prefix sharing can point two sequences at the same physical pages for the common prefix (copy-on-write when they diverge).

**Tricky**: attention kernels must gather K/V through the block table. A wrong page size that is not a multiple of the kernel tile tanks throughput even when memory looks fine.

## Tips & Tricks

- Measure prefill tokens/s and decode tokens/s separately. One "tokens/s" number hides the bottleneck.
- Size the max batch from free KV memory after weights, not from a hoped-for `B`.
- Keep system prompts identical across requests if you want prefix hits.
- Use GQA/MQA models when context is long: `H_kv` is in the KV formula.
- Turn speculation on for greedy or low-temperature traffic first; measure acceptance rate.
- Chunk prefill when p99 TTFT spikes under mixed load.
- After changing cache dtype or page size, rerun quality eval — not only latency.

## Edge Cases & Gotchas

- **Sliding window** — cache length caps at `W`. Positions older than `W` must drop; RoPE offsets must match.
- **Beam / parallel samples** — each beam needs its own KV. Memory multiplies.
- **Adapter swap mid-batch** — KV from adapter A is wrong for adapter B. Partition the batch.
- **Prefix cache + timestamps** — injecting the current time into the system prompt destroys hits.
- **Speculation with different tokenizers** — draft and target must share a vocab, or you map tokens and usually lose.
- **CUDA graph capture** — continuous batching changes shapes. Graphs need padding or buckets.
- **OOM on decode** — prefill succeeded; the next 200 tokens allocate more pages. Admission control must reserve decode headroom.

## Quick Quiz

What does each line print?

::code-wrapper{language="python"}
```python
print(2 * 4 * 2 * 8 * 64 * 16 * 2)
print((17 + 16 - 1) // 16)
print(min(1.0, 0.2 / 0.5))
print(len([512, 512, 512, 464]))
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="python"}
```python
print(262144)
print(2)
print(0.4)
print(4)
```
::

1. KV bytes = `B×L×2×H_kv×D×S×2` = `2×4×2×8×64×16×2 = 262144`.
2. 17 tokens need 2 pages of 16.
3. Accept probability `p/q = 0.4`.
4. A 2000-token prompt in 512-token chunks is 4 chunks.

</details>

## Key Takeaways

- Prefill is usually compute-bound. Decode is usually bandwidth-bound. Schedule them as different work.
- KV bytes scale with batch, layers, KV heads, head dim, sequence, and dtype.
- Continuous batching fills slots when short requests finish. Static batching waits for the longest.
- Prefix cache reuses KV for identical token prefixes. One token mismatch misses.
- Speculative decoding accepts draft tokens with `min(1, p/q)` so the target distribution stays intact.
- Chunked prefill protects decode latency. Paged KV stops reserving `max_seq` for every slot.
- Next: shrinking weights and cache in [30 — Quantization and Compression](/llm/30-quantization-and-compression).
