---
title: "03 — Zero-Shot & Few-Shot Prompting"
description: "When zero-shot instructions beat examples, how to curate diverse few-shot demonstrations, recency ordering, and avoiding accidental surface-pattern traps."
section: "Foundations"
tags: ["zero-shot", "few-shot", "examples", "in-context-learning", "classification"]
---

# 03 — Zero-Shot & Few-Shot Prompting

Every time you design a prompt, you face an immediate fork in the road: should you **describe** the rule in plain words (**zero-shot**), or **demonstrate** the rule through concrete input-output pairs (**few-shot**)?

Amateurs assume more examples automatically make a prompt smarter, so they paste three quick examples they thought up in thirty seconds — and accidentally make their prompt *less* accurate than zero-shot! Why? Because language models are ruthless pattern-completion engines. If all three of your examples happen to be polite, two sentences long, and put the customer's order number at the end, the model doesn't just learn your intended rule — **it locks onto all those accidental surface coincidences too**.

In this chapter, you will master when zero-shot is all you need, when few-shot demonstrations unlock massive consistency gains, and how pros design small, diverse example sets that generalize to messy real-world inputs.

## Quick Prediction

Suppose you build a sentiment tagger for restaurant feedback and give it a single one-shot example:

> Classify customer feedback as `POSITIVE` or `NEGATIVE`. Output only the label.
>
> Feedback: "The pasta was terrible and cold."
> Label: `NEGATIVE`
>
> Feedback: "Honestly, the service was not bad at all — way better than last month!"
> Label:

Now compare that against giving **zero examples** (just the first two instruction sentences plus the second feedback quote). Which version is *more* likely to misclassify `"not bad at all"`, and why?

<details>
<summary>Check your reasoning</summary>

The **one-shot prompt** is *more* risky than zero-shot on subtle phrasing — and a classic cautionary tale!

With **N = 1 example**, the model cannot separate your intended general concept (*overall customer satisfaction*) from surface features of that solitary pair (*short casual critique containing negative words like "terrible" → `NEGATIVE`*). Worse, showing only `NEGATIVE` skews label prior probabilities when an input mixes negated negative words (`"not bad"`). A frontier model zero-shot already knows `"not bad at all — way better"` is `POSITIVE`; a lopsided 1-shot set adds bias without boundary contrast. If you use examples for classification, cover the label space and include tricky contrast cases!

</details>

## 1. Zero-Shot First: The High-Leverage Baseline

**Zero-shot prompting** means giving zero input-output demonstrations — relying entirely on clear instructions and the model's pre-trained understanding of language.

For well-known tasks (summarizing meetings, classifying standard sentiment, translating languages, extracting obvious fields like dates and dollar amounts), modern models already saw millions of examples during training. **Zero-shot succeeds or fails on the tightness of your Output Contract**:

- **❌ Weak Zero-Shot Prompt**:
  > Classify whether this product review is positive, negative, or mixed:
  > "The espresso machine pulls café-grade shots every morning, though the steam wand leaks a few drops if you don't tighten the valve hard."

- **🔎 What the Model Sees & Predicts**:
  Lowercase prose options (*"positive, negative, or mixed"*) with no single-token contract invite an analytical sentence: *"This review is mostly **positive with a minor caveat** (or mixed), because while the espresso quality is café-grade..."* Any spreadsheet or workflow expecting one clean tag breaks immediately.

- **✅ Pro Zero-Shot Prompt**:
  > Classify the product review inside `<review>` tags into exactly one label from this closed list:
  > - `POSITIVE`: Praise only, with zero functional complaints or defects.
  > - `NEGATIVE`: Criticism or defects only, with zero praise for core performance.
  > - `MIXED`: Contains BOTH explicit praise and at least one complaint, defect, or tradeoff.
  >
  > `<review>`
  > The espresso machine pulls café-grade shots every morning, though the steam wand leaks a few drops if you don't tighten the valve hard.
  > `</review>`
  >
  > Output ONLY the single uppercase label (`POSITIVE`, `NEGATIVE`, or `MIXED`) — no punctuation, explanation, or extra words.

