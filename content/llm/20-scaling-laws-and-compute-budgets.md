---
title: "20 — Scaling Laws and Compute Budgets"
description: "Kaplan versus Chinchilla, the C ≈ 6ND compute rule, tokens per parameter, undertrained large models, and small-run extrapolation traps."
section: "Scale"
tags: ["scaling-laws", "chinchilla", "kaplan", "compute", "tokens-per-parameter", "budget"]
---

# 20 — Scaling Laws and Compute Budgets

You have a fixed GPU week and a GPT trainer that already runs in bf16 from [chapter 19](/llm/19-mixed-precision-accumulation-checkpointing). One plan trains a wide model on a small corpus until the week ends. Another plan trains a narrower model on more tokens. Both plans spend the same wall clock. They do not produce the same loss. Scaling laws are the empirical maps that tell you which plan the published evidence favors, and where those maps stop being trustworthy.

**Practice goal** · Given a parameter count `N` and a token count `D`, estimate training FLOPs with `C ≈ 6ND` and compare two allocations of the same `C`.

::request-flow{steps="Compute budget/Parameter count/Token budget/Training plan" actions="Choose,Estimate,Schedule" notes="Fix the total useful floating-point operations you can afford. Measure achieved hardware throughput on the actual workload.|Choose a dense parameter count. A first estimate for training cost is six operations per parameter per token.|With six trillion operations and one million parameters the rough allowance is one million tokens.|Compare several sizes at similar compute using validation loss. Recheck attention cost at longer sequence lengths."}
::

**Design experiment** · Double the context while keeping width and depth fixed. Watch the cache grow while the weight count stays constant. Reset the context, then double the width and compare the two costs.

::model-lab
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
def flops(n_params, n_tokens):
    return 6 * n_params * n_tokens

print(flops(1_000_000, 20_000_000) == flops(2_000_000, 10_000_000))
print(20_000_000 / 1_000_000)
print(10_000_000 / 2_000_000)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True`, then `20.0`, then `5.0`. Under `C ≈ 6ND`, both runs cost the same compute. The first run sees 20 tokens per parameter. The second sees 5. Same FLOPs, different data-to-parameter ratios. Chinchilla-style advice treats those two points as different quality, even at equal `C`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
def flops(n_params, n_tokens):
    return 6.0 * n_params * n_tokens

def tokens_per_param(n_params, n_tokens):
    return n_tokens / n_params

# Same budget C. Split A: more parameters, fewer tokens.
# Split B: fewer parameters, more tokens.
C = 6.0 * 1e8 * 2e9          # example budget, not a recommended size
n_a, d_a = 2e8, C / (6.0 * 2e8)
n_b, d_b = 5e7, C / (6.0 * 5e7)

print(round(flops(n_a, d_a) / C, 6), round(flops(n_b, d_b) / C, 6))
print(tokens_per_param(n_a, d_a), tokens_per_param(n_b, d_b))
print(d_b / d_a)  # B trains on 4x the tokens of A
```
::

Both splits consume `C`. Split A sees 10 tokens per parameter. Split B sees 40. A compute-optimal reading in the Chinchilla family prefers moving tokens and parameters together, near the published ~20 tokens-per-parameter rule of thumb, rather than spending the budget on width alone.

</details>

## What a Scaling Law Claims

A scaling law is a fitted curve: held-out loss as a function of parameter count `N`, dataset size `D`, and training compute `C`. The claim is empirical. Loss falls smoothly as those quantities grow, over the range the authors actually trained.

Two papers set the vocabulary used in almost every later budget discussion.

**Kaplan et al., "Scaling Laws for Neural Language Models" (2020)** trained a family of decoder-only transformers and fit power laws. In that study, loss improved smoothly with `N`, `D`, and `C`. Their compute-optimal allocation put a large share of extra compute into **larger models**, with dataset size growing more slowly.

