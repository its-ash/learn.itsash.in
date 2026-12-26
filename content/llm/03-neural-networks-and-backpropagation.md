---
title: "03 — Neural Networks and Backpropagation"
description: "Linear layers, ReLU and GELU, computational graphs, the chain rule, vanishing and exploding gradients, and finite-difference checks."
section: "Foundations"
tags: ["neural-networks", "backpropagation", "relu", "gelu", "gradients", "initialization"]
---

# 03 — Neural Networks and Backpropagation

You stack six linear layers with ReLU, train on a tiny next-token set, and the first layer barely moves. The last layer's weights change. Loss falls a little, then stalls. The graph is connected, so autodiff ran. The gradient that reached layer 1 was multiplied by six local Jacobians, several of them near zero. Backpropagation is the chain rule on a graph. If you cannot estimate the size of those local factors, you cannot tell a dead ReLU from a learning-rate bug.

**Practice goal** · Compute the gradient of a 2-layer ReLU net by hand on one scalar example, then match it with a finite-difference check to about `1e-4`.

::request-flow{steps="Input/Hidden units/Loss/Gradients" actions="Project,Predict,Backprop" notes="Feed one example through the network and save the intermediate values needed for differentiation.|Apply a learned linear map and a nonlinear activation. Without the activation, adjacent linear maps collapse into one.|Compare the prediction with the known target. A scalar loss gives the backward pass one starting point.|Follow the chain rule backward. Sum contributions where paths meet before the optimizer changes any weights."}
::

## Quick prediction

What is `dL/dx` after this graph runs, and what is the trap if `x` is negative?

::code-wrapper{language="python"}
```python
x = -0.3
h = max(x, 0.0)     # ReLU
L = (h - 1.0) ** 2
print(h, L)
```
::

<details>
<summary>Check your reasoning</summary>

`h = 0.0`, `L = 1.0`. ReLU's local derivative is 0 for `x < 0`, so `dL/dx = 0`. The loss still depends on the target, but no gradient flows to `x`. A unit stuck in this regime is a dead ReLU. GELU would still pass a small negative gradient.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
x = 0.3
h = max(x, 0.0)
L = (h - 1.0) ** 2
# dL/dh = 2(h-1) = -1.4; dh/dx = 1; dL/dx = -1.4
print(h, L, 2 * (h - 1.0))
```
::

Now `h = 0.3`, `L = 0.49`, and `dL/dx = -1.4`. Same formula, live path. Always ask whether the activation's local slope is zero before you blame the optimizer.

</details>

## Linear Layers

A linear layer is `y = x W^T + b` in PyTorch layout, or `y = x @ W + b` if you store `W` as `(in, out)`. It mixes features. Depth without a nonlinearity collapses: two linear layers are one linear layer.

::code-wrapper{language="python"}
```python
import numpy as np

W1 = np.array([[1.0, 2.0], [0.0, -1.0]])   # (in=2, out=2)
W2 = np.array([[0.5, 0.0], [1.0, 1.0]])
x = np.array([3.0, 4.0])
h = x @ W1
y = h @ W2
print(y)
print(x @ (W1 @ W2))   # same — composition of linears is linear
```
::

Bias is not optional decoration. Without it, every unit is a hyperplane through the origin. A classifier that must fire when all inputs are zero cannot do that with `W` alone.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

lin = nn.Linear(4, 3, bias=True)
print(lin.weight.shape, lin.bias.shape)   # (3, 4) (3,)
print(sum(p.numel() for p in lin.parameters()))  # 3*4 + 3 = 15
```
::

Parameter count for `Linear(in, out)` with bias is `in * out + out`. For a transformer MLP that expands `d → 4d → d`, count both matrices. Chapter [16](/llm/16-gpt-from-scratch) uses this when you budget a tiny GPT.

## ReLU and GELU

ReLU is `max(x, 0)`. Cheap, sparse, and able to kill a unit. GELU is a smooth gate used in many transformers: `x * Φ(x)`, often approximated with `tanh`. It is not zero on the negative side, so gradients survive small negative pre-activations.

::code-wrapper{language="python"}
```python
import numpy as np

def relu(x):
    return np.maximum(x, 0.0)

def gelu(x):
    # tanh approximation used by many implementations
    return 0.5 * x * (1.0 + np.tanh(np.sqrt(2.0 / np.pi) * (x + 0.044715 * x**3)))

xs = np.array([-2.0, -0.5, 0.0, 0.5, 2.0])
print(relu(xs))
print(np.round(gelu(xs), 4))
```
::