- **💡 Why This Works**:
  Notice what fixed the ambiguity without spending a single example token: defining the **boundary criteria** between `POSITIVE` and `MIXED` explicitly! Most people jump to 5 few-shot examples when all they actually needed was one sentence defining where `POSITIVE` ends and `MIXED` begins.

## 2. When Few-Shot Demonstrations Earn Their Token Cost

If tight zero-shot instructions work so well, when do professionals reach for **few-shot prompting** (2 to 5 input-output demonstrations)?

::request-flow{steps="Test Zero-Shot First/Measure Real Failures/Curate 3–5 Diverse Examples/Order Hardest Case Last" actions="Audit failure pattern,Vary surface noise,Exploit recency peak" notes="Always benchmark a clear zero-shot prompt on 20–50 real inputs first. If accuracy hits your target, stop — zero example tokens spent per call!|Reach for few-shot when nuances resist prose description: brand voice register, subtle domain edge cases, or custom shorthand formats.|Cover every output category AND deliberately vary irrelevant surface traits (length, tone, name position) so no false shortcut forms.|Shuffle labels to prevent ABAB rhythm guessing, and place your sharpest boundary-clarifying example closest to the live input."}
::

Reach for few-shot demonstrations in four high-payoff situations:

1. **Tone, Register & Compression Style**: Describing *"dry, executive telegraph style with zero adjectives"* in prose takes 100 words and still wavers; three 12-word before/after pairs lock the voice instantly.
2. **Nuanced Domain Judgment**: Distinguishing an actionable **Product Bug** from user configuration confusion in a niche B2B tool is much clearer when shown through 4 real borderline tickets.
3. **Bespoke Text Schemas**: Custom compact notations (such as `[ACTION: REFUND | TIER: PARTIAL_50 | REASON: LATE_CARRIER]`) snap into 100% compliance after 3 exact demonstrations.
4. **Calibrating Abstention & Out-of-Scope Rejection**: Showing one clean example where a thank-you email maps to `NONE` prevents the model from force-fitting non-issues into real issue categories.

### Two Ways to Deliver Few-Shot Examples

You can present examples either **inline inside one prompt** (using tags like `<examples>`) or as **simulated User → Assistant conversation turns**:

| Delivery Style | How It Looks in Plain Text | Best Advantage | Crucial Rule |
|---|---|---|---|
| **Inline Tagged Block** | `<example_1>` Input → Output `</example_1>` inside your prompt instructions | Easiest to read, version, edit, and share in one self-contained document. | Separate `<examples>` clearly from `<live_input>` so the model never re-answers Example 1! |
| **Pre-Filled Chat Turns** | Sample `User:` input followed by sample `Assistant:` clean output | Powerfully conditions output format because the model continues its own demonstrated turn habit. | Sample `Assistant:` turns must contain **100% pure desired output** — zero *"Sure, here you go:"* chatter! |

## 3. The Accidental-Pattern Trap (Why Bad Examples Beat Yourself)

Here is the single deadliest mistake in few-shot design: **homogeneous examples teach false shortcuts**.

Watch how an innocent-looking 3-shot prompt actively trains the model to fail on a routine customer email:

- **❌ Weak Few-Shot Prompt (Homogeneous Surface Features)**:
  > Extract the customer's full name and core problem from each email. Format as `NAME: <name> | ISSUE: <concise problem>`.
  >
  > Email 1: "Hi team, this is Jordan Alvarez and my invoice double-charged March."
  > Output 1: `NAME: Jordan Alvarez | ISSUE: Double charge on March invoice`
  >
  > Email 2: "Hello, I'm Priya Nair and my password reset link expired immediately."
  > Output 2: `NAME: Priya Nair | ISSUE: Password reset link expires immediately`
  >
  > Email 3: "Hey there, my name is Marcus Vance and the CSV export downloads blank."
  > Output 3: `NAME: Marcus Vance | ISSUE: CSV export downloads blank file`
  >
  > Live Email: "We have been loyal subscribers since 2022, and ever since Tuesday's update our iPad POS freezes whenever a cashier taps Split Check during lunch rush. Please advise ASAP — Elena Rostova, General Manager"
  > Live Output:

