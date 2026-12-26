---
title: "API gateways"
description: "Centralize transport policy without concentrating domain rules."
section: "Security and isolation"
tags: ["security and isolation", "client", "gateway", "service policy", "data"]
---

# API gateways

Five teams implement inconsistent request limits and tracing. A shared gateway could simplify the common work.

::request-flow{steps="Client/Gateway/Service policy/Data"}
::

## Design decision

Route by version and path. Enforce request size, verified identity and deadlines at ingress. Services retain resource-level decisions. Pass trusted context through protected internal channels and reject untrusted identity headers.

**Worked estimate** · A gateway adding 8 ms to a 100 ms budget leaves 92 ms for all remaining work.

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## 💡 Tips & Tricks

**Field check** · Roll out route changes to a limited cohort and keep a recoverable configuration snapshot.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a gateway authorize a transfer using identity alone?

<details>
<summary>Check your reasoning</summary>

No. It does not own the account relationship or current domain state. The responsible service must decide.

</details>
