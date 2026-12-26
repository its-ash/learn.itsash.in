---
title: "Outbox and consumer inbox"
description: "Close the gap between a commit and a publish."
section: "Distributed systems"
tags: ["distributed systems", "transaction", "outbox row", "relay", "consumer inbox"]
---

# Outbox and consumer inbox

Saving an invoice succeeds but publishing its creation event fails. Downstream reports never learn about it.

::request-flow{notes="Write the invoice and event in a single transaction.|Keep the event available until delivery is recorded.|Retry uncertain publishes with the same event ID.|Deduplicate and apply the change in one local transaction." actions="Commit,Relay,Deliver,Deliver" fork="3" branch="Second inbox" reason="Independent consumer" steps="Transaction/Outbox row/Relay/Consumer inbox"}
::

## Design decision

Write the invoice and event row in one transaction. A relay publishes pending rows and records success. Consumers store an inbox ID alongside the local change. Keep downstream external calls independently idempotent.

**Worked estimate** · At 80 events/s, a five-minute broker outage creates 24,000 rows. A relay at 200/s drains them in 200 seconds with arrivals continuing.

## 💡 Tips & Tricks

**Field check** · Alert on the oldest unpublished row. Archive only safely processed entries.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Would marking published before sending eliminate duplicates safely?

<details>
<summary>Check your reasoning</summary>

A crash between those steps loses the event. Prefer repeatable delivery with deduplication.

</details>