- **🔎 What the Model Sees & Predicts**:
  Look at Examples 1, 2, and 3: every single one is **one short sentence**, starts with a greeting, introduces the name in **tokens 3–6**, and follows `"and"` with the problem. You accidentally taught a positional rule: *Name = words right after greeting; Issue = clause after "and"*. On the Live Email — where there is no opening name and `"Elena Rostova"` appears at the very end next to a job title — smaller and mid-sized models routinely output `NAME: Unknown` or `NAME: Elena Rostova, General Manager`, performing **worse than zero-shot**!

- **✅ Pro Few-Shot Prompt (Deliberate Surface Diversity + Boundary Coverage)**:
  > Extract the sender's personal name (excluding job titles or company names) and core technical/billing issue from `<live_email>`. Format strictly as:
  > `NAME: <personal name or NONE> | ISSUE: <6–10 word summary or NONE>`
  >
  > `<examples>`
  > Input: "Hi team, this is Jordan Alvarez and my March invoice double-charged."
  > Output: `NAME: Jordan Alvarez | ISSUE: Double charge on March invoice`
  >
  > Input: "Ever since the update, dark mode flickers constantly on Android 16. Frustrated, — Kenji Sato, Lead Designer at Kumo Studio"
  > Output: `NAME: Kenji Sato | ISSUE: Dark mode screen flicker on Android 16`
  >
  > Input: "Just wanted to say your onboarding webinar yesterday was super helpful! Thanks, Maya"
  > Output: `NAME: Maya | ISSUE: NONE`
  >
  > Input: " SSO login returning error 403 for all EU users right now!!"
  > Output: `NAME: NONE | ISSUE: SSO login error 403 affecting EU users`
  > `</examples>`
  >
  > `<live_email>`
  > We have been loyal subscribers since 2022, and ever since Tuesday's update our iPad POS freezes whenever a cashier taps Split Check during lunch rush. Please advise ASAP — Elena Rostova, General Manager
  > `</live_email>`
  > Output:

- **💡 Why This Works**:
  In just 4 compact examples, every false shortcut is broken:
  1. Name appears at the **start** (Jordan), at the **end with a job title stripped** (Kenji), as a **first name only** (Maya), and **completely absent** (`NONE`).
  2. Tone varies from polite to urgent all-caps without changing the calm extraction style.
  3. An explicit **non-issue compliment** (Maya → `ISSUE: NONE`) teaches the boundary for when *not* to invent a bug.

## 4. Ordering Effects, Label Balance & Diminishing Returns

Even when you pick great examples, **the order you paste them in shifts the model's predictions**:

1. **Recency Bias on the Final Example**: Because the last example sits right next to `<live_input>`, its label and structure exert the heaviest pull on token 1 of the answer. If Examples 1, 2, 3, and 4 all end with `URGENCY: HIGH`, the model enters `<live_input>` primed to predict `HIGH` on borderline cases.
2. **Rhythm / Alternation Lock-In**: If a 4-shot prompt alternates `TRUE`, `FALSE`, `TRUE`, `FALSE`, models measurably nudge ambiguous inputs toward `TRUE` simply to continue the alternating ABAB sequence!
3. **Label Space Starvation**: Never leave a valid output category completely undemonstrated if you have 3–4 categories, or the model will under-predict the unshown category. (When you have 15+ categories, define the full category table in instructions and use 4 diverse examples to show *how reasoning maps to format*, rather than pasting 45 examples.)

### The Few-Shot Diminishing Returns Curve

| Example Count | Accuracy & Consistency Gain | Token & Maintenance Cost | Verdict for Production |
|---|---|---|---|
| **0 (Zero-Shot)** | Baseline — often 85–98% when boundaries are crystal clear. | **Lowest cost** & zero example maintenance. | **Mandatory starting benchmark** for every prompt. |
| **1 (One-Shot)** | Locks output format fast, **high risk** of surface-feature bias. | Very low token cost. | Use **only** to demonstrate pure visual layout/template shape, never classification boundaries. |
| **3–5 (Sweet Spot)** | **Steepest accuracy jump** — enough contrast to break surface shortcuts and pin edge cases. | Moderate (typically 150–450 extra input tokens per call). | **Gold standard** for most structured extraction, triage, and tone-matching tasks. |
| **6–12 (Specialized)** | Small incremental gains on multi-class taxonomies with tricky overlaps. | High per-call token tax across high traffic. | Justified only when measured against a test set (see [Chapter 09](/prompt-engineering/09-iterative-refinement-and-prompt-testing)). |
| **20+ Static Examples** | Plateaus or **degrades** due to middle-context noise and contradictions. | Expensive, slow, and prone to stale rules rotting over time. | Stop pasting static walls; dynamically retrieve the 3 closest examples per query or fine-tune. |

