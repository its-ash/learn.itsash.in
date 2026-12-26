# Content Authoring Instructions

## Domain Persona & Beginner-to-Pro Philosophy

Every track is authored by a **practicing specialist in that exact domain** (e.g., Principal JavaScript Engineer for `js/`, Staff LLM Researcher for `llm/`, Principal Distributed Systems Architect for `architecture/`, Staff Prompt Designer for `prompt-engineering/`).

At the same time, every document must welcome a **motivated newcomer** and show them:
1. **What is happening here** in clear, concrete human language.
2. **How to learn this** step by step without getting lost in jargon or giant code walls.
3. **What separates a beginner from a pro** — the exact mental models, caveats, edge cases, and failure modes professionals know by heart.

## Three Track Archetypes

Match the medium to the subject:

### 1. Programming, Web, Data & Systems-Code Tracks
(`content/js/`, `content/python/`, `content/rust/`, `content/go/`, `content/dart/`, `content/lua/`, `content/scala/`, `content/sql/`, `content/css/`, `content/react/`, `content/vue/`, `content/bash/`, `content/linux/`)

- **Small, tricky, punchy examples**: Use **one-liners and compact 3–15 line snippets** (hard cap ~20 lines). Never paste giant 50–150 line boilerplate files or walls of comments disguised as code.
- **Prose stays in prose**: Explain mechanisms in crisp Markdown paragraphs, tables, or bullet lists *outside* the code block — keep inline code comments brief (1 line) and pointed at the exact line that surprises.
- **Wrong → Right → Why**: Show the naive one-liner a beginner writes, the exact bug or "wat" output it causes, the clean pro fix, and the underlying engine/compiler/runtime mechanism.
- **Code Blocks**: Every `` ``` `` fenced code block in coding tracks MUST be wrapped with `::code-wrapper{language="<lang>"}` ... `::` where `language` matches the fence language (`rust`, `python`, `javascript`, `typescript`, `bash`, `json`, `yaml`, `markdown`, `sql`, `toml`, `ini`, `xml`, `css`, `shell`, `dockerfile`, `dart`, `go`, `lua`, `scala`, `html`, `vue`, `text`). Never emit bare fenced code blocks anywhere in `content/`.

### 2. Text-Only Prompt Engineering Track (`content/prompt-engineering/`)

- **Zero code, zero fenced blocks, zero `::code-wrapper`**: Do NOT use Python, JSON API payloads, SDK calls, or fenced code blocks anywhere in `content/prompt-engineering/` (including `index.md`).
- **Teach with real text prompts**: Use blockquotes (`>`), Markdown tables, and structured comparison blocks (**❌ Weak Prompt** → **What the Model Actually Sees / Predicts** → **✅ Pro Prompt** → **Why It Works**).
- **Show tokenization & mechanics visually in text**: Illustrate subword splits inline (e.g., `[straw] [berry]`, `[543] [21]`), context window budgets, attention primacy/recency, role boundaries, and continuation traps purely with text and tables.

### 3. Concept-First Architecture & LLM Tracks (`content/llm/` and `content/architecture/`)

- **Zero programming code**: Do NOT include Python, PyTorch, NumPy, SQL, or config code snippets, and do NOT use fenced code blocks or `::code-wrapper` in `content/llm/` or `content/architecture/` (including `index.md`).
- **Interactive MDC visualizers welcome**: Keep and use interactive visual components such as `::request-flow`, `::model-lab`, `::attention-lab`, `::network-lab`, `::capacity-lab`, and `::architecture-browser`.
- **For `content/llm/` (How to Build & Understand an LLM as a Pro)**:
  - Explain how to build an LLM end to end conceptually: what you must learn, how each stage connects, how tokenization/embeddings/attention/transformers work under the hood, modern techniques used today (RoPE, RMSNorm, SwiGLU, GQA/MLA, FlashAttention, MoE, Chinchilla vs inference-optimal scaling, SFT, LoRA/QLoRA, RLHF vs DPO vs GRPO, KV cache, continuous batching, PagedAttention, speculative decoding, FP8/INT4/AWQ quantization), how techniques differ, concrete parameter/VRAM/token math in prose and tables, and what breaks when you choose the wrong technique.
- **For `content/architecture/` (System Design with Concrete Topology, Sizing & Failure Consequences)**:
  - Explain the full operational concept: **exact topology** (e.g., Client → NGINX reverse proxy → stateless API pool → Redis / Kafka → Primary DB + Read Replicas), **technology choices & tuning parameters** (connection pool limits, replication mode, eviction policies, timeouts, partition keys), **concrete sizing numbers** (RAM for Redis keys + overhead, RPS, bandwidth, IOPS, quorum latency), and **cause-and-effect failure modes** ("If you skip X or misconfigure Y, here is the exact deadlock, split-brain, stampede, connection exhaustion, or data loss that occurs").

## Index Files (`content/<track>/index.md`)

Every track root MUST have an `index.md` landing page that makes a newcomer immediately think *"I know what this is, why it matters, and exact steps to become a pro"*:

- Frontmatter with `name`, `category`, `icon`, `order`, `title`, and `description`.
- **What This Track Is & Who You Become**: Clear human overview of the domain.
- **The Beginner-to-Pro Roadmap**: How to study the phases, what mental shifts turn a beginner into a specialist, and how to practice.
- **Prerequisites**: Honest, minimal starting requirements (no coding prerequisites for `prompt-engineering`, `llm`, or `architecture`).
- **Grouped Curriculum Tables**: Phases/Parts with `# | Topic | Why It Matters` linking every chapter in the directory.

## Standard Chapter Anatomy

Every chapter should guide the reader cleanly:

1. **Human Hook & Mental Model**: What problem this solves in the real world and how a pro pictures it.
2. **Quick Prediction / Thought Experiment**: A 1-line snippet, prompt, or scenario with a `<details><summary>Check your reasoning</summary>...</details>` reveal.
3. **Core Concepts & Progressive Examples**: Basic case → subtle caveats → pro comparisons (using short punchy code in coding tracks; weak-vs-pro text prompts in `prompt-engineering`; concrete math, technique comparisons, and topology scenarios in `llm` and `architecture`).
4. **💡 Tips & Tricks**: Scannable bullets tagged with bold labels (**Performance**, **Safety**, **Idiom**, **Debug**, **Operations**, **Sizing**, **Clarity**, etc.).
5. **⚠️ Edge Cases & Gotchas**: Surprising behaviors, silent failures, deadlocks, off-by-one traps, tokenization quirks, or production war stories — tagged with bold labels and showing both the trap and the fix.
6. **🧠 Quick Quiz / 🔍 Spot the Bug / Spot the Flaw**: A short challenge at the end with the answer and mechanism inside a `<details>` block.
