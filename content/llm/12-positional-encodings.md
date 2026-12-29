---
title: "12 — Positional Encodings"
description: "Why self-attention is order-blind without position signals, how RoPE rotates queries and keys like multi-speed clock hands, and how modern LLMs extend context from 4K to 128K+ with YaRN and NTK scaling."
section: "Transformers"
tags: ["positional-encoding", "rope", "alibi", "sinusoidal", "extrapolation"]
---

# 12 — Positional Encodings

💡 **In plain English**: Pure attention is a bag of tokens with no order — shuffle the sentence and the math is identical. You have to inject position somehow. Modern LLMs stopped *adding* position vectors at Layer 0 (sinusoidal) and instead **rotate** Query and Key vectors inside every layer by an angle proportional to their position. When two rotated Q·K vectors meet, only their relative distance survives. That's RoPE — and it's why extending context to 128k means raising the RoPE base rather than training longer sequences.

Here is one of the strangest truths in deep learning: **pure self-attention has zero concept of word order**.

Think back to the math in [Attention from First Principles](/llm/09-attention-from-first-principles). Every score is a dot product `Q_i · K_j`, and every output is a weighted sum of Values.

If you take the sentence *"The dog bit the vet"* and scramble the tokens into *"The vet bit the dog"* (without a causal mask), self-attention computes the **exact same set of dot products and the exact same weighted sums**. Even *with* a causal mask, any two earlier words inside your prefix—say, tokens 2 and 5 as viewed from token 20—remain completely interchangeable multisets!

Without an explicit position signal, an LLM cannot tell who bit whom, which variable was assigned to which value, or whether a sentence happened ten words ago or ten thousand words ago.

**Positional encoding** is how we stamp spatial order and relative distance onto tokens. Early Transformers simply added fixed or learned "seat number" vectors onto embeddings at Layer 0. Modern frontier LLMs (Llama, Qwen, DeepSeek, Gemma, Mistral) discarded additive seat numbers entirely in favor of **Rotary Position Embeddings (RoPE)**—rotating Query and Key vectors in 2D planes like a bank of multi-speed clock hands so every attention dot product naturally measures **exact relative distance (`m − n`)**.

Even more importantly, your positional scheme determines **context extrapolation**: why a model pretrained on `4,096`-token chunks crashes into gibberish at token `4,200`, and how modern frequency scaling (**NTK-aware RoPE** and **YaRN**) stretches `8K` models smoothly out to **`128K–1M+` tokens**.

::request-flow{steps="Positions/Rotation angles/Rotated Q and K/Relative score" actions="Index,Rotate,Compare" notes="Assign each token an integer position ID (0, 1, 2...). During KV-cached decoding, continue counting from the current cached length.|Pair up feature coordinates (0 with 1, 2 with 3...) and assign fast geometric frequencies to early pairs and slow frequencies to late pairs.|Rotate each 2D coordinate pair of Query m by angle m*theta and Key n by angle n*theta. Value vectors stay completely unrotated!|When rotated Query m dots with rotated Key n, absolute offsets cancel out—leaving a score that depends purely on relative distance (m - n)."}
::

::mask-matrix{title="RoPE clock-hand wrap verdicts across a 64K window: Base 10K vs Base 500K" columns="Pair 0 word order, Pair 16 sentence links, Pair 32 section links, Pair 48 chapter scale, Pair 63 book anchor" rows="Base 10K (4K era),good;6.28-token wavelength,good;62.8-token wavelength,bad;628.3 tokens wraps 101 times,bad;6283 tokens wraps 10 times,bad;54568 tokens — dead backward past 27284|Base 500K (128K era),good;6.28 tokens — unchanged,good;166.9-token wavelength,good;4442.9 tokens wraps only 14 times,good;118214 tokens — monotonic ruler,good;2580155 tokens — 9 degrees across 64K"}
::

## Quick Thought Experiment

Suppose you deploy a RoPE-based 8B LLM with a KV cache. During **Prefill**, the user submits a `500`-token prompt, and your server correctly assigns `position_ids = [0, 1, 2, ..., 499]`, rotating and caching all `500` Keys at their true positions.

