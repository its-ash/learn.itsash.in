---
title: "Rate limiting and fairness"
description: "Give tenants predictable access during bursts."
section: "Security and isolation"
tags: ["security and isolation", "caller", "tenant bucket", "global gate", "worker"]
---

# Rate limiting and fairness

One integration sends a daily batch during peak interactive traffic.

::request-flow{notes="Identify the tenant and cost of the operation.|Charge its share against a bounded burst budget.|Protect fleet capacity even when every tenant is below quota.|Keep expensive tasks from blocking short interactive work." actions="Request,Charge,Admit,Delay" fork="2" branch="Retry later" reason="Insufficient tokens" steps="Caller/Tenant bucket/Global gate/Worker"}
::

## Design decision

A token bucket refills at a fixed rate up to a burst limit. Each accepted operation spends tokens. Price expensive requests separately and combine tenant limits with a global capacity gate.

**Worked estimate** · A full 100-token bucket refilling at 10/s permits at most 150 unit requests over five seconds, assuming continuous refill.

[Review the OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## 💡 Tips & Tricks

**Field check** · Return retry guidance and track rejected demand separately from server errors.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Do ten independent gateways each allowing 100/s enforce a global 100/s cap?

<details>
<summary>Check your reasoning</summary>

They can admit 1,000/s collectively. Coordinate a shared budget or allocate bounded local shares.

</details>