Local derivatives:

::code-wrapper{language="python"}
```python
def drelu(x):
    return (x > 0).astype(float)

# At exactly 0, ReLU is not differentiable. Frameworks pick 0 or 1 by convention.
print(drelu(np.array([-0.1, 0.0, 0.1])))
```
::

**Tricky**: a large negative bias can push every pre-activation below zero. Then ReLU outputs zeros, gradients are zero, and the bias never recovers. That is an initialization and learning-rate problem, not a data problem.

GELU's extra compute is irrelevant at course scale. Use ReLU when you want a graph you can differentiate by hand. Use GELU when you match a transformer recipe.

## Computational Graphs

A graph records values and the op that produced them. Forward: compute and store. Backward: walk reverse topological order, multiply local derivatives.

::code-wrapper{language="python"}
```python
# L = (relu(x * w + b) - y)^2
# nodes: x, w, b, u=x*w, z=u+b, h=relu(z), d=h-y, L=d^2
x, w, b, y = 1.5, -2.0, 0.5, 0.0
u = x * w          # -3.0
z = u + b          # -2.5
h = max(z, 0.0)    # 0.0
d = h - y          # 0.0
L = d ** 2         # 0.0
print(L)
```
::

Loss is zero here, but `z` is negative, so ReLU is closed. `dL/dw` is still zero because `dh/dz = 0`, even though `L` happens to be zero. Zero loss does not mean every parameter is at a useful point; it can mean the activation hid the error.

PyTorch builds this graph when tensors require grad:

::code-wrapper{language="python"}
```python
import torch

x = torch.tensor(1.5, requires_grad=True)
w = torch.tensor(-2.0, requires_grad=True)
b = torch.tensor(0.5, requires_grad=True)
h = torch.relu(x * w + b)
L = (h - 0.0) ** 2
L.backward()
print(w.grad, b.grad, x.grad)   # all zero — ReLU closed
```
::

`backward()` accumulates into `.grad`. If you call it twice without zeroing, gradients add. Training loops zero first. See [Training Loops, Loss, and Stability](/llm/04-training-loops-loss-and-stability).

## The Chain Rule, One Path at a Time

If `L` depends on `h` and `h` depends on `z`, then `dL/dz = dL/dh * dh/dz`. If `z` fans out to two consumers, add the incoming gradients. That addition is why residual connections help: they give the gradient a path whose local factor is 1.

Work a live ReLU path by hand.

::code-wrapper{language="python"}
```python
# Same graph, w = 2.0 so z is positive.
x, w, b, y = 1.5, 2.0, 0.5, 0.0
u = x * w                 # 3.0
z = u + b                 # 3.5
h = max(z, 0.0)           # 3.5
L = (h - y) ** 2          # 12.25

dL_dh = 2 * (h - y)       # 7.0
dL_dz = dL_dh * 1.0       # ReLU open
dL_db = dL_dz * 1.0       # 7.0
dL_du = dL_dz * 1.0       # 7.0
dL_dw = dL_du * x         # 10.5
dL_dx = dL_du * w         # 14.0
print(dL_dw, dL_db, dL_dx)
```
::

Check with autodiff:

::code-wrapper{language="python"}
```python
import torch
x = torch.tensor(1.5, requires_grad=True)
w = torch.tensor(2.0, requires_grad=True)
b = torch.tensor(0.5, requires_grad=True)
L = (torch.relu(x * w + b) - 0.0) ** 2
L.backward()
print(float(w.grad), float(b.grad), float(x.grad))  # 10.5 7.0 14.0
```
::

For a vector linear layer `z = x @ W + b`, the gradient w.r.t. `W` is an outer product: `dL/dW = x[:, None] * dL/dz[None, :]` in `(in, out)` layout. You do not need to memorize every layout. You need to know that a linear layer's weight gradient is rank-1 for a single example, and a batch sums those rank-1 terms.

## Softmax Cross-Entropy Gradient

From chapter [02](/llm/02-math-for-language-models): if `p = softmax(z)` and `L = -log p_gold`, then `dL/dz = p - y`. Implement the last step of a language-model backward with that identity. Do not differentiate through a hand-written softmax unless you are testing.