Now **Decode** begins: at Step 1 you feed a `1`-token input tensor to generate token `501`, at Step 2 another `1`-token tensor for token `502`, and so on. However, a bug in your serving wrapper auto-generates `position_ids` from the *current input tensor's length (`1`)*, passing **`position_id = 0`** for every newly decoded token!

What does the attention mechanism "perceive" spatially at decode step 50, and how does the generated text fail?

<details>
<summary>Check your reasoning</summary>

1. **Spatial Warp**: Because RoPE scores depend on relative rotation **`pos(Query) − pos(Key)`**, passing `position_id = 0` for the newest token rotates `Q_new` by `0°` and caches `K_new` at `0°`!
   - Compared to Prompt Token `0` (also at `0°`), the newest token thinks it is at **distance `0`** (sitting right on top of the very start of the prompt!).
   - Compared to Prompt Token `499` (at `499 × θ`), the newest token sees a **negative backward rotation (`-499 × θ`)**—an out-of-distribution "future-looking" angle that a causal model **never once experienced during pretraining**!
   - Worse, all `50` newly generated tokens get cached at identical `position_id = 0`, meaning **all generated words have zero relative order among themselves**!
2. **Symptom in Chat**: The very first generated token (emitted at the end of prefill using `pos = 499`) is totally normal! By token 3 to 10, the model loses track of what it just said and spirals into broken, stuttering loops (*"The answer is Paris Paris is the capital is the..."*). Whenever token 1 of generation works and token 5 collapses into loops, check decode `position_id = current_cache_length` first!

</details>

---

## 1. Why Additive "Seat Numbers" Hit a Wall

In the first generation of Transformers (2017–2020), engineers injected order right at the bottom of the network before Layer 1:
**`Input_Vector(t) = Token_Embedding(t) + Position_Vector(t)`**

Two additive versions dominated early models:
1. **Learned Absolute Position Table (GPT-2, GPT-3, BERT)**: Create an embedding matrix of size `Max_Context × d_model` (e.g., `1,024 × 768` in GPT-2) and let gradient descent learn a dedicated vector for seat `0`, seat `1`, ..., seat `1,023`.
   - *Fatal Flaw 1 (Hard Cliff)*: Seat `1,024` literally does not exist in the lookup table! Feed token `1,025` and your server throws an out-of-bounds index crash.
   - *Fatal Flaw 2 (No Built-in Translation Invariance)*: Learning that an adjective precedes a noun at seats `(4, 5)` does not automatically teach the weights the exact same relationship at seats `(1001, 1002)`.
2. **Fixed Sinusoidal Waves (Original 2017 Transformer)**: Instead of learning a table, generate position vectors using alternating `sin(p / 10000^(2i/d))` and `cos(p / 10000^(2i/d))` waves—fast-rippling waves in early dimensions for fine local offsets, slow waves in late dimensions for coarse global coordinates. (Fun sanity fact: at position `p = 0`, `sin(0) = 0` and `cos(0) = 1`, so Position `0` is **`[0, 1, 0, 1, ...]`**, never all zeros!)
   - *Why It Still Faded*: Adding position vectors directly onto semantic token embeddings **pollutes the residual stream** at Layer 0, and by Layer 28 the clean geometric wave signal gets warped by dozens of intermediate MLPs and norms. And although sinusoids *can* be computed mathematically at position `8,000` after training at `2,048`, the model's weights never saw those high-position vector combinations—so perplexity still blows up immediately past training length!

What language actually cares about inside Attention is **relative distance**: *"Is this adjective 1 token behind me, 5 tokens behind me, or 2,000 tokens behind me?"* That realization birthed **RoPE**.

Before jumping to RoPE, let us quickly verify the **4-token Sinusoidal Table (`d_model = 4`, positions `0..3`)** by hand so you can spot broken sinusoidal implementations immediately. With `d_model = 4`, we have two frequency pairs: Pair `0` (`freq_0 = 1 / 10000^0 = 1.0` rad/step) and Pair `1` (`freq_1 = 1 / 10000^(2/4) = 1 / 100 = 0.01` rad/step):

