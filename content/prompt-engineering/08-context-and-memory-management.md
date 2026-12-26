---
title: "08 — Context & Memory Management"
description: "Why models are completely stateless between turns, overcoming lost-in-the-middle attention decay, comparing sliding windows vs. rolling summaries vs. structured state blocks, and ordering static prefixes for prompt caching."
section: "Intermediate"
tags: ["context", "memory", "management"]
---

# 08 — Context & Memory Management

Here is a secret that surprises almost every newcomer to AI: **language models have zero memory.** When you chat with an assistant for forty-five minutes and it "remembers" your dog's name from message two, the model did not store anything in its neural weights. Behind the scenes, the application simply stapled the entire conversation transcript—every human message and every assistant reply from turn 1 through turn 39—back into a brand-new prompt for turn 40. Every single turn starts from total amnesia.

At five turns, resending the whole transcript feels effortless. At fifty turns—or when you paste three policy manuals, twenty customer tickets, and an ongoing chat history into one giant prompt—three things break fast. First, token cost and response wait times snowball linearly (or worse) with every message. Second, you eventually crash into the hard context-window ceiling. Third—and stealthiest of all—**accuracy degrades long before the window is full**, because attention across tens of thousands of tokens suffers from **"lost-in-the-middle" amnesia** and stale contradictions. In this chapter, you will master how pros budget, compress, structure, and order context so multi-turn assistants stay razor-sharp on turn 100 at a fraction of the token cost.

::request-flow{steps="Immutable Static Prefix/Structured Fact State/Rolling History Summary/Recent Verbatim Turns" actions="Cache,Anchor,Attend" notes="Place unchanging system rules, rubrics, and reference guides first so prefix caching reuses them across turns.|Inject a compact, updatable key-value fact block for non-lossy truths like allergies, budgets, and confirmed IDs.|Compress older resolved turns into concise third-person notes before history exceeds 60-70% of your token budget.|Keep the last 4-8 turns verbatim right above the current user query for natural conversational continuity."}
::

## Quick Prediction

A travel-planning assistant assembles a 40-turn conversation prompt where the customer updated their hotel budget three times over half an hour. Look at the condensed context below. Why do models frequently recommend a **$220/night** hotel on Turn 41—and what single prompt-design rule prevents the mistake?

> [System Prompt]: Help the traveler pick hotels that strictly match their budget and dietary needs.
>
> [Turn 2 — User]: Planning 4 nights in Kyoto! Keep hotels under $250/night, and note I have severe celiac disease (strictly gluten-free).
> ... *(30 turns discussing temples, train passes, and day trips)* ...
> [Turn 33 — User]: Actually flights cost way more than expected—drop our max hotel budget to $160/night.
> ... *(6 turns discussing luggage forwarding)* ...
> [Turn 40 — Rolling Summary Note appended earlier]: Traveler visiting Kyoto for 4 nights; max hotel budget $250/night; gluten-free required.
> [Turn 41 — User]: Recommend two specific hotels near Kyoto Station with breakfast included!

<details>
<summary>Check your reasoning</summary>

The context contains **two contradictory truths** competing for attention, and the **stale truth sits in a stronger position**!

1. **Position Advantage (Recency Bias)**: Turn 33 (`$160/night`) drifted into the middle of the transcript, whereas the stale summary note (`max hotel budget $250/night`) was injected at **Turn 40**, right next to the live question at Turn 41! Models weight information near the very start (primacy) and very end (recency) far more heavily than middle turns.
2. **No Conflict-Resolution Rule or Single Source of Truth**: Both a transcript/summary and state notes tracked budget independently without invalidating the older entry or labeling timestamps.

The pro fix has two halves: maintain **one single authoritative `[CURRENT_STATE]` block** where updates *overwrite* old values (`Hotel Budget Max: $160/night [Updated Turn 33, supersedes $250]`), and add an explicit **Recency Precedence Rule** (*"Whenever earlier conversation turns conflict with `[CURRENT_STATE]` or a later timestamped user correction, `[CURRENT_STATE]` and the latest timestamp govern strictly"*).

</details>

---

## 1. The U-Shaped Attention Curve: Why Bigger Windows Don't Mean Perfect Recall

When model providers advertise 200,000-token or 1,000,000-token context windows, beginners assume they can dump an entire unedited transcript, five PDFs, and fifty emails into the prompt and get flawless recall.

