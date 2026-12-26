---
title: "Real-time chat"
description: "Deliver one conversation consistently to multiple devices."
section: "Design challenges"
tags: ["design challenges", "sender", "conversation log", "fan-out", "device cursor"]
---

# Real-time chat

Design chat with intermittent connectivity, group conversations and a user signed in on three devices. A sender may reconnect before an acknowledgment arrives.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Generate a stable message ID before the first send.|Assign an ordered position and acknowledge durable acceptance.|Route copies to each subscribed device independently.|Advance only to the last contiguous sequence received." actions="Append,Deliver,Track,Deliver" fork="3" branch="Other device" reason="Track a separate cursor" steps="Sender/Conversation log/Fan-out/Device cursor"}
::

Assign a stable client message ID and a server sequence within the conversation. Acknowledge durable acceptance. Deliver to each device independently and resume after the last contiguous sequence. Separate delivered and read receipts.

**Worked estimate** · At 5,000 messages/s and eight receiving devices per message, delivery averages 40,000 device events/s before retries.

</details>

## 💡 Tips & Tricks

**Field check** · Simulate duplicate sends, a lost acknowledgment and receipt of sequence 12 before 11.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Should the client persist 12 as its resume cursor immediately?

<details>
<summary>Check your reasoning</summary>

Only after filling the gap. Advancing past 11 can permanently hide it on reconnect.

</details>

**Related lesson** · [Optimistic vs pessimistic locking](/architecture/25-optimistic-vs-pessimistic-locking)