| Token Position `p` | Channel 0: `sin(1.0 × p)` | Channel 1: `cos(1.0 × p)` | Channel 2: `sin(0.01 × p)` | Channel 3: `cos(0.01 × p)` | Key Geometric Observation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Position `0`** | **`0.000`** | **`1.000`** | **`0.000`** | **`1.000`** | **Not `[0, 0, 0, 0]`!** Odd cosine channels start at `1.0`. |
| **Position `1`** | `0.841` | `0.540` | `0.010` | `1.000` | Fast Pair `(0,1)` jumps `57.3°`; Slow Pair `(2,3)` barely moves `0.57°`. |
| **Position `2`** | `0.909` | `-0.416` | `0.020` | `1.000` | Fast cosine already flips negative! |
| **Position `3`** | `0.141` | `-0.990` | `0.030` | `1.000` | Every position has a unique multi-frequency fingerprint of constant norm `√2`. |

Notice how sinusoidal waves already hinted at **multi-speed clocks** (`1.0` rad/step vs `0.01` rad/step). RoPE's genius was realizing we shouldn't *add* those waves onto token meanings—we should *spin* `Q` and `K` by those angles directly!

---

## 2. Worked Numerical Walkthrough: How RoPE Rotates 2D Clock Hands

**Rotary Position Embeddings (RoPE, Su et al. 2021)** asked a brilliant geometric question:
*"What operation can we apply separately to Query `q` at position `m` and Key `k` at position `n` such that their dot product `(Rotate(q, m)) · (Rotate(k, n))` depends ONLY on their content and their relative gap `(m − n)`?"*

The answer from 2D geometry is **rotation in a circle**! If you spin one clock hand forward by `50°` and another clock hand forward by `20°`, the angle between the two hands is **`50° − 20° = 30°`**—identical to spinning them by `150°` and `120°`!

Let us trace RoPE with real numbers on a tiny **2-dimensional slice `(x_0, x_1)`** with base angular step **`θ = 45°` (`π / 4` radians)** per token position. Suppose two identical words (say, `"cat"`) have identical unrotated Query and Key content vectors **`[1.0, 0.0]`**:

| Scenario | Query Position `m` | Key Position `n` | Rotated Query `Q_m` `(cos mθ, sin mθ)` | Rotated Key `K_n` `(cos nθ, sin nθ)` | Dot Product `Q_m · K_n` | Relative Gap `(m − n)` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Pair A (Early in prompt)** | **Pos `2`** (`90°`) | **Pos `1`** (`45°`) | `[0.000, 1.000]` | `[0.707, 0.707]` | `(0×0.707) + (1×0.707)` = **`0.707`** | **`1` token apart** |
| **Pair B (Deep in prompt)** | **Pos `6`** (`270°`) | **Pos `5`** (`225°`) | `[0.000, -1.000]` | `[-0.707, -0.707]` | `(0×-0.707) + (-1×-0.707)` = **`0.707`** | **`1` token apart** |
| **Pair C (Same distance = 2)** | **Pos `5`** (`225°`) | **Pos `3`** (`135°`) | `[-0.707, -0.707]` | `[-0.707, 0.707]` | `(+0.500) + (-0.500)` = **`0.000`** | **`2` tokens apart** |
| **Pair D (Self distance = 0)** | **Pos `4`** (`180°`) | **Pos `4`** (`180°`) | `[-1.000, 0.000]` | `[-1.000, 0.000]` | `(+1.000) + (0.000)` = **`1.000`** | **`0` tokens apart** |

Look closely at **Pair A (`Pos 2 → Pos 1`)** and **Pair B (`Pos 6 → Pos 5`)**:
- Their absolute rotated coordinates in memory look totally different (`[0, 1]` vs `[0, -1]`).
- Yet their attention dot product is **identically `0.707`** because both pairs are **`1` token apart**!
- Even better for systems engineering: we rotate `K_5` **once** at position `5` when writing it into the KV cache, and never touch `K_5` again! Whether `Q_6` checks it one step later (`gap = 1`) or `Q_500` checks it 495 steps later (`gap = 495`), the dot product automatically yields the exact relative distance without ever recomputing cached keys!