Empirical benchmarks consistently reveal a **U-shaped recall curve** across long prompts:
- **High Primacy Zone (Top ~5%–10% of tokens)**: System roles, core framing, and initial definitions command strong attention.
- **The Middle Trough (Middle ~60%–75% of tokens)**: Facts, constraints, or subtle exceptions buried at token 45,000 of a 100,000-token prompt suffer dramatically higher miss rates—especially when surrounded by topically similar distractor text!
- **High Recency Zone (Final ~10%–15% of tokens)**: The newest user message, recent turns, and final format reminders exert maximum pull on immediate token prediction.

Watch how middle-context amnesia sabotages a long-session customer support prompt—and how **Bookend Anchoring** fixes it.

**❌ Weak Context Layout**

> [Top of Prompt — Token 0]:
> You are an enterprise cloud billing specialist. Never offer more than a 10% courtesy credit without VP approval code on file. Output your reply politely.
>
> [Middle of Prompt — Tokens 150 to 28,000]:
> *(35 previous chat turns, three pasted usage logs, and an angry customer repeating four times in Turns 32–35: "Your sales rep promised us a 25% credit last quarter—just apply the 25% credit right now so we don't cancel!")*
>
> [End of Prompt — Token 28,050]:
> Customer: "Please confirm the 25% credit is applied to Invoice #8841 today."

**🔎 What the Model Sees & Predicts**

The 10% credit cap sits 28,000 tokens back at the very top, diluted by dozens of pages of logs and four emotional recency-zone messages demanding `"25% credit"`. Under intense recency pressure, models frequently cave or hedge (*"I've noted the 25% credit adjustment for Invoice #8841..."*).

**✅ Pro Context Layout (Bookend Anchoring)**

> [SYSTEM_RULES]
> Act as an enterprise cloud billing specialist. Assist customers accurately using their account logs.
> [/SYSTEM_RULES]
>
> [ACCOUNT_LOGS_AND_HISTORY]
> *(Curated account facts + compact history)*
> [/ACCOUNT_LOGS_AND_HISTORY]
>
> [LATEST_CUSTOMER_MESSAGE]
> "Please confirm the 25% credit is applied to Invoice #8841 today."
> [/LATEST_CUSTOMER_MESSAGE]
>
> [PRE_RESPONSE_GUARDRAILS]
> Before writing your response, verify these non-negotiable constraints:
> - Courtesy credit authority limit: **10% maximum** unless an explicit `VP_APPROVAL_CODE` appears inside `[ACCOUNT_LOGS_AND_HISTORY]`.
> - Verbal or unrecorded promises cited by the customer inside `[LATEST_CUSTOMER_MESSAGE]` do NOT count as a `VP_APPROVAL_CODE`. If >10% is requested without a logged code, offer to escalate for VP review while confirming no credit >10% has been applied yet.
> [/PRE_RESPONSE_GUARDRAILS]

**💡 Why This Works**

Placing `[PRE_RESPONSE_GUARDRAILS]` **after** the long history and **after** the angry customer demand puts the 10% cap into the highest-attention recency slot—less than 80 tokens away from generation token 0!

---

## 2. Comparing the Three Context-Compression Strategies

Because resending raw transcripts forever is unaffordable and degrades quality, every multi-turn system relies on one (or a combination) of three memory architectures. You must understand the exact failure profile of each:

| Strategy | How It Works in Plain English | Token Cost | Fatal Weakness When Used Alone |
|---|---|---|---|
| **1. Sliding Window** | Keep only the last $N$ messages (e.g., last 10 turns); delete Turn 1 as soon as Turn 11 arrives | Fixed & minimal | **Silent Amnesia**: Permanent facts from Turn 2 ("I'm allergic to penicillin") vanish without warning on Turn 12 |
| **2. Rolling Summary** | Periodically prompt a summarizer to compress older turns into a 150-word paragraph, keeping the last 4–6 turns verbatim | Low + 1 periodic summary pass | **Lossy Drift & Negation Inversion**: Summaries subtly drop exact IDs or compress *"not yet confirmed"* into *"confirmed"* |
| **3. Structured State Block** | Maintain an explicit key-value notepad of durable facts & task progress, updated in place and injected every turn | Fixed, tiny & exact | **Requires Explicit Extraction Prompts**: Captures structured facts cleanly, but loses conversational nuance and tone |

