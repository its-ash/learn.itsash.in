---
title: "Banking and payment ledgers"
description: "Keep transfers balanced through retries and corrections."
section: "Design challenges"
tags: ["design challenges", "transfer intent", "validation", "journal commit", "balance projection"]
---

# Banking and payment ledgers

Design a simulated wallet that moves integer units between two accounts. Two withdrawals can arrive together and a client can resend after losing a reply.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Identify one transfer and its unit of account.|Check available funds under concurrency control.|Commit opposing entries together under a unique operation ID.|Recompute balances independently to detect projection drift." actions="Check,Commit,Project,Verify" fork="3" branch="Reconciliation" reason="Verify the journal" steps="Transfer intent/Validation/Journal commit/Balance projection"}
::

Represent a transfer as one journal transaction containing equal opposing entries in the same unit. Validate spendable funds under concurrency control. Enforce unique operation IDs and append linked reversals for corrections.

**Worked estimate** · Starting balances 700 and 300 become 450 and 550 after a transfer of 250. Their sum stays 1,000. A repeated intent must leave both unchanged.

</details>

## 💡 Tips & Tricks

**Field check** · Rebuild projections from the journal and compare totals per currency. Check account-level results as well as net balance.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a balanced journal prove no duplicate transfer occurred?

<details>
<summary>Check your reasoning</summary>

Two identical transfers can each balance. Verify uniqueness and reconcile each external reference separately.

</details>

**Related lesson** · [Distributed transactions and sagas](/architecture/38-distributed-transactions-and-sagas)
