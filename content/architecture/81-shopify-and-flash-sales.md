---
title: "Shopify and flash sales"
description: "Control admission before scarce checkout resources saturate."
section: "Case studies"
tags: ["case studies", "storefront", "admission queue", "checkout", "inventory"]
---

# Shopify and flash sales

## Published engineering account

Shopify Engineering describes using programmable load balancing to handle abrupt high-write traffic during flash sales.

[Read the engineering source](https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-ii)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Serve browsing traffic separately during the sale.|Admit buyers at the sustainable checkout rate.|Reject duplicate attempts under the same intent.|Reserve stock atomically before promising a sale." actions="Queue,Admit,Reserve,Wait" fork="2" branch="Waiting buyers" reason="Throttle admission" steps="Storefront/Admission queue/Checkout/Inventory"}
::

## Design decision

Serve catalog traffic independently. Admit checkout attempts at a measured sustainable rate and issue a bounded wait estimate. Keep the final stock decision atomic and limit retries by queued clients.

**Worked estimate** · A 20-second burst at 5,000 attempts/s against 1,000 completions/s produces 80,000 waiting attempts unless excess demand is rejected. With no arrivals, draining takes 80 seconds.

## 💡 Tips & Tricks

**Field check** · Load-test countdown synchronization and abandoned queue entries. Cap waiting time before the queue becomes misleading.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does a queue guarantee a customer will get inventory?

<details>
<summary>Check your reasoning</summary>

Admission controls load only. A separate reservation with expiry is required before promising the item.

</details>

**Related lesson** · [Backpressure and admission control](/architecture/20-backpressure-and-admission-control)
