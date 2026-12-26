---
title: "API gateways"
description: "Centralize transport policy without concentrating domain rules."
section: "Security and isolation"
tags: ["security and isolation", "client", "gateway", "service policy", "data"]
---

# API gateways

Five teams implement inconsistent request limits and tracing. A shared gateway could simplify the common work.

::request-flow{notes="Send a versioned request to the shared entry point.|Enforce size limits and establish trusted context.|Check the caller’s permission for the specific operation.|Scope the final lookup to the authorized resource." actions="Route,Forward,Query,Reject" fork="2" branch="Rate limit" reason="Reject excess requests" steps="Client/Gateway/Service policy/Data"}
::

## Design decision

Route by version and path. Enforce request size, verified identity and deadlines at ingress. Services retain resource-level decisions. Pass trusted context through protected internal channels and reject untrusted identity headers.

**Worked estimate** · A gateway adding 8 ms to a 100 ms budget leaves 92 ms for all remaining work.

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## Trace the deployment

In this example NGINX sits between the client and two application servers. It chooses one healthy server per request. The application chooses the database shard by order ID. Only the database replication process sends a second copy to a replica. Write two orders, copy one and check which order is missing on the read path.

::network-lab
::

## 💡 Tips & Tricks

**Field check** · Roll out route changes to a limited cohort and keep a recoverable configuration snapshot.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a gateway authorize a transfer using identity alone?

<details>
<summary>Check your reasoning</summary>

No. It does not own the account relationship or current domain state. The responsible service must decide.

</details>