### Multi-Speed Clock Hands (`θ_i = Base^(-2i / d_head)`)
Of course, a single `45°`-per-token clock hand wraps all the way around `360°` every `8` tokens, creating aliasing! So for a **`128`-dimensional head**, RoPE groups the `128` numbers into **`64` independent 2D pairs (`i = 0, 1, ..., 63`)**, each rotating at a geometrically slower speed controlled by a **RoPE `Base` frequency** (classically `10,000`; modern long-context models like Llama-3 use **`500,000`** or **`1,000,000`**!):

- **Pair `0` (The "Millisecond Hand")**: `θ_0 = 1.0` radian/token (`~57.3°` per token, full circle every `~6.3` tokens). Tracks ultra-sharp local grammar (`1–3` words back).
- **Pair `31` (The "Minute Hand")**: With `Base = 500,000`, `θ_31 ≈ 0.0014` radians/token (full circle every `~4,400` tokens). Tracks paragraph-level links.
- **Pair `63` (The "Year Hand")**: `θ_63 ≈ 0.0000024` radians/token (rotates barely `18°` across an entire **`128,000`-token book**!). Tracks massive long-range document distances without ever wrapping around!

Crucial detail: **RoPE is applied inside every single layer's attention block to `Q` and `K` only—never to `V`, and never added to the residual stream!** That keeps semantic content in Value vectors clean of rotational phase distortion while re-injecting razor-sharp relative geometry at all 32 or 80 layers.

### Wavelength Spectrum Table: Seeing All 64 Clock Hands at a Glance
To build true Staff-level intuition for why `rope_theta` (`Base`) jumped from **`10,000`** (Llama-1/2) to **`500,000`–`1,000,000`** (Llama-3 / Qwen-2.5), compare the exact token wavelength (`2π / θ_i`, how many tokens it takes for a clock hand to spin one full `360°` revolution) across a `128`-wide head (`64` 2D pairs):

| 2D Pair Index `i` | Role in Language | Wavelength (`Base = 10,000`, `4K` Era) | Wavelength (`Base = 500,000`, `128K` Era) | What Happens at `64,000` Context? |
| :--- | :--- | :--- | :--- | :--- |
| **Pair `0` (`i = 0`)** | Adjacent word order (`"dog bites"` vs `"bites dog"`) | **`6.28` tokens** (`~57.3°` / token) | **`6.28` tokens** *(unchanged!)* | Spins `10,191` times; tracks immediate neighbors cleanly in both. |
| **Pair `16` (`i = 16`)** | Sentence & local clause structure | **`62.8` tokens** | **`166.9` tokens** | Tracks intra-paragraph grammar cleanly in both. |
| **Pair `32` (`i = 32`)** | Multi-paragraph / section links | **`628.3` tokens** | **`4,442.9` tokens** | With `Base=10K`, wraps `101×` (aliasing!); with `500K`, wraps only `14×`. |
| **Pair `48` (`i = 48`)** | Chapter-scale entity tracking | **`6,283` tokens** | **`118,214` tokens** | With `Base=10K`, wraps `10×` inside `64K`! With `500K`, monotonic ruler! |
| **Pair `63` (`i = 63`)** | Whole-book global anchor | **`54,568` tokens** *(wraps inside `64K`!)* | **`2,580,155` tokens** (`~9°` across `64K`!) | `Base=10K` loses global ordering past `~27K`; `Base=500K` stays monotonic past `1M`! |

Look at **Pair `63`** with `Base = 10,000`: its full circle is only `54,568` tokens—meaning by token `27,284` (`180°`), the slowest clock hand in the entire model already points **dead backward**, making a token `54,568` steps away look rotationally identical to distance `0`! Raising `Base` to `500,000+` stretches that slowest hand's full circle out to **`2.58 Million` tokens** while keeping Pair `0` (`6.28` tokens) 100% untouched!

---

## 3. How Today's Positional Techniques Differ

Compare the legacy and modern positional strategies used across LLM architectures:

