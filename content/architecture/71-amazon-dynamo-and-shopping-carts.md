---
title: "Amazon Dynamo and shopping carts"
description: "Design conflict handling before accepting concurrent writes."
section: "Case studies"
tags: ["case studies", "cart action", "coordinator", "replica versions", "reconciliation"]
---

# Amazon Dynamo and shopping carts

## Published engineering account

The Dynamo paper describes highly available key-value storage and shopping carts as a motivating workload. It discusses object versions and application-level reconciliation.

[Read the engineering source](https://www.cs.princeton.edu/courses/archive/fall15/cos518/papers/dynamo.pdf)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Record an addition as an operation with its own identity.|Accept a change under the chosen availability policy.|Keep concurrent changes distinguishable until they can merge.|Apply independent additions once and preserve explicit removals." actions="Write,Copy,Merge,Write,Merge" fork="2" branch="Other region" reason="Accept a concurrent edit" steps="Cart action/Coordinator/Replica versions/Reconciliation"}
::

## Design decision

Keep cart edits available during temporary disconnection. Merge distinct additions using operation IDs. Track removes explicitly because union alone can resurrect deleted items. Revalidate inventory and price at checkout.

**Worked estimate** · Two offline devices each add one unit to a cart containing one. Choosing the largest resulting count gives two. Applying distinct increments exactly once gives three.

## 💡 Tips & Tricks

**Field check** · Keep user intent in the change record. Test an edit arriving after removal and define which operation wins.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can cart convergence guarantee the last unit is available?

<details>
<summary>Check your reasoning</summary>

No. A cart expresses intent. A separate reservation authority must accept or reject the sale.

</details>

**Related lesson** · [Consensus and leader election](/architecture/37-consensus-and-leader-election)
