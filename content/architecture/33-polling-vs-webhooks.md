---
title: "Polling vs webhooks"
description: "Deliver changes across unreliable boundaries."
section: "Communication"
tags: ["communication", "producer", "delivery queue", "receiver", "inbox"]
---

# Polling vs webhooks

A partner needs fulfillment updates but its endpoint sometimes goes offline.

::request-flow{notes="Publish a versioned event with a stable identifier.|Retain the event until delivery succeeds or expires.|Verify the sender and reject malformed payloads.|Persist the event before acknowledging receipt." actions="Publish,Deliver,Record,Retry" fork="2" branch="Retry queue" reason="Receiver unavailable" steps="Producer/Delivery queue/Receiver/Inbox"}
::

## Design decision

Polling asks periodically for changes since a cursor. Webhooks push events as they occur. Persist accepted events before acknowledging and run a periodic reconciliation poll for gaps.

**Worked estimate** · 60,000 clients polling once a minute generate 1,000 requests/s on average even when no data changes.

## 💡 Tips & Tricks

**Field check** · Randomize polling schedules and deduplicate webhook events. Verify the sender using its documented mechanism.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can an older update arrive after a newer one?

<details>
<summary>Check your reasoning</summary>

Retries reorder events. Check the resource version or fetch current state before applying an update.

</details>