## 5. Decoupling Tone From Meaning: A Support Triage Clinic

One of the hardest real-world classification bugs happens when customers write **minor complaints in furious ALL-CAPS** or **catastrophic business outages in calm, polite British understatement**. Watch how poorly chosen examples amplify that bug — and how contrastive examples cure it:

| Customer Message | Surface Emotion | True Operational Impact | Target Priority |
|---|---|---|---|
| *"UNACCEPTABLE!! The avatar upload cropped my profile photo 2 pixels off-center!! FIX NOW!!"* | Furious, ALL-CAPS, exclamation marks | Zero workflow blockage; purely cosmetic | `P3_LOW` |
| *"Good afternoon — quick heads-up that none of our 180 pharmacy terminals can submit prescriptions since 9am. Appreciate a look when able."* | Calm, polite, understated | Total clinical & revenue outage across 180 sites | `P1_CRITICAL` |

If your few-shot set only pairs angry `"URGENT!!"` messages with `P1_CRITICAL` and polite `"Quick question..."` messages with `P3_LOW`, the model learns **`Emotion = Priority`**. Including **one furious cosmetic `P3_LOW` example** and **one understated outage `P1_CRITICAL` example** — placed right near the end of your `<examples>` block — instantly forces attention heads to evaluate *operational blockage* instead of exclamation marks!

### Full Pro Prompt: Emotion-Decoupled Triage

> Classify the operational priority of `<live_ticket>` into `P1_CRITICAL`, `P2_DEGRADED`, or `P3_LOW` based strictly on **workflow blockage and user scope**, completely ignoring customer politeness, profanity, or capitalization.
>
> Output format (single line only):
> `PRIORITY: <label> | SCOPE_SIGNAL: <blocking impact in max 12 words>`
>
> `<examples>`
> Ticket: "UNACCEPTABLE!! The dark-mode toggle button is 2 pixels misaligned on Settings!! FIX THIS IMMEDIATELY!!"
> Output: `PRIORITY: P3_LOW | SCOPE_SIGNAL: Purely cosmetic alignment defect; zero workflow blockage.`
>
> Ticket: "Exporting annual PDF reports times out when date range exceeds 6 months; downloading two 6-month reports works fine."
> Output: `PRIORITY: P2_DEGRADED | SCOPE_SIGNAL: Feature failure on large ranges with confirmed manual workaround.`
>
> Ticket: "Good morning — polite heads-up that none of our 180 pharmacy terminals can submit prescriptions since 09:00 UTC. Appreciate a look."
> Output: `PRIORITY: P1_CRITICAL | SCOPE_SIGNAL: Total production prescription outage across 180 terminals; no workaround.`
> `</examples>`
>
> `<live_ticket>`
> Hey folks, sorry to bother you on a Friday afternoon, just noticed payroll direct-deposit batch approvals are returning a blank white screen for all 14 of our regional HR admins and cutoff is 5pm EST today.
> `</live_ticket>`
> Output:

Look at how effortlessly the model classifies that polite `"sorry to bother you"` message as `P1_CRITICAL`: Example 1 broke the `ALL-CAPS = P1` illusion, and Example 3 (sitting right at the recency peak!) proved that calm, polite multi-user blockage demands `P1_CRITICAL`.

## 💡 Tips & Tricks

