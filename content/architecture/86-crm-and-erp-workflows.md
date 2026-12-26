---
title: "CRM and ERP workflows"
description: "Coordinate approvals across long-running business processes."
section: "Design challenges"
tags: ["design challenges", "draft", "approval", "inventory posting", "invoice"]
---

# CRM and ERP workflows

Design a purchase approval workflow where managers can approve a draft while an editor changes its quantity. Invoices must reflect the approved revision.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Create an immutable revision of the purchase request.|Bind the decision to the exact approved revision.|Deduplicate stock changes under one posting ID.|Reconcile billed quantities against the posted movements." actions="Review,Post,Issue,Edit" fork="2" branch="New revision" reason="Invalidate approval" steps="Draft/Approval/Inventory posting/Invoice"}
::

Represent states explicitly and attach approvals to immutable revision IDs. Invalidate approval on material edits. Publish a posting event with a unique operation ID. Reconcile accounting records with inventory movements.

**Worked estimate** · 12,000 approvals in eight hours average 25/minute. If half arrive in the final hour the peak is 100/minute.

</details>

## 💡 Tips & Tricks

**Field check** · Keep actor, revision and decision together. Test reassignment while an approval request is open.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can an old approval link authorize the new quantity?

<details>
<summary>Check your reasoning</summary>

No. Compare the requested revision to the current draft and require a fresh decision after changes.

</details>

**Related lesson** · [Indexes and access paths](/architecture/22-indexes-and-access-paths)