::code-wrapper{language="python"}
```python
import numpy as np

def softmax(z):
    z = z - z.max()
    e = np.exp(z)
    return e / e.sum()

logits = np.array([0.2, -1.0, 2.4, 0.1])
gold = 2
p = softmax(logits)
g = p.copy()
g[gold] -= 1.0
print(g)   # dL/dlogits
```
::

If this vector is wrong, every earlier layer is wrong. Check it before you inspect attention.

## Vanishing and Exploding Gradients

Backprop multiplies local Jacobians along a path. If many factors have magnitude `< 1`, the product shrinks toward zero: early layers learn slowly. If many factors have magnitude `> 1`, the product grows: updates explode, loss becomes `nan`.

::code-wrapper{language="python"}
```python
import numpy as np

def product_of_gains(gain, depth):
    return gain ** depth

print(product_of_gains(0.5, 20))   # ~9.5e-7  — vanished
print(product_of_gains(1.5, 20))   # ~3325    — exploded
print(product_of_gains(1.0, 20))   # 1.0      — knife edge
```
::

Sigmoid and tanh saturate. Their derivatives peak at 0.25 and 1.0 and go to 0 in the tails. Deep stacks of them were historically hard to train. ReLU helps when units stay positive, and fails when they die. Residual connections, normalization, and careful init are the transformer-era answers. Recurrent nets add another multiplier per time step; that is the subject of [Recurrent Networks and BPTT](/llm/07-recurrent-networks-and-bptt).

Exploding gradients are easier to see: `grad.norm()` jumps by orders of magnitude, then parameters become `inf`. Clip the global norm. Vanishing is quieter: loss still falls because the last layer can fit something, while earlier embeddings stay near init.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

net = nn.Sequential(
    nn.Linear(8, 8), nn.Tanh(),
    nn.Linear(8, 8), nn.Tanh(),
    nn.Linear(8, 8), nn.Tanh(),
    nn.Linear(8, 4),
)
x = torch.randn(16, 8)
y = torch.randint(0, 4, (16,))
loss = nn.functional.cross_entropy(net(x), y)
loss.backward()
for i, layer in enumerate(net):
    if isinstance(layer, nn.Linear):
        print(i, float(layer.weight.grad.norm()))
```
::

Print those norms on a real run. A first-layer norm orders of magnitude below the last layer is a vanishing signal, not a reason to raise the learning rate until the last layer explodes.

## Finite-Difference Gradient Check

Analytic gradients can be wrong even when the code runs. A finite difference estimates `dL/dw ≈ (L(w+ε) - L(w-ε)) / (2ε)`.

::code-wrapper{language="python"}
```python
import numpy as np

def L_of_w(w):
    x, b, y = 1.5, 0.5, 0.0
    h = max(x * w + b, 0.0)
    return (h - y) ** 2

w = 2.0
eps = 1e-5
num = (L_of_w(w + eps) - L_of_w(w - eps)) / (2 * eps)
print(num)          # ≈ 10.5
print(abs(num - 10.5) < 1e-4)
```
::

Use the central difference, not `(L(w+ε) - L(w)) / ε`. The one-sided form has larger error.

**Tricky**: check near a kink. ReLU at `z = 0` will not match. Check at points where the activation is clearly open or clearly closed. Also use float64. float32 finite differences are noisy.

::code-wrapper{language="python"}
```python
# Relative error, safer when gradients are large
def rel_err(a, b):
    return abs(a - b) / max(1e-8, abs(a) + abs(b))
```
::

Gradient-check a new layer on a tiny random input before you train. Once the check passes, turn it off; it is `O(parameters)` extra forwards.

## Bias, Init, and Parameter Counting

Default init matters because it sets the scale of those Jacobian factors. If weights are too large, activations and gradients explode at step 0. If they are too small, the net is almost linear and slow.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

d = 64
lin = nn.Linear(d, d)
x = torch.randn(128, d)
h = lin(x)
print(float(x.std()), float(h.std()))  # same order if init is sane
```
::

Count parameters before you train. A bug that allocates `Linear(V, V)` instead of `Linear(d, V)` can fit in RAM on a toy vocab and still be the wrong model.

::code-wrapper{language="python"}
```python
def count_linear(n_in, n_out, bias=True):
    return n_in * n_out + (n_out if bias else 0)

V, d = 1000, 64
print(count_linear(d, V))          # unembedding
print(count_linear(V, d))          # embedding is usually a table, same count as Linear without bias
print(count_linear(d, 4 * d) + count_linear(4 * d, d))  # MLP
```
::