| Technique | How It Works | Extrapolation Beyond Train Length | KV Cache Compatibility | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Learned Absolute (GPT-2 / BERT)** | Adds a learned lookup vector `E[pos]` (`0 .. n_ctx-1`) to token embeddings at Layer 0. | **Zero (Hard Crash)** — Index `≥ n_ctx` does not exist. | Easy (`cache_len` lookup). | Tiny fixed-length bidirectional encoders (`512` max tokens). | Out-of-bounds crash past `n_ctx`; shifts meaning if documents are packed without resetting position `0`. |
| **ALiBi (Attention with Linear Biases)** | No embedding or rotation; subtracts a linear distance penalty `-m_h × (i − j)` directly from attention scores (steep slopes on local heads, gentle slopes on global heads). | **Smooth Local Extrapolation** — Never crashes; perplexity stays stable past train length via sliding-window bias. | Easy (adds distance offset to score row). | Specialized streaming models where local recency matters more than 100K needle retrieval. | **Long-range blindness ("Needle-in-a-Haystack" failure)**: at distance `32,000`, even a tiny slope `0.001` subtracts `-32.0` from the score, crushing far-away retrieval weight to `0.0000001%`! |
| **Standard RoPE (`Base = 10K`–`1M`)** | Rotates 2D pairs of `Q` and `K` at every layer across `d_head / 2` geometric frequencies. | **Crashes ~10–20% past train length** without scaling because slow "Year Hands" hit angles never seen during training. | **Native & Fast** — Rotate `K` once at write time. | **Universal Modern Standard** (Llama, Qwen, DeepSeek, Gemma, Mistral). | Confusing **interleaved** `(x_0, x_1)` vs **split-half** `(x_0, x_64)` coordinate pairing across frameworks scrambles pretrained weights into instant gibberish! |
| **YaRN / NTK-Aware RoPE + NoPE Hybrid** | Leaves fast local RoPE frequencies intact while stretching slow low-frequency hands (plus softmax temperature scaling); optionally interleaves **NoPE** (unrotated) global layers every 4th block. | **Scales `8K → 128K–1M+`** with minimal continual pretraining (`1B–20B` long-context tokens). | **100% Native** — Same cache footprint as standard RoPE. | **Frontier Long-Context LLMs** (Llama-3.1/4, Qwen-2.5-1M, DeepSeek-V3). | Naive linear Position Interpolation (`pos / 16` across *all* frequencies) squashes fast local hands together, blurring adjacent word order (`"ab"` vs `"ba"`)! |

---

## 4. Context Extension Mechanics: Why Naive Stretching Fails & How NTK / YaRN Fix It

Suppose you pretrained an 8B model up to **`8,192` tokens** (`Base = 10,000` or `500,000`), and now your product needs **`65,536` (`64K`, an `8×` jump)**. You have three choices—and understanding why Choice 1 and Choice 2 fail is a classic Staff-level interview and architecture test:

1. **Choice 1 — Raw Extrapolation (Do Nothing, Feed `64K` Tokens)**:
   - Look back at **Pair `63` (the slow "Year Hand")**. During `8K` training, Pair `63` only ever rotated between **`0°` and `25°`**. The model's weights learned to use that `0°–25°` arc as a monotonic distance ruler. Suddenly at token `50,000`, Pair `63` rotates to **`155°`** (pointing backward!). Attention scores flip signs wildly, and perplexity explodes from `5.2` to `8,000+` right past token `9,000`!
2. **Choice 2 — Naive Linear Position Interpolation (PI: Divide All Positions by `8`)**:
   - Instead of feeding `pos = 0, 1, 2, ..., 65535`, feed fractional positions `0, 0.125, 0.25, ..., 8191.875` so Pair `63` stays safely inside its trained `0°–25°` arc!
   - *What Breaks*: Dividing *every* hand by `8` also slows down **Pair `0` (the fast "Millisecond Hand")** by `8×`! Adjacent tokens that used to be separated by a crisp `57.3°` rotation are now squished within `7.1°`—making neighboring tokens look blurred together and hurting short-context code and math precision unless fine-tuned heavily.
