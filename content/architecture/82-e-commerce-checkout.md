---
title: "E-commerce checkout"
description: "Prevent overselling during a product launch."
section: "Design challenges"
tags: ["design challenges", "basket", "stock hold", "payment authorization", "order"]
---

# E-commerce checkout

Design checkout for 500 remaining items and 8,000 simultaneous buyers. A timed-out authorization may still succeed. Define the point at which you promise inventory.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Treat the basket as a request rather than a guarantee.|Create a time-limited reservation only for available stock.|Record ambiguous payment outcomes for reconciliation.|Confirm against the same unexpired hold." actions="Reserve,Approve,Confirm,Expire" fork="2" branch="Expired hold" reason="Return inventory" steps="Basket/Stock hold/Payment authorization/Order"}
::

Keep stock and expiring holds in one transactional boundary. Atomically reserve only if stock remains. Persist an intent before contacting payment. Confirm against an active hold and reconcile ambiguous authorizations. Release or reverse unmatched outcomes.

**Worked estimate** · At 200 reservation decisions/s, all attempts take at least 40 seconds. After 500 successful single-unit holds, reject remaining buyers quickly unless stock returns.

</details>

## 💡 Tips & Tricks

**Field check** · Test two buyers claiming the final item. Assert that available, held and sold quantities sum to initial stock.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · What if authorization succeeds after expiry?

<details>
<summary>Check your reasoning</summary>

Recheck the hold before confirmation. Seek a new allocation only under policy, otherwise reverse the authorization and surface the pending reconciliation.

</details>

**Related lesson** · [Optimistic vs pessimistic locking](/architecture/25-optimistic-vs-pessimistic-locking)