- **Zero-Shot Benchmark Rule**: Never write a single few-shot example until you have run your best zero-shot prompt on at least 20 realistic inputs. Add examples **only** to cure specific failure patterns you actually observed — every example in your prompt should have a named job.
- **Hardest Contrast Last**: Place your sharpest "decoy-breaking" example (such as the calm, polite `P1_CRITICAL` outage or the sign-off name with a stripped job title) in the **final example slot** right before the live input, taking full advantage of recency attention.
- **Include One Abstention / Null Example**: Whenever your prompt has an escape hatch (`NONE`, `UNKNOWN`, `OUT_OF_SCOPE`), dedicate 1 of your 4 examples to demonstrating it. Models hate outputting `NONE` when every example they just read extracted a rich answer.
- **Match Example Length Distribution**: Keep example inputs within roughly the same order of magnitude as real live inputs. Three 8-word toy examples do a poor job preparing the model for messy 300-word call transcripts full of filler words (`"um"`, `"actually wait"`).
- **Exact Contract Mirroring**: Audit every character of your few-shot outputs whenever you edit your instructions! If your instructions say *"Maximum 8 words in `ISSUE:`"* while Example 2's `ISSUE:` has 12 words, the model will follow **what your examples do** over what your rules say.
- **Break Label Rhythms**: In a 4- or 5-shot classification prompt, avoid clean patterns like `A, B, A, B` or `LOW, MEDIUM, HIGH` in ascending order every time. Use irregular ordering (such as `MEDIUM, LOW, HIGH, LOW`) so sequential continuation bias never predicts the next label.

## ⚠️ Edge Cases & Gotchas

- **Examples Silently Override Updated Rules ("Prompt Rot")**: Six months after launch, a product manager updates the instruction rule from *"Classify refund requests over $100 as `MANAGER_REVIEW`"* to *"over $250"*, but forgets Example 3 still shows a `$150` refund labeled `MANAGER_REVIEW`. Models frequently follow the concrete demonstration over the updated prose rule!
  - *Fix*: Treat instructions and `<examples>` as a coupled unit — whenever a threshold or label definition changes, audit every single example line before publishing.
- **Counting & Quantity Drift in Few-Shot**: Showing 3 examples that each output a 3-bullet summary does **not** reliably enforce "always 3 bullets" on a 10-page input; models interpret few-shot lengths as "roughly short" unless an explicit numeric rule backs them up.
  - *Fix*: State exact numeric counts in prose instructions (`"Output exactly 3 bullet points"`) and make every example obey that exact count.
- **Data Leakage From Example Entities Into Live Outputs**: If Example 1 uses a vivid real-sounding entity like `"Acme Logistics — Account #99412"` and the live user input is vague or cut off (*"Check why my shipment is delayed"*), models occasionally hallucinate `#99412` or `Acme Logistics` into the live response!
  - *Fix*: Use obviously neutral placeholder markers in examples (or add an explicit rule: *"Never copy names, IDs, or facts from `<examples>` into the live output"*).
- **Wrapper Pollution in Simulated Assistant Turns**: Copying an actual chat reply into a few-shot demonstration without trimming *"Sure! Based on the review, I'd classify this as: MIXED"* trains the model to output that exact chatty prefix on every production call.
  - *Fix*: Strip every syllable of conversational wrapper from sample outputs — demonstrate **only** the raw target format.
- **One Giant Example Drowning Three Normal Ones**: Pasting one 1,500-word contract clause alongside two 40-word clauses skews attention overwhelmingly toward the 1,500-word example's label and vocabulary.
  - *Fix*: Trim few-shot inputs to minimal realistic excerpts (40–150 words) that preserve messy structure without hogging 80% of the prompt window.

## 🧠 Spot the Prompt Flaw

An e-commerce fraud-ops analyst deploys this 3-shot prompt to triage flagged orders into `CLEAR`, `HOLD_FOR_ID_CHECK`, or `CANCEL_FRAUD`:

> Review the order summary and output the exact decision (`CLEAR`, `HOLD_FOR_ID_CHECK`, or `CANCEL_FRAUD`) plus a one-line reason.
>
> Order 1: Billing ZIP 10001 matches Shipping ZIP 10001. Card holder name matches account name. 1 item ($45), 4-year customer history.
> Decision 1: Sure! Decision: `CLEAR` — Billing and shipping match on an established account.
>
> Order 2: Billing ZIP 94107, Shipping freight-forwarder warehouse in 33166. 6 gift cards + 3 laptops ($6,400), 4 failed cards tried in 90 seconds, new account created 3 minutes ago.
> Decision 2: Sure! Decision: `CANCEL_FRAUD` — High-velocity card testing to freight forwarder on brand-new account.
>
> Order 3: Billing ZIP 60611, Shipping hotel address in 89109. 8 luxury watches ($14,200), IP proxy mismatch, 6 declined cards before approval, new account.
> Decision 3: Sure! Decision: `CANCEL_FRAUD` — Multiple card declines, proxy IP, and high-value resale items on new account.
>
> Live Order: Billing ZIP 02115 (Boston), Shipping ZIP 98101 (Seattle residential apartment). 1 ergonomic keyboard ($165), card holder name matches 2-year customer account, 0 failed card attempts, note says "Buying for my sister's birthday."
> Live Decision:

