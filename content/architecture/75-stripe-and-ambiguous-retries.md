---
title: "Stripe and ambiguous retries"
description: "Keep one business intent across network failures."
section: "Case studies"
tags: ["case studies", "client operation", "key registry", "payment attempt", "recorded result"]
---

# Stripe and ambiguous retries

## Published engineering account

Stripe’s engineering article describes idempotency keys for retrying operations when a network interruption makes the outcome uncertain.

[Read the engineering source](https://stripe.com/blog/idempotency)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Save an operation ID before sending the request.|Compare a repeated request with the original parameters.|Retain a reference for reconciliation after a lost response.|Return a known result or explicitly indicate uncertainty." actions="Claim,Submit,Store,Reuse" fork="2" branch="Stored result" reason="Prevent a duplicate attempt" steps="Client operation/Key registry/Payment attempt/Recorded result"}
::

## Design decision

Create the operation ID before sending the request and retain it through app restarts. Store a normalized request fingerprint. On timeout, retry within the provider contract and reconcile status before initiating a replacement.

**Worked estimate** · For 5,000 unique orders, 2% ambiguous responses mean 100 cases needing confirmation. One retry per ambiguous case yields 5,100 attempts for 5,000 intents.

## 💡 Tips & Tricks

**Field check** · Separate attempts from outcomes in metrics. Reconcile external references with local operation records.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should changing the amount reuse the original key?

<details>
<summary>Check your reasoning</summary>

A different amount changes intent. Reject mismatched reuse and establish the earlier outcome before submitting another operation.

</details>

**Related lesson** · [Distributed transactions and sagas](/architecture/38-distributed-transactions-and-sagas)
