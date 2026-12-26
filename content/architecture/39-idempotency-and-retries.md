---
title: "Idempotency and retries"
description: "Make repeated attempts safe after ambiguous outcomes."
section: "Distributed systems"
tags: ["distributed systems", "client key", "durable operation", "effect", "stored response"]
---

# Idempotency and retries

An order commits just before the connection closes. The buyer presses submit again.

::request-flow{notes="Reuse one key for identical attempts.|Claim the key and compare request fingerprints.|Pass the same operation identity to the external system.|Return the saved outcome to a repeated request." actions="Claim,Execute,Record,Reuse" fork="2" branch="Prior result" reason="Recognize a repeat" steps="Client key/Durable operation/Effect/Stored response"}
::

## Design decision

Persist one operation key per intent, scoped to the caller, with a request fingerprint. Atomically claim the key and return the prior result for an identical retry. Reject changed parameters. Propagate the key to external effects where supported.

**Worked estimate** · With 1,000 attempts and 40 repeat attempts, 960 distinct intents remain if no keys collide.

## 💡 Tips & Tricks

**Field check** · Use deadlines, capped backoff and jitter. Keep keys through the documented retry window.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can the server generate a fresh key after each timeout?

<details>
<summary>Check your reasoning</summary>

Fresh keys identify different operations. A retry needs the original key to find its earlier outcome.

</details>