3. **Choice 3 — NTK-Aware Scaling & YaRN (Neural Tangent Kernel / Frequency-Selective Scaling)**:
   - **High frequencies (fast hands like Pair `0`)** already completed thousands of full `360°` circles inside `8,192` tokens—they *already know every angle on the circle*! Do **not** compress or slow down fast local hands at all (`scale = 1.0`).
   - **Low frequencies (slow hands like Pair `63`)** never completed a full circle inside `8,192` tokens—interpolate/stretch **only** those slow wavelengths (or raise RoPE `Base` from `10,000` → `500,000+`, known as **ABF / Adjusted Base Frequency**), with a smooth ramp across middle frequencies!
   - **YaRN's Attention Temperature Fix**: Stretching context `8×` spreads softmax attention across `8×` more background tokens, raising entropy (making attention "flatter/blurrier"). YaRN multiplies `Q` and `K` by a slight temperature sharpener (`√t ≈ 1 + 0.1 × ln(scale)`) so needle-in-a-haystack retrieval stays razor-sharp out to `128K+`!

---

## 5. Beyond 1D Text: Multimodal 2D/3D M-RoPE & Hybrid Sliding-Window / NoPE Stacks

As LLMs expanded from 4K text chatbots into **1M-token reasoning engines and native vision-video models**, two new positional designs became standard in 2025–2026 architectures:

### 1. Multimodal Rotary Embeddings (M-RoPE in Qwen2-VL / Qwen2.5-VL / Native VLMs)
Standard 1D RoPE stamps tokens with a single sequential line index `0, 1, 2, ..., 1024`. That works great for sentences, **but breaks spatial geometry for images and videos**! In a `28 × 28` grid of image patches flattened into `784` tokens, Patch `(row=1, col=5)` is spatially right underneath Patch `(row=0, col=5)` (`1` pixel patch apart vertically!), yet in a flattened 1D list they look **`28` tokens apart**—just as far away as words across two paragraphs!

**Multimodal RoPE (M-RoPE)** solves this cleanly without adding a single parameter by partitioning the `64` 2D frequency pairs of each attention head across **three orthogonal axes**:
- **Pairs `0..15` (`Temporal / Time ID`)**: Increments across video frames (`frame 0, 1, 2...`); stays constant across all patches of a single static image.
- **Pairs `16..39` (`Height / Row ID`)**: Tracks exact vertical `y`-coordinate (`0..27`) of each image patch.
- **Pairs `40..63` (`Width / Column ID`)**: Tracks exact horizontal `x`-coordinate (`0..27`) of each image patch.
- **Graceful Text Fallback**: Whenever the token is ordinary 1D text, M-RoPE simply feeds the **exact same sequential integer `t`** into all three slices `(t, t, t)`—making M-RoPE **100% mathematically identical to standard 1D RoPE on text** while giving images and videos native 3D spatiotemporal distance awareness!

### 2. Interleaved RoPE + NoPE / Sliding-Window Hybrids (Llama-4 / Gemma-2 / Command-R)
At extreme context lengths (`256K` to `10M` tokens), even YaRN-scaled RoPE faces frequency drift over millions of steps. Modern frontier ultra-long-context stacks increasingly **alternate two kinds of layers** up the stack (for example, in `3:1` or `5:1` cycles):
- **Local Sliding-Window RoPE Layers (e.g., Layers 1, 2, 3)**: Attend only to the most recent `4,096` or `8,192` tokens using crisp unstretched RoPE (`Base = 10,000`). Because they never look farther than `8,192` tokens back, their RoPE angles **never leave their exact trained regime**, and their KV cache never grows past `8,192` slots!
- **Global Full-Context NoPE Layers (every 4th layer, e.g., Layer 4, 8, 12...)**: Attend across the entire `1M+` context window **with NO positional encoding at all (`NoPE`—zero rotation on `Q` and `K`)**! Wait—how can a global layer know order without RoPE? Because Layers 1–3 *already baked local sequence context and n-gram order directly into the token representations on the residual stream*! Layer 4 then acts as a pure, distance-agnostic **content-addressable associative lookup** over the entire million-token book, never penalizing or distorting a needle just because it appeared `900,000` tokens ago! (See [Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention) for full hybrid cache sizing.)

### Step-by-Step Playbook: Extending an `8K` Base Model to `128K` in Production
How do frontier post-pretraining teams actually execute a context-extension stage today without regressing short-context coding or MMLU scores?

