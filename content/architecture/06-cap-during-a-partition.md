---
title: "CAP during a partition"
description: "Choose which operations can continue when nodes disagree."
section: "Foundations"
tags: ["foundations", "client a", "replica a", "broken link", "replica b"]
---

# CAP during a partition

Two regions both show one remaining ticket. A broken link prevents either region seeing the other’s sales.

::request-flow{notes="A buyer requests the last seat.|This node cannot contact the other voters.|A local availability check cannot prove exclusive ownership.|Keep the sale unconfirmed until the write authority is reachable." actions="Request,Check,Reject,Read" fork="2" branch="Local reads" reason="Only local state is available" steps="Client A/Isolated replica/No quorum/Write refused"}
::

## Design decision

During a partition you cannot guarantee both linearizable behavior and a successful response to every request at a healthy node. Assign the seat a single authority or require a quorum. Keep browsing available with a stale marker.

**Worked estimate** · With three voting replicas and a majority of two, the isolated single replica cannot commit a sale.

## 💡 Tips & Tricks

**Field check** · Write a decision for each operation. Search and reservation have different correctness requirements.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a timestamp settle two successful sales later?

<details>
<summary>Check your reasoning</summary>

It can select a winner but cannot honor both promises. Prevent the second confirmation before returning success.

</details>
