---
title: "Layered architecture"
description: "Separate transport rules from business rules."
section: "Architecture patterns"
tags: ["architecture patterns", "controller", "use case", "domain", "repository"]
---

# Layered architecture

A return policy works on the website but the batch importer bypasses it.

::request-flow{notes="Parse the HTTP input into a transport-independent command.|Coordinate the return request across storage and policy.|Check whether this purchase is eligible for a return.|Persist the decision and enforce uniqueness under concurrency." actions="Parse,Apply,Save,Reject" fork="2" branch="Validation error" reason="Reject before persistence" steps="Controller/Use case/Domain/Repository"}
::

## Design decision

Parse request data at the edge. Put eligibility rules in the domain and coordinate updates in a use case. The repository handles persistence. Both entry points invoke the same use case.

**Worked estimate** · Three entry points and four duplicated checks create twelve places to edit. Centralizing four rules reduces drift.

## 💡 Tips & Tricks

**Field check** · Test the policy with no server. Exercise the database boundary separately.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should a database constraint duplicate a domain rule?

<details>
<summary>Check your reasoning</summary>

For critical invariants such as uniqueness, yes. Concurrent requests can both pass a preliminary application check.

</details>