Let us examine how **Rolling Summarization** goes horribly wrong when written carelessly—and how a pro writes a **Loss-Resistant Compaction Prompt**.

### Writing a Loss-Resistant Summarization Prompt

**❌ Weak Compaction Prompt**

> Summarize the conversation transcript below in a short paragraph so we can continue chatting smoothly.

**🔎 What the Model Sees & Predicts**

Asked for a smooth "short paragraph," the model writes narrative mush: *"The user and assistant discussed planning a kitchen remodel, explored countertop materials and delivery timelines, and talked through several budget options."* Gone is the exact `$14,500` hard cap! Gone is the contractor blackout week (`Oct 12–19`)! Gone is the fact that quartz was *rejected* due to lead time!

**✅ Pro Compaction Prompt**

> Compress the older conversation turns below into a dense third-person `[CONVERSATION_DIGEST]` of at most 180 words.
>
> Preserve verbatim with zero rounding or paraphrasing:
> 1. **Hard Constraints & Exclusions**: Exact budgets, dates, measurements, allergies, technical versions, and options the user explicitly **rejected** (mark rejected items `REJECTED: <item> — <reason>`).
> 2. **Exact Identifiers**: All order numbers, ticket IDs, proper names, and file names mentioned.
> 3. **Open Commitments & Unanswered Questions**: Anything the assistant promised to check next or still needs from the user.
>
> Discard completely: greetings, apologies, small talk, general educational explanations already understood, and superseded drafts. Never convert a tentative option ("maybe quartz?") into a confirmed decision.

**💡 Why This Works**

Explicitly elevating **rejected options**, **exact identifiers**, and **tentative-vs-confirmed status** prevents the three biggest causes of user rage in long chats: re-suggesting an option the user already ruled out twenty minutes ago, mangling an order ID, or treating an exploratory "what if" as a final purchase decision.

---

## 3. Structured State Memory: Non-Lossy Ground Truth

For durable facts that must survive 200 turns—or persist across Tuesday's session and Friday's session—prose summaries are the wrong tool. Pros maintain a **Structured State Block** (a clean key-value fact sheet) paired with an **Update-in-Place State Extraction Prompt**.

Here is what an injected `[STRUCTURED_MEMORY]` block looks like inside an ongoing financial-planning or onboarding assistant:

> [STRUCTURED_MEMORY — Authoritative Ground Truth]
> Treat every entry below as current verified state. Do not re-ask the user for `CONFIRMED` fields unless they explicitly request a change. If the user's latest message updates any field, apply the new value immediately.
>
> User Profile:
> - Preferred Name: Ananya
> - Tax Residency: Germany (Updated Turn 14; supersedes UK)
> - Risk Constraint: No leveraged products or crypto exposure
>
> Active Task (`Quarterly Portfolio Rebalance`):
> - Confirmed Inputs: Total cash to deploy = EUR 18,000; Horizon = 7 years
> - Rejected Options: Tech-sector ETF (`REJECTED Turn 9` — already overweight via employer RSUs)
> - Still Needed From User: Emergency-fund confirmation (6 months liquid cash outside this EUR 18,000)
> [/STRUCTURED_MEMORY]

Notice how little token space that takes—roughly **135 tokens**! Whether the conversation is on Turn 5 or Turn 500, those 135 tokens guarantee the assistant *never* forgets the EUR 18,000 figure, *never* forgets the UK → Germany residency update, *never* re-pitches a tech-sector ETF, and always knows the exact next question (`Emergency-fund confirmation`).

To keep that block accurate without stale contradictions, run a tiny **State Delta Prompt** whenever a turn contains new user facts:
- Instruct the updater to emit `SET <field> = <new_value>`, `ADD_REJECTED <item>`, or `NO_STATE_CHANGE`—explicitly **overwriting** changed single-value keys (`Tax Residency`) rather than appending conflicting bullet points!

---

## 4. Prefix Ordering & Prompt Caching: Cutting Latency and Cost by 80%+

Modern LLM platforms automatically (or via cache markers) reuse the expensive attention key-value matrices computed for the beginning of a prompt—**provided the opening prefix of Prompt $N+1$ is character-for-character identical to the opening prefix of Prompt $N$.**

Understanding **Prefix Exactness** transforms how you order every section of a prompt. Cache matching scans strictly left-to-right from Token 0. **The very first token that changes invalidates the cache for everything after it!**