| Stage | Context Window | RoPE `Base` / YaRN Config | Data Mixture (`~10B–30B` Tokens Total) | Key Engineering Check |
| :--- | :--- | :--- | :--- | :--- |
| **1. Base Pretraining** | `4,096 – 8,192` | `Base = 500,000` | `100%` standard pretraining mix (packed to `8K` with doc-mask resets). | Baseline short-context MMLU, HumanEval, GSM8K. |
| **2. Mid-Context Ramp** | `32,768` | Raise `Base → 2,000,000` (or `4×` YaRN) | `70%` short high-quality replay + **`30%` natural long docs** (repos, books, papers). | Keep `70%` short data! `100%` long docs degrades `4K` benchmarks by 2–4 points! |
| **3. Full `128K` Stage** | `131,072` | `Base = 5,000,000–10,000,000` + YaRN temperature scale | `60%` short replay + `40%` multi-file codebases & synthetic multi-hop retrieval. | Run **RULER** & multi-needle retrieval across all depths (`0%–100%`); use Context Parallelism (Ring Attention) so `128K` activations fit across GPUs. |
| **4. Long-Context SFT** | `32K – 128K` | Exact match to Stage 3 config | `90%` standard short SFT + `10%` long-document Q&A, citation, and repo-level diffs. | Verify `<EOS>` termination after long answers so the model doesn't ramble indefinitely at `100K` offsets. |

---

## 💡 Tips & Tricks

- **Test Long Context With "Needle-in-a-Haystack", Never Perplexity Alone**: A bad positional config (like steep ALiBi or degraded RoPE) can report awesome validation perplexity (`~5.4`) on a `64K` document because `98%` of next words only depend on the last `200` tokens! Always plant a unique random passkey (`"The secret vault code is 83921"`) at depths `5%`, `25%`, `50%`, and `95%` of a `64K` haystack and ask for it at token `65,536` to verify true retrieval.
- **High RoPE Base From Day One**: If pretraining a new LLM today with plans for `32K–128K` context, start pretraining (or continual long-context staging) with **`rope_theta = 500,000` to `1,000,000`** rather than `10,000` so slow dimensions have wide non-wrapping headroom.
- **Precompute `cos` and `sin` Lookup Tables**: Computing trigonometric `sin` and `cos` functions inside 32 layers on every forward step wastes GPU cycles. Precompute `(Max_Seq_Len, d_head / 2)` tables once in FP32 and index them by `position_ids` (casting down only right at the rotation multiply if needed, or keeping RoPE rotation in FP32 for precision!).
- **Document Packing Must Pair Position Reset With Block-Diagonal Masking**: When packing 4 short articles into one `8,192`-token training row, reset `position_ids` back to `0` at every `<BOS>` boundary **AND** mask cross-document attention. Resetting `position_ids` to `0` *without* a cross-document attention mask makes Token `0` of Article 2 think Token `0` of Article 1 is at **relative distance `0`**—creating duplicate overlapping ghosts at identical coordinates!
- **Partial RoPE (`rotary_pct = 0.25` or `0.50`)**: Rotating only the first `32` or `64` channels of a `128`-wide head (used in DeepSeek MLA, Phi, and GLM) leaves the remaining channels purely position-independent semantic comparators while shaving kernel FLOPs.
- **Assert Decode Position Continuity**: Always assert `new_position_id == current_kv_cache_length` (accounting for excluded left-padding slots) during every autoregressive decode step.

---

## ⚠️ Edge Cases & Gotchas

- **Interleaved vs Split-Half RoPE Pairing Mismatch (The Silent Checkpoint Killer)**: There are **two mathematically equivalent—but weight-incompatible—ways** to pair `128` channels into `64` 2D planes:
  1. *Adjacent / Interleaved (Original RoFormer & Meta Llama raw code)*: pairs `(x_0, x_1)`, `(x_2, x_3)`, ..., `(x_126, x_127)`.
  2. *Split-Half / NeoX Style (HuggingFace Transformers default)*: pairs `(x_0, x_64)`, `(x_1, x_65)`, ..., `(x_63, x_127)`.
  If you load raw Meta Llama weights into a split-half RoPE kernel without permuting the rows of `W_q` and `W_k`, your tensor shapes match 100%, zero errors are thrown, and **the model outputs total garbage** because fast and slow frequencies are cross-wired onto the wrong features!
