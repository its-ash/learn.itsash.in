---
title: "01 — Introduction & How LLMs Work"
description: "Next-token prediction, subword tokenization, context budgets, and positional attention — the mechanical mental model behind every pro prompt."
section: "Foundations"
tags: ["next-token-prediction", "tokenization", "context-window", "attention", "foundations"]
---

# 01 — Introduction & How LLMs Work

When a newcomer gets a bad answer from an AI assistant, they usually react as if they are talking to a careless human intern: *"Why didn't it read what I meant? Let me ask again more politely!"*

When a Staff Prompt Engineer gets a bad answer, they ask a completely different question: **"Given the exact subword tokens I placed in the window, why did the probability distribution favor those next tokens?"**

An LLM does not "think" ahead before speaking, does not see individual letters the way your eyes do, and does not remember yesterday's conversation. It does **one mechanical operation** in a loop: take every token in the current window and predict the single most plausible next token, then append that token and repeat. Once you truly see that loop, mysterious AI failures become predictable — and fixable — in seconds.

## Quick Prediction

Compare these two prompts sent to the exact same model on a clean chat session:

> **Prompt A:**
> Summarize this sales update: "Q3 revenue rose from $8.2M to $10.1M." Explain why revenue grew in one sentence.

> **Prompt B:**
> Summarize this sales update in one sentence using ONLY facts stated in the quote: "Q3 revenue rose from $8.2M to $10.1M." If the reason for the change is not stated, explicitly write: "No cause was provided."

What will the model write for Prompt A, and why does it invent a business story even though it "knows" lying is bad?

<details>
<summary>Check your reasoning</summary>

For **Prompt A**, the model will almost certainly invent a plausible-sounding business cause — such as *"Q3 revenue grew by $1.9M due to stronger enterprise demand and seasonal expansion."*

Why? Because in billions of pages of business reports in its training data, the phrase *"Explain why revenue grew"* is followed 99.9% of the time by a causal business explanation, and almost never by *"Your prompt didn't tell me."* Prompt A cornered the probability distribution into inventing a cause to satisfy your command. **Prompt B** reshapes the continuation space by explicitly making `"No cause was provided."` the highest-probability valid completion when evidence is missing.

</details>

## 1. The Core Loop: Left-to-Right Next-Token Prediction

Every capability an LLM demonstrates — summarizing a 40-page lease, translating medical notes, adopting a persona, or refusing an unsafe request — comes from **autoregressive next-token prediction**.

"Autoregressive" simply means **the model feeds on its own words as it writes**. It generates token 1, glues token 1 onto the end of your prompt, re-reads the entire combined sequence to predict token 2, glues token 2 onto the end, and repeats until it predicts a special end-of-turn stop marker.

::request-flow{steps="Your Prompt Tokens/Frozen Model Weights/Next-Token Probabilities/Appended Context Loop" actions="Tokenize,Score candidates,Sample & feed back" notes="Your text is chopped into subword pieces such as [Q3] [ rev][enue] [ rose]. The model never sees raw characters or human intent.|The frozen neural network reads all tokens so far — its weights never change or 'learn' during your chat.|Every item in the ~100,000-token vocabulary gets a probability score based on patterns learned during training.|One token is chosen, glued to the end of the text, and fed right back in. Early output tokens steer every word that follows."}
::

Because the model conditions on its **own earlier output tokens**, the opening words of its reply carry enormous weight. If the model's first five generated tokens are *"Sure! Generally speaking, most companies..."*, those casual words become part of the prompt for token six, pulling the rest of the answer into vague, generic advice. If its first generated tokens are *"Source Check: Cause not stated in quote."*, those tokens lock the rest of the response into strict evidence verification.

### Weak vs. Pro: Controlling the Opening Continuation

- **❌ Weak Prompt**:
  > Review this refund request and tell me if it qualifies under our 14-day unopened-box policy: "Bought headphones 19 days ago, opened them once to test the bass, want my money back."