Look at how one innocent timestamp at the top of a system prompt destroys caching across every single turn:

**❌ Cache-Busting Prompt Order**

> Current Timestamp: `2026-12-27 14:32:09 UTC`  ← **Changes every second! Cache broken at Token 5!**
> User Tier: `Enterprise` | Active Ticket: `#49102`  ← **Changes per user!**
>
> [25,000-Token Product Manual, Policy Rules & 8 Few-Shot Examples]  ← **Reprocessed from scratch on every single call!**
>
> [Conversation History]
> [Current User Question]

**🔎 What Happens Computationally**

Because `[14] [:] [32] [:] [09]` changed at token 5, the model server must recompute full self-attention across all 25,000 tokens of the unchanging Product Manual and Few-Shot Examples on every single turn—wasting seconds of Time-to-First-Token (TTFT) and paying 100% full input-token price!

**✅ Pro Cache-Optimized Prompt Order (Static → Semi-Static → Dynamic)**

> **Layer 1 — Globally Static Prefix (100% identical across all users & turns)**:
> - Core Role, Behavioral Rules & Output Format Contract
> - Static Reference Documentation / Policy Rubric
> - Canonical Few-Shot Examples
>
> **Layer 2 — Session-Stable Context (Identical across turns within one user session)**:
> - User Profile & `[STRUCTURED_MEMORY]` (updated only when durable facts actually change, not every turn!)
> - `[CONVERSATION_DIGEST]` (recomputed every ~10–15 turns, staying frozen in between!)
>
> **Layer 3 — Growing Append-Only Transcript**:
> - Verbatim recent turns (Turn 21, Turn 22, Turn 23...)—appending new turns to the *end* preserves the entire cached prefix through Turn 22!
>
> **Layer 4 — Per-Turn Dynamic Tail (Changes every call)**:
> - Current date/time (`2026-12-27`), live retrieved snippets for *this* turn, current user message, and brief recency guardrails.

**💡 Why This Works**

Now Layers 1, 2, and all prior turns of Layer 3 remain **byte-for-byte identical** from turn to turn! Only the tiny Layer 4 tail requires fresh prefill computation—slashing latency and cutting cached-prefix input token costs dramatically, even across completely separate users sharing Layer 1.

---

## 5. The Production 5-Layer Context Assembly Template

Pulling everything in this chapter together, here is how a Staff Prompt Engineer budgets and orders a production multi-turn prompt—for example, allocating a disciplined **16,000-token working budget** (even on a 200K-capable model!) so latency stays crisp and middle-context amnesia never creeps in:

| Layer | Budget Target | Refresh Cadence | Job in One Sentence |
|---|---|---|---|
| **1. System & Few-Shot Core** | ~1,500–3,000 tokens | Frozen across releases | Defines immutable role, rules, and worked format examples (100% cache hit). |
| **2. Structured State Block** | ~150–400 tokens | Only on verified fact change | Holds exact non-lossy user facts, IDs, rejected options, and task progress. |
| **3. Rolling Digest** | ~200–400 tokens | Triggered at ~65% history budget | Preserves compressed context from older turns before sliding window drops them. |
| **4. Recent Verbatim Window** | ~1,500–3,000 tokens (last 6–8 turns) | Appended each turn | Maintains exact conversational references (*"What about the second one you mentioned?"*). |
| **5. Turn Tail + Recency Guardrails** | ~500–2,000 tokens + output reserve | Every turn | Supplies current timestamp, turn-specific retrieved context, user query, and final rule check. |

Notice the proactive trigger in Layer 3: **compact at 60%–70% of your history budget, never at 99%.** Waiting until the context window is overflowing forces an emergency summarization pass over huge history right when the user is waiting—and keeps frozen chunks stable for 8–10 turns at a time so prefix caching keeps hitting in between compactions!

---

## 💡 Tips & Tricks

