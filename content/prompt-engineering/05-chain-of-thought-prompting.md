---
title: "05 — Chain-of-Thought Prompting"
description: "How externalizing intermediate steps creates working memory in the token stream, when zero-shot vs. few-shot reasoning scaffolds help or hurt, separating scratchpads from final answers, and why fluent reasoning can still be dead wrong."
section: "Foundations"
tags: ["chain", "of", "thought", "prompting"]
---

# 05 — Chain-of-Thought Prompting

Imagine asking a friend to multiply 47 by 83 in their head while forbidding them from writing anything down or muttering out loud. They might blurt out an educated guess within two seconds—and get the middle digits wrong. Now hand them a napkin and a pen. They have not suddenly grown a bigger brain; they simply have an external scratchpad where each partial product stays visible while they compute the next step.

Large language models face the exact same bottleneck, for a strict architectural reason you learned in [01 — Introduction & How LLMs Work](/prompt-engineering/01-introduction-and-how-llms-work). A Transformer performs a fixed amount of computation per generated token. When you force the model to jump straight from a multi-step problem to a one-word verdict (`APPROVED` or `DENIED`), every intermediate deduction has to happen silently inside a single forward pass. **Chain-of-Thought (CoT) prompting** hands the model a napkin: by instructing it to write out intermediate steps *before* stating a conclusion, each generated line becomes literal context that subsequent tokens attend to. In this chapter, you will master how to design reasoning scaffolds that genuinely improve accuracy, how to separate messy scratchpads from clean deliverables, when step-by-step prompting actually makes answers *worse*, and how to guard against the dangerous "fluent-but-wrong" failure mode.

::request-flow{steps="Problem Statement/Intermediate Scratchpad/Verification Check/Final Verdict" actions="Decompose,Attend,Commit" notes="Read the prompt rules and raw facts without committing to an early yes/no token.|Write explicit sub-steps into the token stream so each deduction becomes visible working memory.|Compare intermediate values against every stated threshold before choosing a conclusion.|Emit the final answer in a clean, bounded block conditioned on the completed reasoning trace."}
::

## Quick Prediction

Look at these two nearly identical prompts for an order-refund support triage task. Both ask for reasoning and a verdict—only the *order* changes. Which prompt produces more accurate verdicts across 500 tricky refund requests, and why?

**Prompt A**

> Decide whether this customer qualifies for a refund (`ELIGIBLE` or `INELIGIBLE`), then explain your step-by-step reasoning against our 30-day unopened-item policy.
>
> Customer ticket: "Bought the espresso grinder on March 2. Opened the box on March 18 to check the color, never plugged it in, requesting refund today on March 29."

**Prompt B**

> Check the customer ticket step by step against each requirement of our 30-day unopened-item policy. After completing all checks, state your final verdict (`ELIGIBLE` or `INELIGIBLE`).
>
> Customer ticket: "Bought the espresso grinder on March 2. Opened the box on March 18 to check the color, never plugged it in, requesting refund today on March 29."

<details>
<summary>Check your reasoning</summary>

**Prompt B wins decisively.** Because language models generate left-to-right one token at a time (autoregressively), any token already written is permanent history.

In **Prompt A**, the very first content token the model must predict is `[ELIGIBLE]` or `[INELIGIBLE]`. At that instant, zero reasoning tokens exist yet! Seeing "March 2 to March 29" (within 30 days) and "never plugged it in," the model often blurts out `ELIGIBLE`—and then spends the rest of its explanation rationalizing why "opened the box just to check the color" supposedly counts as unopened. Reasoning placed *after* the answer is post-hoc rationalization, not computation.

In **Prompt B**, the model first writes `1. Time window: March 2 to March 29 is 27 days (passes 30-day rule). 2. Condition: Customer states "Opened the box on March 18" (violates unopened-item rule).` When it finally predicts the verdict token, its attention heads read its own written note `"violates unopened-item rule"` and reliably output `INELIGIBLE`.

</details>

