---
title: "Load balancing"
description: "Route uneven work to healthy instances."
section: "Scaling strategies"
tags: ["scaling strategies", "client", "load balancer", "healthy instance", "response"]
---

# Load balancing

Some reports finish in milliseconds and others take seconds. Equal request counts produce uneven queues.

::request-flow{notes="Send one request to the public address.|NGINX selects one available upstream for this request.|Reserve a worker until its response completes.|Return through the proxy and measure total waiting time." actions="Send,Route,Return,Route,Return" fork="2" branch="Second instance" reason="Choose another healthy host" steps="Client/Load balancer/Healthy instance/Response"}
::

## Design decision

Round robin distributes turns. Least outstanding requests favors less busy replicas. Consistent hashing helps locality when keys matter. Remove unready instances and drain existing requests before shutdown.

**Worked estimate** · Two servers with ten jobs each can have 100 ms and 10 seconds of remaining work if job lengths differ by 100 times.

## Trace the deployment

In this example NGINX sits between the client and two application servers. It chooses one healthy server per request. The application chooses the database shard by order ID. Only the database replication process sends a second copy to a replica. Write two orders, copy one and check which order is missing on the read path.

::network-lab
::

## 💡 Tips & Tricks

**Field check** · Measure outstanding work per backend. Keep expensive exports in a separate pool.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Can connection counts hide overload?

<details>
<summary>Check your reasoning</summary>

One multiplexed connection may carry many requests. Balance at the request layer when possible.

</details>
