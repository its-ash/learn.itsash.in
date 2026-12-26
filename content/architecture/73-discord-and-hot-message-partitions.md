---
title: "Discord and hot message partitions"
description: "Control read bursts during a storage migration."
section: "Case studies"
tags: ["case studies", "channel", "time bucket", "data service", "message store"]
---

# Discord and hot message partitions

## Published engineering account

Discord describes grouping messages by channel and time bucket, moving from Cassandra to ScyllaDB and using data services to reduce concentrated load.

[Read the engineering source](https://discord.com/blog/how-discord-stores-trillions-of-messages)

## Independent design exercise

The following flow and figures are illustrative.

::request-flow{notes="Scope message retrieval to a conversation.|Locate the latest window and remember the previous boundary.|Share identical in-flight reads during an announcement burst.|Seek by message ID and check for missing boundary records." actions="Locate,Fetch,Read,Fetch,Read" fork="2" branch="Older bucket" reason="Continue pagination" steps="Channel/Time bucket/Data service/Message store"}
::

## Design decision

Start with latest-page reads scoped to a channel. Combine concurrent requests for the same page and paginate backward across buckets. Copy historical data while reconciling new writes before switching reads.

**Worked estimate** · If 2,000 members open one announcement in 100 ms, demand reaches 20,000 reads/s during that interval. One shared fetch per identical page per service instance can reduce backend work.

## 💡 Tips & Tricks

**Field check** · Replay the busiest community during migration. Compare message IDs around every bucket boundary.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Why can time bucketing still leave a hot partition?

<details>
<summary>Check your reasoning</summary>

Recent readers converge on the newest bucket. Buckets bound historical size but do not spread simultaneous demand for one page.

</details>

**Related lesson** · [Sharding vs partitioning](/architecture/24-sharding-vs-partitioning)
