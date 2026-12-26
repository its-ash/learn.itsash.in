---
title: "Stateless sessions"
description: "Keep users signed in across replacement hosts."
section: "Scaling strategies"
tags: ["scaling strategies", "browser", "any web replica", "session store", "account"]
---

# Stateless sessions

Deploying a new version logs users out because sessions live in local process memory.

::request-flow{notes="Send an opaque session identifier with the request.|Allow any healthy host to process a returning user.|Check the current session and its expiration centrally.|Load only the account authorized by the verified session." actions="Request,Look up,Resolve,Expire" fork="2" branch="Login redirect" reason="Session cannot be verified" steps="Browser/Any web replica/Session store/Account"}
::

## Design decision

Place durable session data behind an opaque session identifier. Keep only disposable caches on each host. Set expiry and revoke sessions centrally. Sticky routing can ease migration but leaves failover dependent on one machine.

**Worked estimate** · One million active sessions at 2 KB each occupy 2 GB before indexes and replication.

## 💡 Tips & Tricks

**Field check** · Roll out shared reads first, then shared writes. Exercise host loss mid-session.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can a missing session store be treated as a guest checkout?

<details>
<summary>Check your reasoning</summary>

Only for truly anonymous actions. Protected actions must wait for a verified identity or fail closed.

</details>