- **🔎 What the Model Sees & Predicts**:
  Open-ended conversational phrasings like *"tell me if..."* match helpful customer-support forum threads in training data. The model frequently begins with empathetic hedging (*"While the policy normally states 14 days, you could consider offering store credit because..."*), drifting into policy exceptions you never authorized.

- **✅ Pro Prompt**:
  > Evaluate the refund request below strictly against our policy.
  >
  > Policy: Refunds require BOTH (1) purchase within 14 calendar days AND (2) factory-sealed, unopened packaging.
  >
  > Refund Request: "Bought headphones 19 days ago, opened them once to test the bass, want my money back."
  >
  > Begin your response on Line 1 with `DECISION: APPROVED` or `DECISION: DENIED`, followed on Line 2 by `FAILED_RULES:` listing each violated condition in under 15 words.

- **💡 Why This Works**:
  Forcing the very first output tokens into a binary `DECISION:` header eliminates conversational hedging at token 1. Once the model emits `DECISION: DENIED`, every subsequent token is conditioned on justifying that exact denial against the two numbered rules.

## 2. Training vs. Inference & The "Memory" Illusion

Beginners frequently try to "teach" a model permanently inside a chat window (*"Remember forever that our fiscal year starts in April"*), then feel betrayed when a new chat session forgets it. Separating **Training** from **Inference** clears up three huge misconceptions at once:

| Dimension | Training Phase (Before You Arrived) | Inference Phase (When You Send a Prompt) |
|---|---|---|
| **Do model weights change?** | **Yes** — adjusted across trillions of tokens and human preference rankings. | **Never** — weights are 100% frozen read-only numbers. |
| **What does "learning" mean here?** | True statistical compression of language, facts, and instruction-following habits into weights. | Zero permanent learning. "In-context learning" simply means steering which trained pattern gets activated right now. |
| **How does chat "memory" work?** | Baked-in knowledge stops at the model's training cutoff date. | **Stateless illusion**: every time you send message #12, the app secretly re-sends messages #1 through #11 from scratch. |
| **What do you control?** | Nothing (unless you fine-tune a custom model). | **Everything in the token window**: role boundaries, instructions, examples, evidence, and output shape. |

Understanding that **every prompt call starts with amnesia** changes how you design prompts. You are never persuading a mind; you are constructing a self-contained reading packet that activates the sharpest specialist region of the model's frozen training distribution.

## 3. Subword Tokenization: Why Models Fail Spelling & Math

Humans read characters (`s-t-r-a-w-b-e-r-r-y`) grouped into words. LLMs read **tokens** — variable-length subword chunks created by an algorithm (such as Byte-Pair Encoding) that merges common character sequences from its training corpus into single ID numbers.

Look at how a typical English-heavy tokenizer actually chops everyday inputs:

| Raw Input Text | What Humans See | Approximate Subword Tokens Seen by Model | Hidden Prompting Consequence |
|---|---|---|---|
| `strawberry` | 10 individual letters (`3` r's) | `[straw]` `[berry]` (2 tokens) | Model never sees individual letters `r`; counting letters requires guessing from memory unless spelled out with spaces. |
| `1234` vs `54321` | 4 digits vs 5 digits | `[1234]` (1 token) vs `[543]` `[21]` (2 tokens) | Multi-digit math is inconsistent pattern-matching across uneven chunks, not column-by-column arithmetic. |
| `   indemnification` | 1 word with leading spaces | `[   ]` `[indemn]` `[ification]` (3 tokens) | Extra spaces, messy indentation, and rare legal suffixes eat extra token budget. |
| `ありがとうございます` | 10 polite Japanese characters | 5 to 9 subword/byte tokens (varies by model) | Non-Latin scripts (Hindi, Arabic, Japanese, Korean) often consume **1.5× to 3× more tokens** for the exact same meaning. |

### Weak vs. Pro: Working With the Tokenizer Instead of Against It

- **❌ Weak Prompt**:
  > Check whether SKU code `PRD-884818-XR` contains the digit `8` exactly four times, and multiply `54321` by `987` to compute the batch invoice total. Answer immediately with just the two results.

- **🔎 What the Model Sees & Predicts**:
  The SKU tokenizes into opaque chunks like `[PRD]` `[-884]` `[818]` `[-XR]`. Because you demanded *"Answer immediately with just the two results,"* the model must guess the digit count and the 8-digit product in a single token jump — leading to frequent off-by-one counts and plausible-looking wrong totals (the first and last digits look right, while the middle digits hallucinate).

- **✅ Pro Prompt**:
  > Task 1 (Digit Check): Rewrite the characters of SKU `PRD-884818-XR` separated by single spaces, number each occurrence of the digit `8` inline in parentheses, and then state whether `8` appears exactly four times.
  >
  > Task 2 (Invoice Math): If a calculator tool is available, use it for `54321 × 987`. If working in plain text only, decompose `987` into `(900 + 80 + 7)`, compute each partial product on its own line, align the place values, and sum them before stating `FINAL_TOTAL:`.

- **💡 Why This Works**:
  Separating characters with spaces (`P R D - 8 (1) 8 (2) 4 8 (3) 1 8 (4) - X R`) forces the tokenizer to allocate **one distinct token per character**, making counting trivial for attention heads. Decomposing multiplication into small partial sums turns an impossible one-step lookup into manageable single-chunk steps (though in production, arithmetic belongs in an external calculator tool — see [Chapter 13](/prompt-engineering/13-tool-use-and-function-calling)).

## 4. Context Budgets & The "Lost in the Middle" Attention Curve

Every model advertises a **context window** — say, 128,000 or 200,000 tokens. Beginners treat that number like an infinite trash bin and paste entire handbooks, Slack exports, and meandering chat histories into one prompt.

Professionals treat the context window as a **strict budget with uneven recall**:

1. **Input + Output share the same ceiling**: Your prompt instructions, pasted documents, conversation history, *and* the model's entire generated reply must fit inside the window together. Every extra thousand tokens of noisy background increases latency and cost on every single turn.
2. **Accepted ≠ Remembered (The U-Shaped Attention Curve)**: Empirical studies across frontier models consistently show a **U-shaped recall curve**:
   - **Primacy Peak (Top ~10% of prompt)**: High attention. Models pay strong attention to opening framing and initial ground rules.
   - **The Middle Valley (Middle ~60–70% of long inputs)**: Degraded recall. Specific dates, exceptions, or rules buried on page 24 of a 50-page dump are frequently overlooked or blended together.
   - **Recency Peak (Bottom ~15% of prompt)**: Highest immediate salience. The tokens closest to where generation begins exert the strongest pull on the model's first output tokens.

### Weak vs. Pro: Defeating Middle-Context Amnesia

- **❌ Weak Prompt**:
  > Extract every renewal deadline, auto-renew notice window, and penalty fee from the vendor agreement below. Exclude any expired addenda from prior years. Format as a three-column table.
  >
  > [35 pages of dense vendor contract and 4 historical addenda pasted here — 45,000 tokens]

- **🔎 What the Model Sees & Predicts**:
  By the time the model reaches token 45,100 where its response begins, your critical exclusion rule (*"Exclude any expired addenda from prior years"*) and your three-column formatting rule are 45,000 tokens in the rearview mirror. The model routinely extracts dates from expired 2021 addenda sitting near the end of the PDF and forgets the exact column layout.

- **✅ Pro Prompt**:
  > You are reviewing a vendor agreement to build an active renewal tracker. Read the entire document inside `<agreement>` tags carefully.
  >
  > `<agreement>`
  > [35 pages of dense vendor contract and 4 historical addenda pasted here]
  > `</agreement>`
  >
  > Now complete the extraction using ONLY `<agreement>` above, following every rule below:
  > 1. **Active Scope Only**: Ignore any addendum or clause whose expiration date is earlier than December 2026.
  > 2. **Required Columns**: Output a Markdown table with exact headers: `Clause Section | Renewal Deadline | Notice Window | Penalty Fee`.
  > 3. **Missing Values**: If an active clause does not state a penalty fee, write `None stated` — never guess.
  > 4. **No Extra Chatter**: Start directly with the Markdown table header row.

- **💡 Why This Works**:
  Opening with a one-sentence purpose tells attention heads *what to scan for* while reading the 35 pages (primacy), while placing the exact exclusion rules and output format **immediately after** `</agreement>` puts your constraints right at the recency peak where generation starts.

## 5. Conditioning & Sampling Settings (Why "Temperature 0" Still Drifts)

Why does writing *"Act as a veteran aviation safety investigator"* produce sharper incident analyses than *"Check what went wrong with this flight"*? Not because the model puts on a costume or feels pride — because in training texts, documents framed in formal aviation-investigation language are statistically followed by root-cause isolation, distinction between contributing factors and primary causes, and zero speculation. **Your words select which neighborhood of the training library the model samples from.**

At each step, after computing probabilities for every possible next token, the serving system picks one using **sampling controls** (even in plain chat apps, these run behind the scenes):

| Concept | Plain-English Meaning | When Pros Want Low Randomness | When Pros Want Moderate Randomness |
|---|---|---|---|
| **Temperature (Low / Near Zero)** | Sharpens the distribution so the top-ranked token almost always wins. | Data extraction, triage labels, policy checks, factual RAG answers. | Never rely on Low Temperature alone for variety; outputs will repeat phrasing. |
| **Temperature (Moderate / Higher)** | Flattens probabilities slightly so #2, #3, or #5 plausible tokens get chosen more often. | Avoid for strict formatting or compliance — raises typo and schema-break rates. | Brainstorming headlines, generating diverse test cases, exploring multiple angles. |
| **Stop Sequences** | Specific text strings that immediately cut off generation the instant they appear. | Preventing trailing chatter after a structured block or closing delimiter tag. | Open-ended tutoring or exploratory writing where natural endings vary. |

Crucially, **even lowest-temperature ("greedy") generation is never 100% deterministic** across days or high-traffic servers: tiny floating-point rounding ties across GPU batches and silent provider model updates can flip a close token tie, changing every word after it. Pro prompts succeed because their constraints make **every high-probability path valid**, not because they pray for one lucky phrasing.

## 6. Putting Mechanics to Work: End-to-End Clinical Extraction

Watch how every mechanic in this chapter — opening-token control, subword-aware verification, recency-placed rules, and explicit missing-data paths — comes together in one production discharge-note prompt:

- **❌ Weak Prompt**:
  > Read this hospital discharge note and pull out the patient's follow-up date, medication changes, and warning signs so we can text them a reminder:
  > "Discharged stable after 48h observation for mild dehydration. Continue home Lisinopril 10mg daily; stop Ibuprofen completely. Follow up with primary care in 7–10 days. Return to ED immediately for dizziness, dark stools, or vomiting."

- **🔎 What the Model Sees & Predicts**:
  Asking for *"follow-up date"* when the note only states `"in 7–10 days"` (with no admission or discharge calendar date!) pushes an unconstrained model to guess a date or skip the ambiguity. Asking to *"text them a reminder"* invites friendly clinical improvisation (*"Drink 8 glasses of water a day!"*) that never appeared in the physician's orders.

- **✅ Pro Prompt**:
  > Extract patient discharge instructions strictly from the physician note inside `<discharge_note>` tags. Do not add general health advice or infer calendar dates that are not written in the note.
  >
  > `<discharge_note>`
  > Discharged stable after 48h observation for mild dehydration. Continue home Lisinopril 10mg daily; stop Ibuprofen completely. Follow up with primary care in 7–10 days. Return to ED immediately for dizziness, dark stools, or vomiting.
  > `</discharge_note>`
  >
  > Output ONLY these four labeled lines in exact order (no greeting, no closing advice):
  > 1. `CONTINUE_MEDS:` [Exact medication + dose from note, or `None stated`]
  > 2. `STOP_MEDS:` [Exact medication to discontinue from note, or `None stated`]
  > 3. `FOLLOW_UP_TIMING:` [Exact calendar date if stated; if only a relative window appears, prefix with `Relative: ` followed by the exact window; else `Not stated`]
  > 4. `ED_RETURN_TRIGGERS:` [Comma-separated list of exact symptoms stated in note, or `None stated`]

- **💡 Why This Works**:
  Line 3 (`Relative: 7–10 days`) gives the next-token distribution a precise, honest slot for relative timeframes so it never invents a calendar date. Splitting `CONTINUE_MEDS` from `STOP_MEDS` prevents dangerous negation slips where a rushed summary merges both medicines under one "Medications" bullet.

## 💡 Tips & Tricks

- **Mental Model**: Whenever an output surprises you, forbid yourself from saying *"The AI misunderstood."* Ask instead: *"In public internet, book, and Q&A text, what normally comes right after a passage written like my prompt?"* That question reveals the fix 90% of the time.
- **Token Economy**: Output tokens typically cost **3× to 5× more** (and run much slower) than input tokens because input tokens are read in parallel while output tokens are generated one by one. Spending 150 extra input tokens on crisp rules and examples to cut 400 tokens of rambling output makes your system simultaneously faster, cheaper, and more accurate.
- **Attention Placement**: Sandwich large reference texts. Put a 1–2 line reading objective *before* a long document so attention knows what matters, and put all strict formatting, filtering, and abstention rules *after* the document right before the model speaks.
- **First-Token Anchoring**: Explicitly dictate how Line 1 must begin (for example, `Start immediately with "VERDICT:" — no greeting or preamble`). Controlling the first 3 output tokens eliminates 80% of conversational drift.
- **Post-Processing Over Prompting**: Never waste prompt instructions asking an LLM to emit static legal footers, copyright lines, or tracking URLs. Let the model focus 100% of its token probability on the reasoning task, and paste static boilerplate afterward in your workflow template.
- **Character Tasks**: Whenever a task depends on exact spelling, acronyms, character length, anagrams, or ID validation, instruct the model to **space-separate and number** the items first before judging them.

## ⚠️ Edge Cases & Gotchas

- **Self-Induced Hallucination Spiral**: Because generation is autoregressive, if a model makes a lucky-sounding guess in sentence 1 (*"Under California Statute 409.2(b)..."*), sentence 2 treats sentence 1 as established context and invents subsections to match it!
  - *Fix*: Force evidence lookup **before** conclusions — require the model to quote the exact supporting sentence from your source first, and only write the claim on the next line.
- **Competing Signal Tug-of-War**: Writing *"Be exhaustive and cover every possible legal angle"* in your opening instructions while adding *"Keep your reply under 40 words"* at the end forces attention heads to average two incompatible distributions, producing awkward sentence fragments that satisfy neither rule.
  - *Fix*: Audit every prompt for contradictory length/depth signals and state explicit priority (*"Maximum 50 words total; include only the top 2 highest-dollar risks"*).
- **Non-Latin Script Token Inflation**: A prompt budget tested only on 500-word English customer emails (~650 tokens) can balloon to **1,800–2,400 tokens** for an equally detailed Tamil, Hindi, Japanese, or Arabic email, hitting token cutoffs mid-sentence.
  - *Fix*: Leave 3× headroom whenever inputs can arrive in non-Latin scripts or heavy technical tables/IDs.
- **Silent Tail Truncation**: When an input overflows a tool's maximum window, naive chat wrappers often slice off the **end** of the text silently — chopping off the exact rules you placed at the bottom!
  - *Fix*: Keep pasted reference material bounded and summarized (see [Chapter 08](/prompt-engineering/08-context-and-memory-management)), rather than dumping raw unfiltered archives.
- **Empty or Whitespace-Only User Input**: If a form submits a blank or `"   "` user field into a template like `Summarize the customer issue below:`, the model still has to predict likely next tokens — and frequently hallucinates a fictional customer complaint about shipping or billing!
  - *Fix*: Include an explicit empty-input rule: *"If the input block below is empty, contains only punctuation/whitespace, or contains no intelligible text, output exactly: `NO_INPUT_PROVIDED`."*
- **Trailing Polite Filler Breaking Parsers**: Due to conversational reinforcement training, models love ending clean data outputs with *"Hope this helps! Let me know if you'd like me to adjust anything."*
  - *Fix*: Explicitly ban postambles (*"Output nothing after the final table row — no sign-off, notes, or follow-up offers"*).

## 🧠 Spot the Prompt Flaw

A clinic operations coordinator designs the following prompt to triage patient callback notes, and complains that the assistant keeps getting medical urgency wrong and occasionally invents symptoms on short notes:

> **Defective Prompt:**
> You are a helpful medical intake assistant.
> Before writing anything else, always start your reply with our standard clinic greeting and disclaimer:
> "Thank you for contacting Oakridge Family Clinic! Please remember automated summaries do not replace emergency 911 care. For appointments call 555-0199."
>
> Next, read the voicemail transcript below and give a brief summary and urgency score (1 to 5):
> [40 voicemails from the entire morning shift pasted together in one continuous block, ending with Voicemail #40]

Identify **three distinct mechanical flaws** from this chapter that degrade this prompt's reliability, and write the corrected pro prompt for a single voicemail.

<details>
<summary>Answer</summary>

### Why This Fails in Production

1. **Autoregressive Boilerplate Contamination**: Forcing the model to generate 30+ tokens of cheerful receptionist greeting and phone numbers **before** analyzing the clinical note conditions every subsequent token on customer-service marketing language rather than careful clinical triage, while robbing the model of upfront reasoning tokens.
2. **Batch Dilution & Middle-Context Amnesia**: Dumping 40 separate voicemails into one undifferentiated block guarantees that voicemails #12–#32 sit in the low-recall middle valley, causing symptoms from adjacent patients to bleed into one another.
3. **Unanchored Scale & No Missing-Data Rule**: "Urgency score (1 to 5)" doesn't even define whether `1` or `5` is critical! Worse, if a voicemail is muffled or cut off, there is no rule permitting abstention, pushing the model to fill gaps with plausible clinical guesses.

### Corrected Pro Prompt (Per Single Voicemail, Static Greeting Added Outside the Model)

> You are a clinical voicemail triage specialist. Analyze the single voicemail transcript inside `<voicemail>` tags using ONLY facts explicitly stated by the caller.
>
> `<voicemail>`
> [Insert 1 single voicemail transcript here]
> `</voicemail>`
>
> Complete these four lines in exact order, with no greeting, disclaimer, or extra text:
> 1. `STATED_SYMPTOMS:` Quote or list only symptoms explicitly mentioned. If the audio is blank, cut off, or states no symptoms, write `None stated`.
> 2. `RED_FLAG_CHECK:` State whether chest pain, shortness of breath, severe bleeding, confusion, or high infant fever appears in `STATED_SYMPTOMS` (`YES` or `NO`).
> 3. `URGENCY_LEVEL:` Assign exactly one label:
>    - `LEVEL_1_IMMEDIATE` (any `RED_FLAG_CHECK: YES`)
>    - `LEVEL_2_SAME_DAY` (acute pain, fever, infection, or medication reaction without red flags)
>    - `LEVEL_3_ROUTINE` (refills, billing, scheduling, or mild chronic questions)
>    - `INSUFFICIENT_INFO` (blank, garbled, or no reason for call stated)
> 4. `ONE_LINE_SUMMARY:` Summarize the caller's request in at most 18 words using zero inferred diagnoses.

Notice the sequence: symptoms are extracted **first**, red flags are checked **second** against those extracted tokens, and the urgency label is chosen **third** — letting left-to-right token generation work *for* accuracy instead of against it.

</details>
