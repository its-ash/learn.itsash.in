---
title: "Event-driven architecture"
description: "Decouple producers from independent consumers."
section: "Architecture patterns"
tags: ["architecture patterns", "order commit", "outbox", "broker", "subscribers"]
---

# Event-driven architecture

Adding analytics and receipts to checkout makes purchases fail when either optional service is slow.

::request-flow{notes="Record the buyer’s order and the intent to publish together.|Retain the event until a relay confirms publication.|Distribute one event to independent subscriptions.|Deduplicate by event ID before applying each local effect." actions="Persist,Relay,Deliver,Fan out" fork="3" branch="Analytics" reason="Deliver to a second subscriber" steps="Order commit/Outbox/Broker/Subscribers"}
::

## Design decision

Commit the order and an event row together. A relay publishes committed events. Each subscriber processes independently and records which event IDs it has applied. Keep the order response tied to its durable commit.

**Worked estimate** · At 150 orders/s and three subscribers the broker delivers at least 450 messages/s before retries.

## 💡 Tips & Tricks

**Field check** · Prefer a direct call when the caller cannot decide without the result. Monitor oldest unprocessed event age.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · What if the relay crashes immediately after publishing?

<details>
<summary>Check your reasoning</summary>

The event can arrive twice. Record the consumer effect and deduplication ID atomically.

</details>
