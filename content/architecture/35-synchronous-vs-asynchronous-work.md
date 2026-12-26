---
title: "Synchronous vs asynchronous work"
description: "Define exactly what an acknowledgment promises."
section: "Communication"
tags: ["communication", "submission", "durable job", "worker", "status endpoint"]
---

# Synchronous vs asynchronous work

Generating a monthly statement takes longer than the HTTP request deadline.

::request-flow{notes="Identify a statement request so retries find the same job.|Persist pending status and input before returning acceptance.|Claim work and write output to a temporary location.|Expose success only after the final result is readable." actions="Persist,Claim,Update,Accept" fork="2" branch="Job receipt" reason="Return an operation ID" steps="Submission/Durable job/Worker/Status endpoint"}
::

## Design decision

Keep fast decisions synchronous. For long work, persist a job with an operation ID and return an accepted response with a status URL. Expose pending, running, succeeded and failed states. Define cancellation separately.

**Worked estimate** · A worker taking 15 seconds per job finishes four per minute. At 30 jobs/minute, eight workers provide little spare capacity.

## 💡 Tips & Tricks

**Field check** · Use a unique submission key. Make final output publication atomic so readers never see a partial file.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does HTTP 202 prove the statement exists?

<details>
<summary>Check your reasoning</summary>

It indicates acceptance for processing. The client must check the terminal job state.

</details>