Embedding tables are covered in [Embeddings and Representation Geometry](/llm/06-embeddings-and-representation-geometry). Tied embeddings reuse one matrix for input lookup and output projection, which changes both the count and the gradient paths.

A two-layer net you can backprop by hand:

::code-wrapper{language="python"}
```python
import numpy as np

rng = np.random.default_rng(0)
W1 = rng.normal(size=(3, 4)) * 0.1
b1 = np.zeros(4)
W2 = rng.normal(size=(4, 2)) * 0.1
b2 = np.zeros(2)

x = np.array([0.2, -0.1, 0.5])
z1 = x @ W1 + b1
h = np.maximum(z1, 0.0)
logits = h @ W2 + b2
print(z1, h, logits)
print("params", W1.size + b1.size + W2.size + b2.size)
```
::

Write the backward once. After that, trust autodiff and keep the finite-difference check.

## What This Means for Language Models

A GPT block is linear layers, a nonlinearity, attention, residuals, and norms. Attention is still matmuls plus softmax. Residuals keep a path with gain near 1, which is why a deep transformer can train when a deep plain MLP often cannot. The last-layer gradient is still `p - y`. Chapter [04](/llm/04-training-loops-loss-and-stability) puts that backward into a loop.

## Tips & Tricks

- Zero `.grad` before `backward()`. Accumulation is a feature for gradient accumulation, and a bug everywhere else.
- Print per-layer `grad.norm()` on the first few steps. Scale problems show up immediately.
- Gradient-check in float64 on a batch of size 1. Then switch to the real dtype.
- If ReLU outputs are all zero, inspect pre-activation histograms, not the dataset.
- Count parameters with `sum(p.numel() for p in model.parameters())` and compare to a hand count.
- Use `loss.backward()` on a scalar. If loss is a vector, you need `.sum()` or an explicit gradient argument.

## Edge Cases & Gotchas

- **Dead ReLU.** Negative pre-activations pass zero gradient. The unit can stay dead.
- **ReLU at 0.** Subgradient. Finite differences disagree with autodiff near the kink.
- **In-place ops.** `relu_(x)` can destroy a value the backward still needs. Prefer out-of-place until you know the graph.
- **Forgotten `requires_grad`.** Integer token ids correctly do not require grad. Float inputs that should be leaves sometimes do not, if you wrapped them wrong.
- **Broadcast backward.** A bias gradient is a sum over batch and time. If you implement backward by hand and forget the sum, the bias barely moves.
- **Exploding then NaN.** `inf` weights make the next forward `nan`. Clip, and also check init and learning rate.
- **Vanishing with falling loss.** The head can fit while the body does not. Check early-layer grads.
- **Two linears, no activation.** Extra parameters, same function class. Depth did nothing.

## Quick Quiz

After this backward, what are `w.grad` and `b.grad`?

::code-wrapper{language="python"}
```python
import torch
w = torch.tensor(1.0, requires_grad=True)
b = torch.tensor(-3.0, requires_grad=True)
x = torch.tensor(2.0)
h = torch.relu(w * x + b)   # relu(2 - 3) = relu(-1) = 0
L = (h - 1.0) ** 2
L.backward()
print(float(h), float(w.grad), float(b.grad))
```
::

<details>
<summary>Answer</summary>

`h = 0`. ReLU is closed, so both gradients are `0`. Loss is `1.0`, not zero. The target wants `h = 1`, but the closed gate blocks the update. Raising the learning rate does nothing. You must change init, bias, or the activation so the pre-activation can cross zero.

::code-wrapper{language="python"}
```python
print(0.0, 0.0, 0.0)
```
::

</details>

## Key Takeaways

- A linear layer mixes features. Without a nonlinearity, depth collapses to one linear map.
- ReLU can zero a gradient path. GELU keeps a small negative slope. Know which failure you are looking at.
- Backprop is reverse-mode chain rule on a stored graph. Fan-out means add incoming gradients.
- Softmax cross-entropy sends `p - y` into the last layer. Check that vector first.
- Deep products of local gains vanish or explode. Residuals, init, and clipping exist to control that product.
- Finite differences catch wrong analytic gradients. Check away from kinks, in float64.