**Hoffmann et al., "Training Compute-Optimal Large Language Models" (2022)**, the Chinchilla paper, revisited the same question with a different experimental design. They trained many more models, including smaller models on more tokens, and concluded that compute-optimal training scales **model size and token count together**. The widely repeated rule of thumb from that work is about **20 tokens per parameter**. Treat 20 as a published rule of thumb from Chinchilla, measured on their data, tokenizer, and architecture. It is a planning prior.

::code-wrapper{language="python"}
```python
# Planning arithmetic only. 20 is the Chinchilla rule of thumb, not a law of nature.
def chinchilla_tokens(n_params, tokens_per_param=20):
    return n_params * tokens_per_param

for n in (1e8, 1e9, 7e9):
    d = chinchilla_tokens(n)
    print(f"N={n:.0e}  D≈{d:.0e}  C≈{6*n*d:.2e} FLOPs")
```
::

Kaplan and Chinchilla can both be "right" on their own grids and still disagree on the slope of `D` versus `N`. When you cite a scaling law, name the paper, the architecture family, and the loss they measured. A curve fit on next-token loss does not automatically rank models on a downstream task. See [chapter 32](/llm/32-evaluation-benchmarks-and-contamination) before you treat a loss delta as a product win.

## Compute: `C ≈ 6ND`

For a dense decoder-only transformer, a standard training-cost approximation is:

::code-wrapper{language="python"}
```python
def train_flops_approx(n_params, n_tokens):
    return 6 * n_params * n_tokens  # C ≈ 6 N D

print(train_flops_approx(1_000_000, 20_000_000))
```
::

`N` is the parameter count. `D` is the number of training tokens. `C` is FLOPs. The factor 6 is a rule of thumb: about 2 FLOPs per parameter per token for the forward matmuls, and about twice that for backward, totaling about 6. Attention adds a term that grows with sequence length. For short-to-moderate context the `6ND` term dominates. For long context, read [chapter 22](/llm/22-long-context-and-efficient-attention) and add the attention cost explicitly.

::code-wrapper{language="python"}
```python
def train_flops(n_params, n_tokens, seq_len=None, n_layers=None, d_model=None):
    dense = 6.0 * n_params * n_tokens
    if seq_len is None:
        return dense
    # Extra attention FLOPs scale roughly with layers * tokens * seq_len * d_model.
    # The constant depends on the exact accounting; keep it labeled as approximate.
    attn = 12.0 * n_layers * n_tokens * seq_len * d_model
    return dense, attn

print(train_flops(1.24e8, 3e9))
dense, attn = train_flops(1.24e8, 3e9, seq_len=1024, n_layers=12, d_model=768)
print(dense, attn, attn / dense)
```
::

**Tricky**: `N` in `6ND` is usually the **non-embedding** parameter count in the original scaling-law papers, or the full count in looser engineering estimates. Embedding tables can be a large fraction of a small model and a small fraction of a large one. Pick one definition, write it in the run log, and keep it fixed when you compare runs.

Also convert FLOPs to GPU-hours only with a measured utilization:

::code-wrapper{language="python"}
```python
def gpu_hours(flops, peak_flops_per_gpu, mfu, n_gpus):
    # mfu = model FLOPs utilization, a measured fraction, often well below 1.
    achieved = peak_flops_per_gpu * mfu * n_gpus
    return flops / achieved / 3600.0

C = 6 * 1e8 * 2e9
print(gpu_hours(C, peak_flops_per_gpu=3e14, mfu=0.4, n_gpus=8))
```
::

Peak FLOPs come from the vendor sheet. MFU comes from **your** profiler. A budget that assumes MFU = 1 is a fantasy schedule.

## Tokens per Parameter

Tokens per parameter, `D / N`, is the ratio Chinchilla made famous. Under the ~20 tokens/param rule of thumb:

- A model trained far **below** 20 tokens/param is **undertrained** relative to that compute-optimal point: more tokens would have bought more loss reduction than extra parameters, at the same `C`.
- A model trained far **above** 20 tokens/param is **overtrained** relative to that point: extra tokens still help, and a larger model at the same `C` might have been the compute-optimal choice. Overtraining can still be the right product choice when inference cost matters.

::code-wrapper{language="python"}
```python
runs = [
    ("undertrained", 1_000_000_000, 5_000_000_000),
    ("chinchilla-rt", 1_000_000_000, 20_000_000_000),
    ("overtrained",    250_000_000, 20_000_000_000),
]
for name, n, d in runs:
    print(f"{name:14}  D/N={d/n:5.1f}  C≈{6*n*d:.2e}")
```
::

The first two rows share `N` and differ in `D`. The last two share `D` and differ in `N`. Always state whether you held `C`, `D`, or `N` fixed. Most arguments about "bigger versus longer" collapse because the speaker changed two variables.

## Undertrained Large Models

GPT-3-style training used very large `N` and a token count that, by the later Chinchilla rule of thumb, sat well below ~20 tokens per parameter. Those models worked. They were also expensive to train per unit of loss compared with a Chinchilla-style allocation of the same compute.

The product reason to keep a large undertrained model is **inference**. A larger model costs more to serve than a smaller one, every request, for the life of the deployment. A smaller model trained on more tokens can match or beat a larger model on some losses, and still lose on tasks that need the larger model's capacity. Scaling laws speak to pretraining loss. They do not retire latency, memory, or [decoding](/llm/28-decoding-and-sampling) cost.

::code-wrapper{language="python"}
```python
def describe(n, d):
    return {
        "N": n,
        "D": d,
        "D_over_N": d / n,
        "C": 6 * n * d,
        "vs_20": (d / n) / 20.0,  # 1.0 means on the Chinchilla rule of thumb
    }

# Illustrative ratios only. These are not claims about a specific public checkpoint.
print(describe(1e9, 2e9))        # D/N = 2 — far below 20
print(describe(1e9, 20e9))       # D/N = 20 — on the rule of thumb
print(describe(1e9, 200e9))      # D/N = 200 — far above 20
```
::

Label public-model token counts as reported figures from the model card, and expect missing data. Many cards omit tokenizer, exact `D`, or whether `D` counts unique tokens or tokens with repeats.

## What the Curves Do Not Say

Scaling laws are smooth **inside the fitted range**. Several caveats belong in the same notebook as the FLOP estimate.

**Data quality is not `D`.** Two corpora with the same token count can produce different losses. Dedup, contamination, and domain mix move the intercept. [Chapter 32](/llm/32-evaluation-benchmarks-and-contamination) covers leakage that makes a scaled model look better than it is.

**Tokenizer changes `D`.** A tokenizer that emits more tokens per document inflates `D` without adding information. Compare tokens-per-parameter only with a fixed tokenizer, or convert to bytes.

**Architecture changes the constant.** Mixture-of-experts models, from [chapter 21](/llm/21-mixture-of-experts), have a large total `N` and a smaller active `N` per token. Plugging total `N` into `6ND` overstates FLOPs. Plugging active `N` into a dense scaling law ignores routing and memory.

**Loss is not the product metric.** A lower pretraining loss can coexist with worse instruction following after [supervised fine-tuning](/llm/24-supervised-fine-tuning-and-chat-templates). Fit the curve on the metric you will ship, or keep the pretraining curve labeled as pretraining.

**The fit range ends.** A power law fit from 10M to 1B parameters does not license a claim at 100B. Authors extrapolate; you should still mark the extrapolation.

::code-wrapper{language="python"}
```python
import math

# Toy power law L(N) = a * N ** (-alpha). Coefficients here are invented for the demo.
def loss_hat(n, a=4.0, alpha=0.07):
    return a * (n ** (-alpha))

for n in (1e6, 1e7, 1e8, 1e9):
    print(f"N={n:.0e}  L_hat={loss_hat(n):.3f}")

# A 0.01 drop at 1e8 is a different absolute change than a 0.01 drop at 1e6.
print(loss_hat(1e8) - loss_hat(2e8))
```
::