---

## 1. How Chain-of-Thought Actually Works Under the Hood

Beginners often talk about Chain-of-Thought as telling the model to "think harder" or "slow down." Models do not have an effort dial. Every token takes roughly the same matrix multiplications whether the model is writing poetry or auditing an invoice.

What changes with Chain-of-Thought is **where intermediate state lives**:

| Mode | What Conditions the Answer Token | Failure Signature |
|---|---|---|
| **Direct Answering (No CoT)** | Prompt tokens only (1 forward pass of depth) | Fast intuition traps; skips hidden exclusions; drops carries in multi-step math |
| **Post-Hoc Explanation (Answer → Why)** | Prompt tokens for the answer; answer token biases the explanation | Confident wrong verdict followed by lawyer-like defense of the mistake |
| **Chain-of-Thought (Steps → Answer)** | Prompt tokens **plus** every generated step in the scratchpad | Higher multi-step accuracy; exposes exact step where logic diverges |

Let us watch this difference on a realistic healthcare billing audit prompt.

**❌ Weak Prompt**

> Does this physical therapy claim pass coverage rules? Reply YES or NO only.
>
> Policy: Covers up to 12 visits per calendar year after a $150 deductible is met. Co-pay is $30 per covered visit. Out-of-network clinics require prior authorization on file.
>
> Claim: Patient has completed 9 visits this year, paid $180 toward deductible so far, visited Pine Ridge Rehab (out-of-network) yesterday, referral letter from primary doctor attached, no prior authorization number listed.

**🔎 What the Model Sees & Predicts**

Forced to emit `[YES]` or `[NO]` immediately, attention lights up on strong positive matches: `9 visits` vs `12 visits` (pass), `$180` vs `$150 deductible` (pass), and `referral letter... attached` (semantically close to authorization in medical text). Without a scratchpad step to distinguish a *referral letter* from *prior authorization*, the probability of `[YES]` spikes and produces a costly false approval.

**✅ Pro Prompt**

> Evaluate whether the physical therapy claim below passes every policy rule.
>
> Follow these exact steps before giving your decision:
> 1. **Visit Limit Check**: Compare year-to-date visits plus this visit against the annual cap.
> 2. **Deductible Check**: Compare deductible paid so far against the required threshold.
> 3. **Network & Authorization Check**: State whether the clinic is in-network or out-of-network, and verify whether an explicit prior authorization number (not merely a physician referral) is on file.
> 4. **Final Decision**: Output `DECISION: PASS` only if Steps 1, 2, and 3 all pass; otherwise output `DECISION: DENY`.
>
> ---
> Policy: Covers up to 12 visits per calendar year after a $150 deductible is met. Co-pay is $30 per covered visit. Out-of-network clinics require prior authorization on file.
>
> Claim: Patient has completed 9 visits this year, paid $180 toward deductible so far, visited Pine Ridge Rehab (out-of-network) yesterday, referral letter from primary doctor attached, no prior authorization number listed.

**💡 Why This Works**

By breaking the evaluation into three named checkpoints, Step 3 forces the model to generate tokens explicitly contrasting `"referral letter attached"` with `"no prior authorization number listed"` before Step 4 ever runs. Once the words `"Fails Step 3"` exist in the visible context window, predicting `DECISION: DENY` becomes a trivial continuation rather than a multi-hop leap.

---

## 2. Zero-Shot CoT vs. Structured Scaffolds vs. Few-Shot CoT

Not all step-by-step instructions carry the same control. Pros choose from three escalating levels of reasoning guidance depending on how predictable the reasoning path needs to be.

### Level 1: Zero-Shot Trigger ("Think step by step")

Adding a single sentence such as *"Think through this step by step before giving your final answer"* unlocks reasoning with almost zero prompt tokens. However, you surrender control over *which* steps the model chooses. On an inventory problem, it might round `52.54` units up on one run and down on the next.

### Level 2: Named Domain Rubric (Structured Zero-Shot CoT)

