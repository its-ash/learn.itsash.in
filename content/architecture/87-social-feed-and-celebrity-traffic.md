---
title: "Social feed and celebrity traffic"
description: "Bound fan-out without delaying high-profile posts."
section: "Design challenges"
tags: ["design challenges", "author", "post store", "feed candidates", "reader"]
---

# Social feed and celebrity traffic

Design a feed where most authors have 200 followers and a handful have 20 million. Deleted content must disappear from future reads.

Sketch the request path, identify the owner of each write and estimate peak demand. Choose one dependency to remove. Explain how you would detect the failure, limit its impact and verify recovery.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Publish under the author’s current visibility policy.|Keep the authoritative post and revision together.|Merge ordinary inbox references with high-fan-out authors.|Check current visibility before displaying a cached reference." actions="Publish,Distribute,Render,Pull,Merge" fork="2" branch="Celebrity feed" reason="Merge on read" steps="Author/Post store/Feed candidates/Reader"}
::

Fan out ordinary posts into follower inboxes asynchronously. Merge high-fan-out authors at read time. Store references in inboxes and check current visibility before display. Deduplicate merged results by post ID.

**Worked estimate** · A 20-million-follower post at 100,000 inbox writes/s takes 200 seconds to distribute. The same machinery handles 500 ordinary posts/s at 200 followers each.

</details>

## 💡 Tips & Tricks

**Field check** · Choose the threshold using active follower count and posting frequency. Test a privacy change during fan-out.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Is deleting the original row enough to remove cached copies?

<details>
<summary>Check your reasoning</summary>

No. Invalidate rendered entries and enforce current visibility when assembling responses.

</details>

**Related lesson** · [Replication vs clustering](/architecture/23-replication-vs-clustering)
