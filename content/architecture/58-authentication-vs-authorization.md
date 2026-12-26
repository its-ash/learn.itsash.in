---
title: "Authentication vs authorization"
description: "Check identity and resource access independently."
section: "Security and isolation"
tags: ["security and isolation", "identity provider", "verified subject", "policy", "resource"]
---

# Authentication vs authorization

A signed-in editor can open a project URL belonging to another team if the API checks only login.

::request-flow{notes="Validate sign-in using the configured identity provider.|Carry verified identity separately from client input.|Check action, ownership and tenant membership.|Serve only the permitted record or deny access." actions="Verify,Check,Allow,Deny" fork="3" branch="Access denied" reason="Permission missing" steps="Identity provider/Verified subject/Policy/Resource"}
::

## Design decision

Authenticate through a maintained identity system. Authorize the subject, action and resource for every request. Bind tenant membership from trusted state, deny by default and check access again for background work.

**Worked estimate** · Four roles, three operations and two ownership states produce 24 baseline policy cases before anonymous and revoked access.

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## 💡 Tips & Tricks

**Field check** · Test denials as carefully as successful access. Record decisions without storing raw credentials.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can hiding an edit button protect the API?

<details>
<summary>Check your reasoning</summary>

The client controls presentation. The service must enforce policy at the resource boundary.

</details>