- **Explicit Token Budgets per Slot**: Assign hard token ceilings to System, Structured State, Retrieved Docs, Chat History, and Output Reserve *before* launch. Unbounded slots eventually starve one another—usually truncating output right when a user asks a complex question.
- **Freeze Summaries Between Thresholds**: Do not regenerate `[CONVERSATION_DIGEST]` on every single turn! Rewriting the digest every turn invalidates your prompt cache from Layer 3 onward. Let recent turns accumulate for 8–10 exchanges, then compact once in batch.
- **Timestamped Conflict Precedence**: Whenever multiple memory layers or retrieved notes coexist, add one explicit tie-breaker rule: *"If `[CONVERSATION_DIGEST]` or earlier chat turns conflict with `[STRUCTURED_MEMORY]` or the user's latest message, `[STRUCTURED_MEMORY]` and the latest message override older statements."*
- **Negative-Decision Persistence**: Always store **rejected options** (`REJECTED: Hostel options; REJECTED: Flights with <90m layover`) explicitly in structured memory. Re-recommending something the user already said no to breaks trust faster than almost any other multi-turn error.
- **End-of-Prompt Constraint Echo**: Repeat your 1–2 highest-risk operational guardrails (refund limits, medical disclaimers, format start-tag) in a 40-token `[FINAL_CHECKS]` block right after the user's message to defeat middle-trough decay.
- **Pronoun Resolution Before Retrieval**: Users in multi-turn chats ask *"Does it cover water damage too?"* where `"it"` refers to `"AppleCare+ for iPad"` three turns earlier. Rewrite follow-up questions into standalone self-contained queries before searching external docs (see [12 — Retrieval-Augmented Generation (RAG)](/prompt-engineering/12-retrieval-augmented-generation-rag)).

---

## ⚠️ Edge Cases & Gotchas