Instead of generic "step by step," you prescribe the exact domain sequence—just as we did with **Visit Limit → Deductible → Network & Authorization** above. You get consistent audit trails without paying the token cost of full worked examples.

### Level 3: Few-Shot CoT (Worked Reasoning Demonstrations)

When domain conventions are subtle—such as prorating SaaS subscriptions or handling rounding rules—telling is weaker than showing (building directly on [03 — Zero-Shot & Few-Shot Prompting](/prompt-engineering/03-zero-shot-and-few-shot-prompting)). You provide 1–3 worked examples that demonstrate the exact intermediate calculation style.

**✅ Pro Prompt (Few-Shot CoT for Prorated Billing Disputes)**

> Calculate the net credit owed to the customer. Follow the exact step-by-step format shown in the example.
>
> Example Ticket:
> "Team upgraded from 5 seats ($20/seat/month) to 8 seats halfway through a 30-day billing cycle (15 days left), then removed 2 seats with 10 days left in the cycle. They were charged $160 upfront on upgrade day."
>
> Example Work:
> - Base plan already paid for Days 1–30: 5 seats × $20 = $100 (covers 5 seats all month).
> - Upgrade charge expected for 3 added seats over remaining 15/30 days: 3 × $20 × 0.5 = $30.
> - Actual upfront charge collected on upgrade day: $160 (overcharged by $160 - $30 = $130 if base was already paid, OR wait—check whether $160 replaced full month: 8 × $20 = $160 full-month rate charged instead of prorated $30 delta).
> - Seat reduction credit for 2 removed seats over final 10/30 days: 2 × ($20 / 30) × 10 = $13.33.
> - Net credit owed: ($160 collected - $30 prorated upgrade delta) + $13.33 reduction credit = $143.33.
> - Final Answer: CREDIT $143.33
>
> ---
> Live Ticket:
> "Customer paid $90 on Day 1 for 3 seats ($30/seat/month, 30-day month). On Day 11 (20 days remaining), they added 3 more seats and were accidentally billed a full $180. No other changes."
>
> Live Work:

**💡 Why This Works**

Notice how the worked example teaches two things simultaneously: **arithmetic granularity** (writing `20 / 30` explicitly instead of guessing mental fractions) and **domain accounting logic** (spotting when a billing bug charged a full-month replacement rate instead of a prorated delta).

---

## 3. Separating Scratchpad Reasoning from Clean Deliverables

A classic beginner frustration happens the moment you combine Chain-of-Thought with strict formatting rules (which we will expand in [07 — Output Formatting & Structured Data](/prompt-engineering/07-output-formatting-and-structured-data)). If a downstream dashboard or human inbox expects a crisp two-line summary, dumping 300 words of messy self-talk directly into the customer reply ruins the experience. Yet if you forbid the model from writing anything except the final summary, multi-step accuracy plummets!

The solution is the **Scratchpad Separation Pattern**: give the model a dedicated reasoning zone enclosed in clear tags, followed by a strictly delimited final answer zone.

**❌ Weak Prompt**

> Think step by step about whether this vendor clause violates our liability cap, but ONLY output a one-sentence summary for our legal tracker. Do not include any extra text!

**🔎 What the Model Sees & Predicts**

You just gave two mutually contradictory instructions. If the model obeys *"ONLY output a one-sentence summary,"* it gets zero scratchpad tokens—destroying the entire benefit of Chain-of-Thought. If it obeys *"Think step by step,"* it pollutes your legal tracker with half a page of rambling notes.

**✅ Pro Prompt**