In production, this prompt triggers two costly headaches: (1) downstream software expecting the first word to be `CLEAR`, `HOLD_FOR_ID_CHECK`, or `CANCEL_FRAUD` crashes on every reply, and (2) legitimate gift orders like the Live Order either get harshly canceled or cleared without ever using `HOLD_FOR_ID_CHECK` properly! Identify **three specific few-shot flaws** and write the corrected prompt.

<details>
<summary>Answer</summary>

### Why This Fails in Production

1. **Wrapper Pollution in Every Example Output**: All three sample outputs start with `"Sure! Decision: "` instead of starting directly with the valid label, training the model to emit `"Sure! Decision: ..."` every single time and breaking strict prefix parsers.
2. **Undemonstrated Middle Category (`HOLD_FOR_ID_CHECK` Starvation)**: Zero examples demonstrate `HOLD_FOR_ID_CHECK`, while the final two consecutive examples both output `CANCEL_FRAUD` (creating recency bias toward `CANCEL_FRAUD`). The model has zero calibration for where legitimate cross-city shipping or moderate mismatches belong.
3. **Correlated Extreme Polarity Only**: Order 1 is 100% spotless ($45) and Orders 2–3 are extreme multi-card crime rings ($6,400–$14,200). Because ZIP mismatch *only* ever appeared inside `CANCEL_FRAUD` examples, a normal $165 birthday gift shipped to another ZIP shares a surface feature exclusively with `CANCEL_FRAUD`!

### Corrected Pro Few-Shot Prompt

> Classify the order inside `<live_order>` into exactly one action using these rules:
> - `CLEAR`: Established account with zero card-testing failures, reasonable item count, and either matching address OR normal single-item residential gift delivery.
> - `HOLD_FOR_ID_CHECK`: Mixed signals (such as high-dollar electronics to a new/unverified address or hotel, or 1–2 card retries) WITHOUT multi-card velocity abuse.
> - `CANCEL_FRAUD`: Clear abuse indicators (3+ rapid declined cards, freight-forwarder + bulk resale goods/gift cards, or anonymized proxy + high-dollar luxury items on a brand-new account).
>
> Output format (one single line, starting directly with the uppercase label — no preamble):
> `<LABEL> | < concise factual reason, max 16 words>`
>
> `<examples>`
> Order: Billing ZIP 94107, Shipping freight-forwarder 33166. 6 gift cards + 3 laptops ($6,400), 4 failed cards in 90 seconds, 3-minute-old account.
> Output: `CANCEL_FRAUD | Rapid multi-card testing for bulk gift cards and laptops to freight forwarder.`
>
> Order: Billing ZIP 30309, Shipping residential ZIP 78701. 1 coffee grinder ($110), 3-year customer, 0 failed cards, gift note included.
> Output: `CLEAR | Single moderate-value residential gift on established 3-year account with zero card failures.`
>
> Order: Billing ZIP 60611, Shipping Marriott Hotel 89109. 1 MacBook Pro ($2,499), 6-month-old account, 1 expired-card retry before approval.
> Output: `HOLD_FOR_ID_CHECK | High-value laptop shipping to hotel address after card retry requires quick buyer verification.`
> `</examples>`
>
> `<live_order>`
> Billing ZIP 02115 (Boston), Shipping ZIP 98101 (Seattle residential apartment). 1 ergonomic keyboard ($165), card holder name matches 2-year customer account, 0 failed card attempts, note says "Buying for my sister's birthday."
> `</live_order>`
> Output:

Now all three labels are defined and demonstrated cleanly with zero `"Sure!"` pollution, residential gift shipping is explicitly contrasted against hotel high-value shipping (`HOLD_FOR_ID_CHECK`), and the Live Order maps cleanly to `CLEAR`.

</details>