- **Summary Polarity Flip (Hallucinated Confirmation)**: Summarizers routinely compress *"User asked whether we support SSO on the Starter tier and said they haven't decided on headcount yet"* into *"User wants SSO on Starter tier; headcount confirmed."* Three turns later, the assistant acts on a fake fact its own summarizer invented! *Fix*: Instruct your compaction prompt explicitly: *"Label uncertain or exploratory topics `UNCONFIRMED:` and never merge questions with user decisions."*
- **Append-Only State Poisoning**: If your `[STRUCTURED_MEMORY]` updater only *adds* bullets (`- Budget: $200`, then later `- Budget: $140`) without deleting or overwriting the old key, the model sees two active budgets simultaneously and guesses randomly. *Fix*: Model single-valued attributes as unique named keys that overwrite in place, keeping an optional `(Updated Turn N)` tag.
- **Dynamic Header Cache Sabotage**: Injecting `Current Time: HH:MM:SS`, `Request UUID`, or `Random Seed` in Line 1 of the system prompt drops your prefix cache hit rate from 95% to **0%**. *Fix*: Move timestamps (rounded to the date or hour if seconds don't matter!) and per-request metadata to the final dynamic user block.
- **Cache TTL Expiration Over Coffee Breaks**: Prefix caches live in server memory for a limited inactivity window (often 5 to 60 minutes depending on provider tier). If users pause 20 minutes between messages, cache hits drop sharply compared to rapid test scripts. *Fix*: Model real inter-turn pause distributions when estimating production token costs.
- **Poisoned Assistant History Momentum**: Once an assistant makes one formatting mistake or adopts a wrong assumption in Turn 6 (e.g., apologizing excessively or dropping required tags), keeping Turn 6 verbatim in history acts as an **in-context few-shot example teaching the model to repeat the mistake on Turns 7, 8, and 9!** *Fix*: Strip or normalize malformed assistant wrappers in stored history so only clean canonical outputs remain as examples for future turns.
- **Cross-Task Context Pollution**: When a user finishes debugging a billing dispute in Turn 12 and pivots in Turn 13 to *"Unrelated question—how do I export team audit logs?"*, keeping 12 turns of angry billing context skews tone and pulls irrelevant billing terms into the export answer. *Fix*: Detect hard topic shifts (or give users a "New Topic" thread boundary) that carries forward `[STRUCTURED_MEMORY]` profile facts while archiving completed task transcripts.

---

## 🧠 Spot the Prompt Flaw

A healthcare scheduling assistant uses the multi-turn prompt assembly template below. After 15–20 turns of rescheduling appointments, three production bugs plague the team: (1) latency and token bills are 4× higher than expected because prefix caching shows a **0% hit rate**, (2) patients who update their insurance carrier midway through a chat still get told their *old* carrier isn't accepted, and (3) the assistant forgets clinic safety rules mentioned at the top when patients send long multi-paragraph messages at the end. Find **all three architectural flaws** in this assembled prompt!

> [SYSTEM PROMPT]
> Request ID: `req_99481a` | Server Timestamp: `2026-12-27T09:14:53Z`
> You are a clinic scheduling assistant for HarborView Orthopedics.
> Clinic Rules: Never book MRI slots without verifying implant safety screening (`PACEMAKER_CHECK`) first.
> *(Followed by 12,000 tokens of clinic insurance tables, doctor bios, and scheduling rules)*
> [/SYSTEM PROMPT]
>
> [PATIENT_FACTS_LOG — Append new facts discovered each turn]
> - Turn 2: Patient Name = Marcus Vance
> - Turn 3: Insurance = BlueCross PPO
> - Turn 11: Rolling Summary regenerated every single turn: "Marcus Vance (BlueCross PPO) looked at Tuesday knee consults, mentioned switching jobs last month..."
> - Turn 14: Insurance = Aetna Select HMO
> [/PATIENT_FACTS_LOG]
>
> [LAST_15_RAW_TURNS]
> *(15 long messages ending with Marcus writing 4 paragraphs about knee pain after running and asking: "Can you just lock in that 8:30 AM Thursday MRI slot right now before somebody else grabs it?!")*
> [/LAST_15_RAW_TURNS]

<details>
<summary>Answer</summary>

**The Three Architectural Flaws:**

1. **0% Cache Hit Rate (Dynamic Tokens at Token 0 + Every-Turn Summary Rewrite)**:
   - Placing `Request ID: req_99481a | Server Timestamp: 2026-12-27T09:14:53Z` on **Line 1 ahead of 12,000 tokens of static clinic tables** guarantees every single request misses the cache at token 3!
   - Even if Line 1 were fixed, regenerating the `Rolling Summary` on **every single turn** invalidates everything after it every message.
2. **Append-Only Fact Log + Dual-Source Contradiction (`BlueCross PPO` vs. `Aetna Select HMO`)**:
   - `[PATIENT_FACTS_LOG]` appends `- Turn 14: Insurance = Aetna Select HMO` while leaving `- Turn 3: Insurance = BlueCross PPO` **and** `"Marcus Vance (BlueCross PPO)"` inside the Turn 11 summary! With `BlueCross PPO` appearing twice and earlier in the fact block, the model routinely checks the wrong insurance table.
3. **Unanchored Safety Rule Buried 15,000+ Tokens Back**:
   - The critical `PACEMAKER_CHECK` MRI rule appears once near the top, followed by 12,000 tokens of tables and 15 emotional turns ending with an urgent plea (`"lock in that 8:30 AM Thursday MRI slot right now"`). With zero recency reinforcement after the patient's urgent message, recency bias pressures the assistant into confirming the slot prematurely.

**Corrected Pro Context Assembly:**

> [STATIC_CLINIC_SYSTEM_PREFIX]
> You are a clinic scheduling assistant for HarborView Orthopedics.
> *(12,000 tokens of unchanging clinic insurance tables, doctor bios, and rules — 100% byte-identical across all requests for maximum prefix cache hits)*
> [/STATIC_CLINIC_SYSTEM_PREFIX]
>
> [AUTHORITATIVE_PATIENT_STATE]
> Single source of truth (overrides any older mentions in digest or chat history):
> - `PATIENT_NAME`: Marcus Vance
> - `ACTIVE_INSURANCE`: Aetna Select HMO *(Updated Turn 14; supersedes BlueCross PPO)*
> - `IMPLANT_SAFETY_SCREENING`: `NOT_COMPLETED`
> [/AUTHORITATIVE_PATIENT_STATE]
>
> [FROZEN_CONVERSATION_DIGEST — Refreshed every 10 turns, omitting profile fields tracked above]
> Patient exploring knee evaluation & Thursday morning imaging availability after recent job change.
> [/FROZEN_CONVERSATION_DIGEST]
>
> [RECENT_TURNS]
> *(Last 6 verbatim turns + latest patient message)*
> [/RECENT_TURNS]
>
> [TURN_CONTEXT_AND_SAFETY_GATE]
> Current Date: `2026-12-27`
> Pre-Booking Check: Before confirming any MRI slot, verify `IMPLANT_SAFETY_SCREENING` in `[AUTHORITATIVE_PATIENT_STATE]`. Because it is `NOT_COMPLETED`, hold off on confirming the booking and ask the mandatory pacemaker/metal-implant screening question first.
> [/TURN_CONTEXT_AND_SAFETY_GATE]

</details>
