---
title: "WebSockets vs server-sent events"
description: "Pick the simplest live update channel."
section: "Communication"
tags: ["communication", "publisher", "connection gateway", "browser", "screen"]
---

# WebSockets vs server-sent events

Spectators receive match scores. Players also send continuous control input.

::request-flow{notes="Assign an ordered event ID before distribution.|Bound each connection’s outbound buffer.|Resume from the last fully applied event.|Render the newest consistent view after any gaps are filled." actions="Send,Stream,Display,Stream" fork="2" branch="Second browser" reason="Fan out a live update" steps="Publisher/Connection gateway/Browser/Screen"}
::

## Design decision

Server-sent events (SSE) provide a server-to-browser text stream over HTTP. WebSockets allow messages in both directions. Use ordinary requests for infrequent commands. Give updates unique offsets and define reconnect behavior.

**Worked estimate** · 50,000 clients × two updates/s × 200 bytes = 20 MB/s before framing and encryption.

## 💡 Tips & Tricks

**Field check** · Bound each outbound buffer. Replace obsolete score snapshots with the latest state.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does reconnect restore every missed update?

<details>
<summary>Check your reasoning</summary>

Transport recovery alone cannot recover application history. Replay retained offsets or fetch a fresh snapshot.

</details>