> Review the vendor contract clause below against our company standard: mutual liability cap must be at least 12 months of fees paid, and data-breach indemnification cannot be excluded from super-caps.
>
> Structure your response in two exact blocks:
>
> [SCRATCHPAD]
> Write out:
> 1. What cap multiplier or dollar amount the clause sets.
> 2. Which carve-outs or exclusions apply to data breaches.
> 3. Whether each half meets or violates our standard.
> [/SCRATCHPAD]
>
> [TRACKER_ENTRY]
> One sentence (maximum 25 words) starting with `STATUS: COMPLIANT —` or `STATUS: REDLINE REQUIRED —` stating the exact business risk. Nothing may appear after `[/TRACKER_ENTRY]`.
> [/TRACKER_ENTRY]
>
> ---
> Vendor Clause: "Each party's aggregate liability shall not exceed total fees paid in the preceding six (6) months; provided, however, that neither party shall bear liability for indirect damages or third-party unauthorized data access."

**💡 Why This Works**

Both needs are satisfied in a single generation. Inside `[SCRATCHPAD]`, the model has breathing room to catch *both* traps (`six (6) months` < 12 months, and `unauthorized data access` quietly excluding data-breach liability). Then your workflow or human reviewer simply reads `[TRACKER_ENTRY]`—and retains `[SCRATCHPAD]` in audit logs whenever someone asks *why* a contract was flagged.