The coefficients in that snippet are **invented** so you can see the shape. Do not paste them into a real budget. Fit `a` and `alpha` on your own runs, or quote a published fit with the paper name attached.

## Small-Run Extrapolation Traps

The most expensive planning error is a clean plot from tiny runs.

**Trap 1: too few points.** Three model sizes can fit a line in log-log space. The slope's uncertainty is large. A 2× error in the slope becomes a huge error after two orders of magnitude in `N`.

**Trap 2: changing more than `N`.** If larger models also used a different learning rate, batch size, or context length, the curve mixes optimization with scale. Hold the recipe from [chapter 18](/llm/18-optimizers-schedules-and-dynamics) as fixed as you can, including warmup as a fraction of steps.

**Trap 3: incomplete training.** A large model stopped at the same step count as a small model has seen the same `D` and a smaller `D/N`. You measured undertraining.

**Trap 4: eval noise.** Tiny models on tiny eval sets bounce. A non-monotonic point is often variance. Repeat seeds before you declare a broken scaling law.

**Trap 5: transferring Chinchilla's 20 across a new setup.** A different tokenizer, a code-heavy mix, or heavy sequence packing can move the compute-optimal ratio. Re-estimate on a small grid: a few `N`, a few `D/N`, same `C` where possible.

::code-wrapper{language="python"}
```python
# A 3-point "fit" that looks decisive and is not.
# Invented losses for illustration.
points = [(1e6, 3.40), (2e6, 3.28), (4e6, 3.19)]

def slope(p, q):
    (n1, l1), (n2, l2) = p, q
    # log-log slope of loss vs N, using natural logs
    import math
    return (math.log(l2) - math.log(l1)) / (math.log(n2) - math.log(n1))

print(slope(points[0], points[1]))
print(slope(points[1], points[2]))
print(slope(points[0], points[2]))
# Three slopes. Extrapolating any one of them to N=1e9 is a guess with a plot.
```
::

A practical small grid for a fixed compute slice:

1. Pick three `N` that you can train to completion.
2. For each `N`, train at two token ratios, for example near 10 and near 20 tokens/param, labeled as probes around the Chinchilla rule of thumb.
3. Measure the same held-out loss, same tokenizer, same eval set.
4. Only then choose the `N` and `D` for the long run.

## Budget Sheet You Can Defend

Write the budget as a table of named quantities. A reviewer should be able to recompute `C`.

::code-wrapper{language="python"}
```python
budget = {
    "paper_prior": "Hoffmann et al. 2022 Chinchilla; ~20 tokens/param rule of thumb",
    "N_def": "non-embedding parameters",
    "N": 120_000_000,
    "tokens_per_param": 20,
    "D": 120_000_000 * 20,
    "seq_len": 1024,
    "C_approx": 6 * 120_000_000 * (120_000_000 * 20),
    "dtype": "bf16",
    "notes": "C ≈ 6ND ignores attention; add a long-context term if seq_len grows",
}
for k, v in budget.items():
    print(f"{k}: {v}")
```
::

If the long run cannot reach that `D`, write the shortfall as `D/N` and call the model undertrained relative to the prior. That sentence is more useful than a silent hope that width will compensate.

## Tips & Tricks

- Write `C ≈ 6ND` with the definition of `N` beside it. Recompute when the tokenizer or context length changes.
- Quote **Kaplan et al. 2020** and **Hoffmann et al. 2022** by name. Their compute-optimal slopes differ.
- Treat **~20 tokens per parameter** as the Chinchilla rule of thumb. Re-check it on your data.
- Hold `C`, `D`, or `N` fixed on purpose, and say which one you held.
- Convert FLOPs to hours with **measured** MFU. Vendor peak FLOPs are an upper bound.
- For MoE, separate total parameters from active parameters before you reuse a dense formula.
- Keep a held-out loss curve and a downstream metric. Scaling laws on pretraining loss do not rank chat quality by themselves.
- When a small grid disagrees with a famous curve, trust the grid on your stack and keep the famous curve as a prior.

