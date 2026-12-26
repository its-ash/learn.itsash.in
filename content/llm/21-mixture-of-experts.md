---
title: "21 — Mixture of Experts"
description: "Sparse MoE layers, router softmax and top-k, load-balancing loss, expert collapse, token dropping, expert parallelism, and dense versus MoE inference cost."
section: "Scale"
tags: ["moe", "mixture-of-experts", "router", "load-balancing", "expert-parallelism", "sparse"]
---

# 21 — Mixture of Experts

You replace the dense MLP in each GPT block from [chapter 16](/llm/16-gpt-from-scratch) with eight expert MLPs and a router that sends every token to two of them. Training FLOPs per token stay close to the old dense MLP. Parameter count jumps. After a few thousand steps, two experts receive almost every token, the other six barely move, and eval loss stalls. The layer is sparse on paper. The router has collapsed.

**Practice goal** · Route a batch of token vectors with softmax and top-2, then print the token count per expert.

::request-flow{steps="Hidden token/Router/Selected experts/Weighted sum" actions="Score,Dispatch,Combine" notes="Route each token representation independently. Keep an identity path around the expert sublayer.|Compute a score for each expert and select the top few. Measure concentration across a batch.|With two chosen out of eight, only two expert networks process this token. All eight still need storage.|Combine outputs with router weights. A hot expert can limit throughput even when average load looks low."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

logits = torch.tensor([[2.0, 0.5, -1.0, 0.0],
                       [0.1, 0.1, 0.1, 0.1]])
probs = F.softmax(logits, dim=-1)
vals, idx = probs.topk(2, dim=-1)
print(idx[0].tolist())
print(torch.allclose(probs[1], torch.full((4,), 0.25)))
print(vals[0].sum().item() < 1.0)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `[0, 1]`, then `True`, then `True`. Top-2 on the first row picks experts 0 and 1, the two largest logits. The second row is uniform, so every expert has probability 0.25. The two kept probabilities on row 0 sum to less than 1 because the other two experts still hold mass. Many MoE layers **renormalize** the top-k weights so they sum to 1 before mixing expert outputs.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn
import torch.nn.functional as F

torch.manual_seed(0)
n_tokens, d_model, n_experts, k = 16, 8, 4, 2
x = torch.randn(n_tokens, d_model)
router = nn.Linear(d_model, n_experts, bias=False)

probs = F.softmax(router(x), dim=-1)
topk_w, topk_i = probs.topk(k, dim=-1)
counts = torch.bincount(topk_i.reshape(-1), minlength=n_experts)
print(counts.tolist())
print(int(counts.sum()) == n_tokens * k)
```
::

`counts` has length 4. The entries sum to `16 * 2 = 32` because each token votes for two experts. A healthy router spreads those 32 assignments. A collapsed router puts almost all of them on one or two experts.

</details>

## Dense MLP versus Sparse MoE

A dense transformer MLP applies the **same** two (or three) matrices to every token. Every parameter in that MLP is active on every token.

A Mixture-of-Experts layer keeps `E` copies of that MLP, the **experts**. A **router** reads the token vector and selects `k` experts, usually `k = 1` or `k = 2`. The token's MLP output is the weighted sum of those `k` expert outputs. The other `E - k` experts do no work for that token.

::code-wrapper{language="python"}
```python
# dense: y = MLP(x)                         # all MLP params active
# MoE:   y = sum_{i in TopK} w_i * Expert_i(x)
print("dense activates every MLP parameter; MoE activates k experts")
```
::

Total parameters grow with `E`. FLOPs per token grow with `k`, plus a cheap router. That is the point of **sparse** MoE: capacity (parameters) and compute (active FLOPs) decouple. [Chapter 20](/llm/20-scaling-laws-and-compute-budgets) warned that dense `C ≈ 6ND` needs the **active** parameter count for an MoE, plus routing overhead.

::code-wrapper{language="python"}
```python
def moe_active_params(d_model, d_ff, n_experts, k, n_layers):
    # SwiGLU-style expert: three matrices, each d_model * d_ff.
    expert = 3 * d_model * d_ff
    router = d_model * n_experts
    per_layer_total = n_experts * expert + router
    per_layer_active = k * expert + router
    return n_layers * per_layer_total, n_layers * per_layer_active

total, active = moe_active_params(768, 3072, n_experts=8, k=2, n_layers=12)
print(total, active, round(total / active, 2))
```
::

Attention stays dense in the classic MoE transformer: every token still attends, and every attention parameter is active. Sparsity sits in the MLP (or FFN) sublayer unless you also sparsify attention.

## Router Softmax and Top-k

The router is usually a linear map from `d_model` to `E` logits, then a softmax over experts. Top-k keeps the `k` largest probabilities. Switch Transformer (Fedus, Zoph, Shazeer) popularized `k = 1`. GShard and many later LLMs use `k = 2`.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn
import torch.nn.functional as F

class TopKRouter(nn.Module):
    def __init__(self, d_model, n_experts, k=2):
        super().__init__()
        self.proj = nn.Linear(d_model, n_experts, bias=False)
        self.k = k

    def forward(self, x):
        # x: [tokens, d_model]
        logits = self.proj(x)
        probs = F.softmax(logits, dim=-1)
        weights, indices = probs.topk(self.k, dim=-1)
        weights = weights / weights.sum(dim=-1, keepdim=True)  # renormalize
        return weights, indices, probs

x = torch.randn(5, 16)
w, i, p = TopKRouter(16, n_experts=4, k=2)(x)
print(w.shape, i.shape)          # [5, 2] [5, 2]
print(torch.allclose(w.sum(-1), torch.ones(5)))
```
::

**Tricky**: top-k is discrete. The index path does not carry a gradient through `topk`. Gradients flow through the kept **weights**, and through the expert outputs. Some routers add noise to logits during training (Shazeer et al., "Outrageously Large Neural Networks") so exploration does not freeze on the initial winners. At eval, turn the noise off.

A second trap: softmax over experts is **per token**. It does not know about batch load. A token can put 0.9 on expert 0 even when expert 0 is already full. Capacity and load balancing exist because the per-token softmax is greedy.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

# Two tokens, both prefer expert 0. Softmax will not "share" them.
logits = torch.tensor([[4.0, 0.0, 0.0],
                       [3.5, 0.2, 0.1]])
probs = F.softmax(logits, dim=-1)
print(probs.argmax(dim=-1).tolist())  # [0, 0]
```
::

## Combining Expert Outputs

After routing, gather the tokens assigned to each expert, run that expert as a batched MLP, then scatter the outputs back and mix with the router weights.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn
import torch.nn.functional as F

class Expert(nn.Module):
    def __init__(self, d):
        super().__init__()
        self.w1 = nn.Linear(d, 4 * d, bias=False)
        self.w2 = nn.Linear(4 * d, d, bias=False)

    def forward(self, x):
        return self.w2(F.gelu(self.w1(x)))

def moe_forward(x, router, experts, k=2):
    weights, indices, probs = router(x)
    out = torch.zeros_like(x)
    for slot in range(k):
        idx = indices[:, slot]
        w = weights[:, slot].unsqueeze(-1)
        for e, expert in enumerate(experts):
            mask = idx == e
            if mask.any():
                out[mask] += w[mask] * expert(x[mask])
    return out, probs, indices

d, E = 8, 4
router = TopKRouter(d, E, k=2)  # class from the router snippet above
experts = nn.ModuleList(Expert(d) for _ in range(E))
y, probs, indices = moe_forward(torch.randn(10, d), router, experts)
print(y.shape)
```
::

The Python loop over experts is the teaching version. Production kernels pack tokens per expert and run one grouped matmul. The math is the same: each token's output is a convex combination of `k` expert vectors.

## Load-Balancing Loss

If the training loss can ignore unused experts, gradient descent will. Tokens that already like expert 0 make expert 0 better, which attracts more tokens. That feedback is **expert collapse**.

A load-balancing auxiliary loss pushes the router toward even use. Switch Transformer uses a simple form. Let `f_i` be the fraction of tokens whose **top-1** expert is `i`. Let `P_i` be the mean router probability assigned to expert `i`. The auxiliary loss is proportional to `E * sum_i f_i * P_i`. It is small when both the hard assignments and the probability mass are uniform.

::code-wrapper{language="python"}
```python
import torch

def switch_load_balance(probs, top1_index, n_experts):
    # probs: [tokens, E], top1_index: [tokens]
    tokens = probs.size(0)
    f = torch.bincount(top1_index, minlength=n_experts).float() / tokens
    P = probs.mean(dim=0)
    return n_experts * torch.sum(f * P)

# Uniform: f_i = 1/E, P_i = 1/E, loss = 1.
E = 4
probs = torch.full((8, E), 1.0 / E)
top1 = torch.arange(8) % E
print(float(switch_load_balance(probs, top1, E)))

# Collapsed: every token picks expert 0, and P is peaked on 0.
probs_c = torch.tensor([[0.97, 0.01, 0.01, 0.01]]).repeat(8, 1)
top1_c = torch.zeros(8, dtype=torch.long)
print(float(switch_load_balance(probs_c, top1_c, E)))
```
::

The uniform case prints `1.0`. The collapsed case prints a larger value, near `E * 1.0 * 0.97`. Add `alpha * aux` to the language-model loss. `alpha` is a small coefficient; if it is too large, the router ignores the token and only tries to be uniform. If it is too small, collapse wins.

**Tricky**: `f_i` uses hard assignments, so it has no gradient. `P_i` carries the gradient into the router. The product still trains the router because raising `P_i` on an already overloaded expert increases the auxiliary loss.

Log `f` every few steps. A load-balance loss that looks fine while one expert's `f_i` is near 1 is a bug in the metric, usually from measuring only `P` or only a single micro-batch.

## Expert Collapse

Collapse has several faces:

- **Hard collapse**: one expert receives almost all top-k assignments.
- **Soft collapse**: probabilities stay peaky even when hard counts look even, so `k-1` of the selected experts contribute near-zero weight.
- **Dead expert**: an expert receives so few tokens that its weights stop moving, then the router learns never to send tokens there.

::code-wrapper{language="python"}
```python
import torch

def expert_load(indices, n_experts):
    counts = torch.bincount(indices.reshape(-1), minlength=n_experts)
    frac = counts.float() / counts.sum()
    return counts.tolist(), float(frac.max())

# 12 tokens, top-2. Healthy-ish vs collapsed.
healthy = torch.tensor([[0, 1], [1, 2], [2, 3], [3, 0],
                        [0, 2], [1, 3], [2, 0], [3, 1],
                        [0, 3], [1, 0], [2, 1], [3, 2]])
collapsed = torch.tensor([[0, 1]] * 12)
print(expert_load(healthy, 4))
print(expert_load(collapsed, 4))
```
::

Fixes that actually get used: auxiliary load-balance loss, router noise, capacity limits, and sometimes a separate router learning rate. Initializing the router near zero keeps the first softmax close to uniform, which gives every expert a chance to receive tokens.

## Token Dropping and Capacity

Even with a balancing loss, a step can overload one expert. **Capacity** caps how many tokens expert `i` may accept in this batch:

::code-wrapper{language="python"}
```python
def expert_capacity(tokens, k, n_experts, capacity_factor=1.25):
    return capacity_factor * (tokens * k / n_experts)

print(expert_capacity(tokens=1024, k=2, n_experts=8))
```
::

`capacity_factor` slightly above 1 leaves slack. Tokens that arrive after the expert is full are **dropped**: the MoE sublayer returns the residual stream unchanged for that token (or a learned default). Dropping saves compute and communication. It also means those tokens skip the MLP update on that layer.

::code-wrapper{language="python"}
```python
import torch

def apply_capacity(indices, n_experts, capacity):
    # indices: [tokens, k] — keep a slot if the expert still has room.
    tokens, k = indices.shape
    kept = torch.zeros_like(indices, dtype=torch.bool)
    load = torch.zeros(n_experts, dtype=torch.long)
    dropped = 0
    for t in range(tokens):
        for s in range(k):
            e = int(indices[t, s])
            if load[e] < capacity:
                kept[t, s] = True
                load[e] += 1
            else:
                dropped += 1
    return kept, load.tolist(), dropped

idx = torch.tensor([[0, 1], [0, 2], [0, 3], [0, 1]])
print(apply_capacity(idx, n_experts=4, capacity=2))
```
::

Expert 0 is requested four times and accepts two. Later tokens lose that slot. Order of tokens then affects who gets dropped. Shuffle or use a deterministic priority if you need reproducibility. At eval, dropping changes outputs for the same prompt under a different batch composition. Many inference stacks raise capacity or disable dropping so a token's output depends on the token, not on its neighbors in the batch.

## Expert Parallelism

Experts are independent MLPs. **Expert parallelism** places different experts on different devices. After routing, tokens travel to the device that owns the chosen expert (**all-to-all**), the expert runs, and the outputs travel back (**all-to-all** again). Attention and the residual stream usually stay on the original data-parallel rank.

::code-wrapper{language="python"}
```python
pipeline = [
    "tokens on each GPU",
    "router (local)",
    "all-to-all dispatch to expert owners",
    "expert MLP",
    "all-to-all combine back",
    "weighted sum + residual",
]
print(" -> ".join(pipeline))
```
::

The communication volume scales with tokens, `k`, and `d_model`. A collapsed router makes one device hot and leaves others idle. Load balance is a systems requirement.

::code-wrapper{language="python"}
```python
# Toy partition: 8 experts, 4 ranks, 2 experts per rank.
def owner(expert_id, n_experts=8, n_ranks=4):
    per = n_experts // n_ranks
    return expert_id // per

assignments = [0, 1, 2, 7, 7, 3]
print([owner(e) for e in assignments])
# Rank 0 owns experts 0-1, rank 3 owns experts 6-7.
```
::

Keep expert ids stable across save and load. A checkpoint that stores `experts.3.w1.weight` must land on the rank that owns expert 3, or you silently swap specialists.

## Dense versus MoE Inference Cost

Training FLOPs for an MoE layer follow **active** experts. Inference cost is less tidy.

**Memory.** All experts must be resident, or paged in, unless you accept a stall on a miss. An 8-expert layer stores about 8× the MLP weights. KV cache and attention weights stay the same order as a dense model of the same width. Serving memory often looks like the **total** parameter count.

**Compute.** Each token still runs only `k` experts. Decode, which is often memory-bound, may spend its time loading expert weights that a dense model of active size would not need. Batching helps when many tokens hit the same expert. A batch of 1 with `k = 2` still touches two expert MLPs and pays routing overhead.

**Latency.** All-to-all on a multi-GPU serve path adds tail latency. A single-GPU serve path pays capacity in RAM.

::code-wrapper{language="python"}
```python
def inference_bytes(n_total_params, n_active_params, dtype_bytes=2):
    return {
        "weight_bytes_resident": n_total_params * dtype_bytes,
        "weight_bytes_touched_per_token": n_active_params * dtype_bytes,
    }

# Same active MLP size, MoE stores more.
print(inference_bytes(n_total_params=8_000_000_000, n_active_params=2_000_000_000))
print(inference_bytes(n_total_params=2_000_000_000, n_active_params=2_000_000_000))
```
::

Compare an MoE to a dense model at **equal active FLOPs** when you talk about quality per training compute, and at **equal resident memory** when you talk about serving. Mixing those two comparisons is how MoE marketing slides go wrong.

Fine-tuning an MoE, including [LoRA](/llm/25-lora-qlora-and-peft), must decide whether adapters sit on every expert, on attention only, or on the router. Router drift after SFT can recreate collapse on the new data mix.

## Tips & Tricks

- Start with `k = 2`, a near-zero router init, and a small load-balance coefficient. Log per-expert token fractions every step at first.
- Renormalize top-k weights before mixing, and record whether your checkpoint expects that.
- Measure collapse with **hard** counts and with mean router probabilities. Either one alone can hide a failure.
- Set `capacity_factor` explicitly. Write down whether eval drops tokens.
- Count **active** parameters for FLOPs and **total** parameters for memory.
- Keep expert-parallel rank maps in the checkpoint metadata.
- Turn router noise off at eval. Leaving it on makes greedy decoding noisy for a reason unrelated to [sampling](/llm/28-decoding-and-sampling).
- After any data-mix change, replot expert load. A router trained on pretraining mix can collapse on a narrow SFT mix.

## Edge Cases & Gotchas

- **`k > E`** — `topk` raises or returns a padded mess. Validate `1 <= k <= E` at construction.
- **Empty expert batch** — an expert that received zero tokens still needs a defined backward. Skip the matmul, and make sure unused parameters still appear in the optimizer if you use distributed wrappers that expect them.
- **Token drop at eval** — the same prompt in two batch sizes can yield different logits. Disable dropping for deterministic eval.
- **Auxiliary loss on padding** — pad tokens routed as if they were real will distort `f_i`. Mask pads out of the router stats.
- **Load balance versus sequence packing** — a packed batch of one domain can overload the experts that specialized on that domain. That is specialization. Collapse is when specialization becomes a single expert for everything.
- **`E` not divisible by expert-parallel size** — the last rank owns a different expert count. Capacity math that assumes equal shards then mis-counts.
- **Dense `6ND` on total `N`** — overstates MoE training FLOPs. [Chapter 20](/llm/20-scaling-laws-and-compute-budgets) needs the active count.
- **Saving only active experts** — inference still needs the cold experts. A "sparse" checkpoint that dropped unused experts is a different model.

## Quick Quiz

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

logits = torch.tensor([[0.0, 3.0, 1.0]])
probs = F.softmax(logits, dim=-1)
vals, idx = probs.topk(2, dim=-1)
print(idx.tolist())
print((vals / vals.sum()).shape)

# Q3: every token's top-1 expert is 0, E = 8. What is f_0?
# Q4: MoE with E = 8, k = 2. Training FLOPs follow which parameter count?
```
::

<details>
<summary>Answer</summary>

1. `[[1, 2]]` — expert 1 has the largest logit, expert 2 the second.
2. `torch.Size([1, 2])` — renormalized top-2 weights, one pair per token.
3. `f_0 = 1.0`. Every token assigned its first choice to expert 0. The Switch-style load-balance term grows because both `f_0` and `P_0` are large.
4. **Active** parameters, roughly the `k = 2` experts plus the router and the dense attention stack. Total parameters, including the six idle experts, drive memory.

</details>

## Key Takeaways

- Sparse MoE replaces one dense MLP with `E` experts and a router that activates `k` of them per token.
- The router softmax is per token. Top-k selection is discrete; gradients flow through the kept weights.
- Without a load-balancing loss, routers collapse onto a few experts and the extra parameters go unused.
- Capacity limits drop overflow tokens. Dropping changes compute and can change eval outputs across batch shapes.
- Expert parallelism shards experts across devices and pays all-to-all dispatch and combine.
- MoE training FLOPs follow active parameters. MoE inference memory follows total parameters.
- Log expert load whenever the data mix, capacity, or router hyperparameters change.
- Next: [chapter 22](/llm/22-long-context-and-efficient-attention) attacks the other scaling wall, sequence length.
