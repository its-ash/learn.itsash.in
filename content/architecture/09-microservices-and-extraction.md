---
title: "Microservices and extraction"
description: "Split a workload with independent scaling needs."
section: "Architecture patterns"
tags: ["architecture patterns", "catalog", "event log", "image service", "object store"]
---

# Microservices and extraction

Image resizing saturates processors while product edits stay cheap. Scaling the entire catalog wastes memory.

::request-flow{notes="Save a product revision without waiting for image conversion.|Publish a job that names the exact source revision.|Retry conversion independently of catalog availability.|Store each output under a revision-specific key." actions="Publish,Consume,Store,Index" fork="2" branch="Search indexer" reason="Consume the same event" steps="Catalog/Event log/Image service/Object store"}
::

## Design decision

Separate image processing behind a versioned job contract. The catalog owns product state. The worker owns derived images. Route one product segment first, compare checksums and retain the old worker for rollback.

**Worked estimate** · At 60 uploads/s and 0.5 CPU seconds per image, processing needs 30 busy cores before headroom.

## 💡 Tips & Tricks

**Field check** · Publish a pending state so editors can continue while thumbnails finish.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can both versions publish the latest image?

<details>
<summary>Check your reasoning</summary>

A delayed old worker can overwrite a newer upload. Include the source revision in output keys and condition publication on that revision.

</details>
