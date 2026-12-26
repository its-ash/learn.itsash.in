---
title: "Virtual machines, containers and Kubernetes"
description: "Choose the operational boundary your team can support."
section: "Infrastructure"
tags: ["infrastructure", "vm host", "container runtime", "application", "health probe"]
---

# Virtual machines, containers and Kubernetes

A small team runs three predictable services and is considering an orchestrator.

::request-flow{notes="Reserve resources for the operating system and node services.|Package dependencies with the application process.|Set resource requests from measured demand.|Check readiness before sending traffic to a new instance." actions="Host,Start,Probe,Start,Probe" fork="2" branch="Second process" reason="Share host resources" steps="VM host/Container runtime/Application/Health probe"}
::

## Design decision

A virtual machine has its own guest kernel. Containers package processes and dependencies while sharing a host kernel. Kubernetes schedules workloads across nodes and reconciles desired state. Start with simpler managed deployment when scheduling needs are limited.

**Worked estimate** · Twelve replicas requesting 0.5 cores need six allocatable cores before system overhead or spare capacity.

## 💡 Tips & Tricks

**Field check** · Set resource requests from measurements. Test rescheduling after a node fails.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Does packaging a Docker image make an application highly available?

<details>
<summary>Check your reasoning</summary>

No. Availability depends on multiple placements, working health checks and recoverable state.

</details>
