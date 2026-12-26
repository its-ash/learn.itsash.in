---
title: "Incident management"
description: "Restore service and preserve evidence under pressure."
section: "Observability"
tags: ["observability", "detection", "mitigation", "verification", "review"]
---

# Incident management

A release triggers a spike in rejected checkouts. Teams start simultaneous uncoordinated fixes.

::request-flow{notes="Confirm user impact using a representative action.|Choose a reversible change under a named incident lead.|Verify successful outcomes and pending work.|Assign one measurable preventive action to each cause." actions="Alert,Restore,Review,Notify" fork="2" branch="User updates" reason="Communicate during repair" steps="Detection/Mitigation/Verification/Review"}
::

## Design decision

Name one incident lead, one operator and one communications owner. Record a timeline, freeze unrelated changes and choose a reversible mitigation. Verify user outcomes and reconcile pending orders before declaring recovery.

**Worked estimate** · At 200 failed checkouts/minute, reducing mitigation time by 15 minutes prevents up to 3,000 failed attempts at that rate.

## 💡 Tips & Tricks

**Field check** · Assign follow-up work with an owner and a measurable completion condition. Rehearse the rollback.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Is a falling error count enough to close the incident?

<details>
<summary>Check your reasoning</summary>

Traffic may have vanished. Verify success rate, representative transactions and backlog recovery.

</details>