- **BF16 Position ID Precision Collapse Past `65,536` Tokens**: Never cast `position_ids` to **BF16** before computing `pos × θ`! Why? BF16 only has **7 mantissa bits**! Past `2^8 = 256` it skips fractions; past **`65,536` (`2^16`)**, BF16 can only represent multiples of **`512`** (`65,536`, then `66,048`!)—meaning **512 consecutive tokens in a 128K document get stamped with the EXACT SAME position ID**, completely destroying local word order! Always compute `pos × θ` and `sin`/`cos` in **FP32**.
- **Left-Padding Position Offset Bug**: If a batch pads a `10`-token prompt on the left with `90` `<PAD>` tokens to match a `100`-token prompt, passing naive `0..99` positions assigns your short prompt's `<BOS>` token to **`position 90`** instead of `0`. While pure RoPE is mostly relative, attention sinks and fine-tuned chat templates learned `<BOS>` at `0` (and learned absolute models break outright!). Subtract left-pad counts and clamp pads to `0`.
- **Rotating Values (`V`) by Mistake**: If you accidentally apply RoPE to `V` alongside `Q` and `K`, summing Value vectors from positions `10` and `45` adds vectors spun to totally arbitrary opposing phase angles—canceling out semantic features! Never rotate `V`.
- **Caching Unrotated Keys With RoPE**: If your serving kernel accidentally caches `K` *before* applying RoPE and forgets to rotate cached keys on read (or double-rotates cached keys on every decode step!), relative offsets corrupt instantly after step 1. Standard practice: **rotate `K` once at its true position `t`, then write the rotated `K` into the KV cache**.

---

## 🧠 Quick Quiz

Your team extended a 7B model from `8K` to **`128K` context** using YaRN (`rope_theta = 1,000,000`). On short `4K` benchmarks and `32K` Needle-in-a-Haystack tests, accuracy is **99.5%**.

However, during `128K` testing, whenever the target needle appears in the **second half of the prompt (between tokens `66,000` and `128,000`)**, the model finds the right paragraph *roughly*, yet **scrambles all digits and word order inside that paragraph** (e.g., reading `"Code: 49281"` as `"18429: Code"`). An engineer notices that the custom CUDA RoPE kernel casts the integer `position_ids` tensor into the model's compute dtype (**`bfloat16`**) right before multiplying `pos * inv_freq`.

Explain mechanically why tokens `0..4,000` work fine while tokens `66,000..128,000` lose all local word order!

<details>
<summary>Answer</summary>

**BF16 integer precision quantization collapsed adjacent position IDs into identical buckets!**

A `bfloat16` number has `1` sign bit, `8` exponent bits, and only **`7` mantissa bits** (`128` discrete steps between consecutive powers of 2):
- Between `0` and `256`, BF16 represents every integer (`step = 1` or `2`).
- Between `32,768` (`2^15`) and `65,536` (`2^16`), the gap between consecutive representable BF16 numbers is `32,768 / 128` = **`256` tokens**!
- Between **`65,536` (`2^16`) and `131,072` (`2^17`)**, the gap jumps to `65,536 / 128` = **`512` consecutive tokens**!

That means tokens `66,000` through `66,511`—an entire 512-token paragraph containing `"Code: 49281"`—all round to the **exact same BF16 position value (`66,048.0`)** before multiplying by `inv_freq`! Every token inside that 512-token span receives **0° relative RoPE rotation** from its neighbors, turning the entire paragraph back into an orderless bag of tokens (`"18429: Code"`), even while coarse slow frequencies still point attention to the right `66,048` neighborhood!

**The Fix**: Keep `position_ids` (int32/int64 → `float32`), `inv_freq` (`float32`), the product `pos * inv_freq`, and `sin`/`cos` strictly in **FP32**, casting down to `bfloat16` only *after* `sin` and `cos` are bounded inside `[-1.0, +1.0]`.

</details>