## Edge Cases & Gotchas

- **Repeated tokens** — training 3 epochs on a small corpus makes `D` count repeats. Scaling-law papers usually discuss unique or near-unique tokens. Repeats help less than fresh tokens.
- **Packed sequences** — `D` should count tokens that contribute to the loss. Padding tokens inflate throughput logs and should stay out of `D`.
- **Embedding-heavy small models** — `6ND` with full `N` overstates matmul work when the embedding table is a large share of `N`.
- **Sequence length change** — doubling context at fixed token count changes attention FLOPs and the number of optimizer steps. The `6ND` term stays similar; wall clock does not.
- **Loss spike recovery** — a run that spent a day recovering from a spike consumed compute that never appears in `6ND`. Log wasted steps.
- **Eval contamination** — a scaled model that memorized the test set sits below the true curve. Check [chapter 32](/llm/32-evaluation-benchmarks-and-contamination).
- **Inference-optimal vs train-optimal** — Chinchilla answers "best loss for this training `C`." A serving fleet may prefer a smaller model trained past 20 tokens/param.
- **Copying a paper's `N`** — parameter counts in papers sometimes exclude embeddings, sometimes include them, and sometimes count a MoE total. Read the definition before you compare.

## Quick Quiz

Answer each item. Use `C ≈ 6ND`. Treat 20 tokens/param as the Chinchilla rule of thumb.

::code-wrapper{language="python"}
```python
# Q1: N = 5e8, D = 1e10. What is C, and what is D/N?
# Q2: You double N and keep D fixed. What happens to C and to D/N?
# Q3: Two runs share C. Run A has D/N = 5. Run B has D/N = 20.
#     Which run is undertrained relative to the Chinchilla rule of thumb?
# Q4: A 3-point loss plot from N=1e6 to 4e6 is extrapolated to N=1e9.
#     Name the main risk.
```
::

<details>
<summary>Answer</summary>

1. `C ≈ 6 * 5e8 * 1e10 = 3e19` FLOPs. `D/N = 1e10 / 5e8 = 20`, on the Chinchilla rule of thumb.
2. `C` doubles because `C` is linear in `N`. `D/N` halves. The larger model is less trained per parameter.
3. Run A, with `D/N = 5`, is undertrained relative to ~20. Run B sits on the rule of thumb. Equal `C` does not make them equal allocations.
4. The fit range is tiny. Slope error grows quickly under extrapolation. Optimization, data, and eval noise at small `N` need not match the 1e9 regime. Kaplan and Chinchilla themselves trained families far larger than this toy grid.

</details>

## Key Takeaways

- Scaling laws are empirical curves of loss versus `N`, `D`, and `C`, valid inside the range that was actually trained.
- Kaplan et al. 2020 and Hoffmann et al. 2022 (Chinchilla) disagree on how compute-optimal `D` grows with `N`. Name the paper when you cite a slope.
- Use `C ≈ 6ND` as a dense-transformer training-cost rule of thumb, and state how you counted `N`.
- The Chinchilla rule of thumb is about 20 tokens per parameter. Label it as that rule of thumb.
- A large model with a small `D/N` can work and still be undertrained for its compute. Inference cost can still justify a different allocation.
- Data quality, tokenizer, architecture, and metric choice move the curve. MoE totals do not plug into dense `6ND` unchanged.
- Small-run plots with three points, mixed recipes, or unfinished training do not support a 100× extrapolation.
- Next: [chapter 21](/llm/21-mixture-of-experts) changes what `N` means once only a few experts fire per token.