*(Note: When accuracy and format strictness are both mission-critical, pros also split this into a **Two-Prompt Pipeline**—Prompt 1 reasons freely with zero formatting pressure, and Prompt 2 reads Prompt 1's conclusion and formats it cleanly. You will master multi-step pipelines in [10 — Decomposition & Task Breakdown](/prompt-engineering/10-decomposition-and-task-breakdown).)*

---

## 4. Prompted CoT vs. Native Reasoning Models (Extended Thinking)

Modern frontier models increasingly offer built-in **Extended Thinking** or **Reasoning Modes**—where the model was trained via reinforcement learning to explore hypotheses, backtrack when stuck, and verify intermediate conclusions inside a dedicated internal thinking block before emitting its visible response.

Newcomers frequently confuse prompted Chain-of-Thought with native Extended Thinking, leading to wasted tokens or conflicting instructions. Here is how pros distinguish them:

| Dimension | Prompted Chain-of-Thought | Native Extended Thinking / Reasoning Mode |
|---|---|---|
| **Where reasoning lives** | Directly in the visible reply (unless wrapped in scratchpad tags) | Dedicated internal thinking channel prior to the user-facing response |
| **Adaptivity** | Runs rigidly every time you ask for it, even on trivial inputs | Model dynamically expands thinking on hard puzzles and stays brief on easy ones |
| **Backtracking skill** | Rarely self-corrects mid-sentence once it commits to a faulty step | Specifically trained to notice dead ends ("Wait—let me re-check that date...") |
| **When you STILL need prompt scaffolds** | Always—your prompt defines the steps | Whenever business rules require a **specific institutional checklist** the model cannot guess |

The pro takeaway: if you are using a model with native reasoning enabled, **stop adding generic phrases like *"Think step by step, take a deep breath, and show your work."*** Doing so either forces the model to repeat its internal thinking a second time in the final output (doubling latency and token cost) or fights its trained search strategy. Instead, specify **what domain criteria must be verified** (e.g., *"Verify all three eligibility thresholds: credit floor, debt-to-income ratio, and loan-to-income multiple"*), and let the native reasoning engine decide how deeply to deliberate.

---

## 5. When Chain-of-Thought Hurts: Overthinking & Latency Tax

Adding *"Think step by step"* to every prompt is the mark of an amateur. On tasks that rely on fast pattern recognition, tone, or direct lookup rather than multi-step deduction, Chain-of-Thought actively degrades results:

1. **Simple Classification Overthinking**: Ask a model to classify `"Arrived two days early, works fine I guess"` as `POSITIVE`, `NEGATIVE`, or `NEUTRAL`. Direct classification reliably picks `POSITIVE` (or `NEUTRAL`). Force 200 words of step-by-step analysis, and the model starts dissecting `"I guess"` as latent disappointment, talking itself into `NEGATIVE`.
2. **Tone & Creative Stiffness**: Asking a model to reason step by step before writing empathetic condolence copy or natural dialogue often produces robotic, over-engineered prose that hits every bullet point like an assembly manual.
3. **Token & Latency Multiplication**: Generating 250 tokens of scratchpad before a 1-token label multiplies output cost and response wait time by 100×–250×. At 50,000 support tickets a day, unnecessary CoT burns budget and ruins live chat responsiveness.

Use this decision rule before adding CoT:
- **Does a skilled human need scratch paper, a checklist, or multiple cross-references to answer accurately?** → **Use CoT.**
- **Can a skilled human answer accurately in under two seconds at a glance?** → **Skip CoT** (use direct classification or few-shot examples instead).

---

## 6. The "Fluent But Wrong" Trap: Why Reasoning Traces Are Not Proof

Here is the single most dangerous illusion in prompt engineering: **a crystal-clear, confident step-by-step explanation can still contain a fatal error—and once an early step goes wrong, every later step faithfully compounds it.**

Consider this mortgage pre-qualification prompt:

**❌ Deceptively Reasonable Prompt**

> Determine whether this applicant qualifies for pre-approval. Think step by step through every rule, then conclude `APPROVED` or `DENIED`.
>
> Rules:
> 1. Credit score at least 680.
> 2. Monthly debt-to-income ratio (existing monthly debt divided by gross monthly income) strictly below 36%.
> 3. Requested loan amount at most 5 times annual gross income.
>
> Applicant: Credit score 715. Annual gross income $58,000. Existing monthly debt $1,150. Requested loan $340,000.

**🔎 What Can Go Wrong in the Reasoning Trace**

Remember from [01 — Introduction & How LLMs Work](/prompt-engineering/01-introduction-and-how-llms-work) that numbers tokenize into subword chunks like `[58] [,] [000]` and `[340] [,] [000]`. Occasionally, a non-tool-assisted model writes a trace that looks completely authoritative:
- *Step 1: Credit score is 715, which is >= 680. (Pass)*
- *Step 2: Monthly income is $58,000 / 12 = $4,833.33. DTI is $1,150 / $4,833.33 = 23.8%, which is < 36%. (Pass)*
- *Step 3: Maximum loan at 5× income: 5 × $58,000 = $390,000. Requested loan $340,000 is <= $390,000. (Pass)*
- *Final Verdict: APPROVED.*

A busy human reviewer skims the neat bullet points, sees three `(Pass)` markers, and rubber-stamps the loan. Yet `5 × 58,000` is **$290,000**, not `$390,000` (`340,000 / 58,000 = 5.86×`)! Once the token `[390]` slipped out in Step 3, the comparison `$340,000 <= $390,000` and the verdict `APPROVED` were 100% logically consistent *with the mistake*.

**✅ Pro Prompt Fix (Digit-by-Digit Anchor + Tool Boundary Awareness)**

> Audit this mortgage pre-approval application against all three rules.
>
> In your `[WORK]` block, break every multiplication and division into explicit tens-of-thousands and thousands components so arithmetic cannot slip (for example: `5 × 58,000 = (5 × 50,000) + (5 × 8,000) = 250,000 + 40,000 = 290,000`), then write the explicit inequality (`340,000 <= 290,000 → FALSE`) before marking PASS or FAIL.
>
> Conclude with `[VERDICT] APPROVED [/VERDICT]` or `[VERDICT] DENIED [/VERDICT]`.

**💡 Why This Works (and Where Prompts Stop)**

Forcing distributive breakdown (`250,000 + 40,000 = 290,000`) dramatically lowers mental-carry hallucinations in pure-text prompts because `[5] × [50]` and `[5] × [8]` are high-frequency multiplication table facts in pretraining data. **Even more importantly**, a Staff Prompt Engineer knows when *not* to rely on text prediction for high-stakes math at all: in production lending, accounting, or dosing workflows, use the prompt to extract structured fields and hand exact arithmetic to a deterministic calculator tool (which you will design in [13 — Tool Use & Function Calling](/prompt-engineering/13-tool-use-and-function-calling)). Treat CoT as a reasoning and judgment aid, never as an infallible calculator.

---

## 💡 Tips & Tricks

- **Scaffold Specificity**: Replace generic *"Think step by step"* with named domain checkpoints (*"First identify the governing jurisdiction, second check the statute of limitations date, third verify standing"*). Domain checklists prevent the model from spending 200 tokens analyzing irrelevant details.
- **Attention Placement**: Always demand the reasoning block **before** the verdict block. Any justification placed after a stated answer cannot influence that answer and only trains human reviewers into false confidence.
- **Token Economy**: Bound your scratchpads explicitly (*"Reason in at most 4 concise bullet points inside `[SCRATCHPAD]`"*). Unbounded CoT easily consumes 800+ tokens on edge cases, driving up cost and risking output cutoff before the final answer ever appears.
- **Debugging X-Ray**: Even if your production prompt must run without CoT for sub-second speed, temporarily turn on `[SCRATCHPAD]` during prompt development. Reading *how* the model misinterprets an ambiguous phrase reveals the exact rule you need to tighten in [04 — Clarity & Specificity](/prompt-engineering/04-clarity-and-specificity).
- **Calibration**: Give the scratchpad an explicit ambiguity escape hatch (*"If a required figure is missing from the source text, write `MISSING: <field>` in Step 1 and output `INSUFFICIENT_DATA` rather than estimating"*). Without permission to halt, CoT will invent plausible bridge assumptions to finish the chain.
- **Verification Pairing**: On high-stakes judgment calls, sample 3 independent CoT runs and compare whether their intermediate numbers and verdicts agree—a technique formalized in [11 — Self-Consistency & Verification](/prompt-engineering/11-self-consistency-and-verification).

---

## ⚠️ Edge Cases & Gotchas

- **Early-Error Lock-In (Snowballing)**: Because each step in CoT becomes ground-truth context for the next step, a tiny misreading in Step 1 rarely gets questioned in Step 4—the model builds an internally coherent castle on a broken foundation. *Fix*: Add an explicit self-audit line right before the final tag: *"Step 4 — Re-read the raw numbers from the original input and confirm none were misquoted in Steps 1–3."*
- **Output Budget Truncation**: If a response limit is set tightly (say, 300 tokens) and a tricky input triggers a 350-token CoT monologue, generation cuts off mid-sentence before `[FINAL_ANSWER]` is ever written. *Fix*: Cap the maximum word count per reasoning step (*"max 15 words per bullet"*) and ensure output budgets accommodate worst-case reasoning length.
- **Missing-Premise Confabulation**: When a puzzle lacks enough facts to be solved (e.g., asking for net profit when revenue is given but expenses are omitted), *"Think step by step"* often pressures the model into assuming an "industry-standard 20% margin" so it can complete the steps. *Fix*: Make Step 1 a **Data Completeness Check** that halts calculation if any required variable is absent.
- **Double-Reasoning Tax on Thinking Models**: Prompting *"Write a detailed 10-step chain of thought"* on a model that already runs native Extended Thinking forces two full reasoning passes—one hidden, one visible—doubling latency for zero accuracy gain. *Fix*: On native reasoning models, specify *what constraints must hold* rather than micromanaging prose thinking verbosity.
- **Sycophantic Hint Leakage**: If the user's question contains a leading hunch (*"I think Plan B is cheaper—can you calculate step by step to check?"*), CoT steps subtly bend rounding or fee interpretations to land on Plan B (see [06 — Role & Persona Prompting](/prompt-engineering/06-role-and-persona-prompting)). *Fix*: Strip user hypotheses from evaluation prompts or instruct: *"Evaluate all options neutrally before comparing against any user preference."*
- **Few-Shot Step-Count Rigidity**: If all three of your Few-Shot CoT examples happen to take exactly 3 steps and conclude `DENIED`, the model may force a 5-step problem into 3 cramped steps or bias toward `DENIED`. *Fix*: Vary both the number of reasoning steps (e.g., 2 steps, 4 steps, 3 steps) and the final outcomes across your few-shot demonstrations.

---

## 🧠 Spot the Prompt Flaw

A healthcare compliance team deploys the following prompt to audit clinical trial volunteer eligibility from intake notes. Despite asking for detailed step-by-step reasoning, it approves 14% of ineligible applicants in testing—and every wrong approval comes with a persuasive explanation! Find the **three structural flaws** in this prompt.

> Review the volunteer intake note below for Study-9 (hypertension trial).
>
> First, state `ELIGIBLE` or `INELIGIBLE` on Line 1 so our intake dashboard can parse the first word immediately.
> Second, think step by step in detail to verify all study rules:
> - Age between 40 and 70 inclusive.
> - Average systolic blood pressure between 140 and 179.
> - No beta-blocker medication changes within the past 60 days.
>
> Volunteer Note: "Male, DOB makes him 68. Home BP log readings this week: 138, 144, 150. Switched from metoprolol 25mg to 50mg six weeks ago per cardiologist. Feeling great and eager to join!"

<details>
<summary>Answer</summary>

Here are the **three flaws** working together to cause silent compliance failures:

1. **Fatal Answer-First Ordering**: Asking for `ELIGIBLE` or `INELIGIBLE` on **Line 1** before the step-by-step check destroys Chain-of-Thought completely. When predicting Line 1, the model sees age `68` (inside 40–70), readings `144, 150` (inside 140–179), and `"six weeks ago"` (which superficially looks harmless until converted to days). Once it commits to `ELIGIBLE` on Line 1, its subsequent "step-by-step check" rationalizes why six weeks is "close enough" or miscomputes the average of `138, 144, 150`.
2. **Hidden Unit & Arithmetic Hops Left Unscaffolded**: Two traps require explicit conversion:
   - Average BP of `138, 144, 150` is `(138 + 144 + 150) / 3 = 432 / 3 = 144` (actually passes: `144` is in `140–179`, even though `138` alone looked low!).
   - `"Six weeks ago"` for **metoprolol** (a beta-blocker!) equals `6 × 7 = 42 days`, which **violates** the 60-day stability rule (`42 < 60`). Without forcing explicit unit conversion (`weeks → days`) and medication class lookup (`metoprolol → beta-blocker`) first, intuition misses the 42-vs-60 failure.
3. **No Missing-Data / Medication-Class Anchor**: The prompt assumes the model will flag metoprolol as a beta-blocker and convert weeks to days automatically rather than requiring those exact checks.

**Corrected Pro Prompt:**

> Audit the volunteer intake note below for Study-9 eligibility.
>
> Complete every verification step inside `[AUDIT_STEPS]` **before** writing the dashboard status tag:
>
> [AUDIT_STEPS]
> - **Step 1 (Age)**: Extract age and check `40 <= age <= 70`.
> - **Step 2 (Mean Systolic BP)**: List all systolic readings, sum them explicitly, divide by count, and check `140 <= mean <= 179`.
> - **Step 3 (Beta-Blocker 60-Day Stability)**: List every medication mentioned, state whether it is a beta-blocker, convert any time expressions (weeks/months) into **exact days** (`1 week = 7 days`), and check whether any dose or drug change occurred `< 60 days` ago. If uncertain or undocumented, mark `NEEDS_VERIFICATION`.
> [/AUDIT_STEPS]
>
> [DASHBOARD_STATUS]
> Output exactly one token—`ELIGIBLE`, `INELIGIBLE`, or `NEEDS_VERIFICATION`—based strictly on whether Steps 1–3 all passed.
> [/DASHBOARD_STATUS]

With `[AUDIT_STEPS]` placed first, Step 3 writes `metoprolol (beta-blocker) dose doubled 6 weeks ago = 6 × 7 = 42 days; 42 < 60 → FAIL`, and `[DASHBOARD_STATUS]` cleanly emits `INELIGIBLE` every time.

</details>
