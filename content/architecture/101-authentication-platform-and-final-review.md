---
title: "Authentication platform and final review"
description: "Design identity, revocation and recovery across regions."
section: "Design challenges"
tags: ["design challenges", "sign-in", "identity service", "session", "resource policy"]
---

# Authentication platform and final review

Design a shared sign-in service for three applications in two regions. Revoked staff access must stop within a stated bound even during a regional outage.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Start a sign-in flow for the intended application.|Verify identity through the configured provider.|Track expiry and revocation within the required delay.|Check the requested operation against current permissions." actions="Verify,Create,Check,Revoke" fork="2" branch="Revocation" reason="Invalidate existing sessions" steps="Sign-in/Identity service/Session/Resource policy"}
::

Use an established identity provider and maintained client libraries. Define session ownership, expiry and revocation. Require current access checks for sensitive operations. When policy state is unavailable, reject protected writes. Keep public content available independently.

**Worked estimate** · At 12,000 protected requests/s, checking one central service each time creates 12,000 checks/s. A 60-second positive cache alone cannot meet a ten-second revocation target.

</details>

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## 💡 Tips & Tricks

**Field check** · Present a capacity sheet, region-loss sequence, rollback plan, threat review and monthly cost per active account. Defend which features remain available under partition.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a successful sign-in authorize all three applications?

<details>
<summary>Check your reasoning</summary>

No. Each application needs an audience-appropriate session and an independent policy decision for the requested resource.

</details>

**Related lesson** · [Tenant isolation](/architecture/61-tenant-isolation)
