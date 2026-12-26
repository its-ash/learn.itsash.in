---
title: "SQL vs NoSQL"
description: "Select storage from access and consistency requirements."
section: "Database architecture"
tags: ["database architecture", "request", "access pattern", "data model", "storage"]
---

# SQL vs NoSQL

Orders require unique references and cross-row changes. A device dashboard usually fetches one latest reading by device ID.

::request-flow{notes="Start from a specific question the product must answer.|Write down its lookup keys and atomicity requirements.|Choose relationships or documents to fit that access pattern.|Check how the chosen engine handles the hardest cross-record query." actions="Analyze,Choose,Map,Group,Map" fork="2" branch="Document model" reason="Group data read together" steps="Request/Access pattern/Data model/Storage"}
::

## Design decision

A relational schema makes relationships and constraints explicit. Key-value stores optimize direct lookups. Document stores group fields commonly read together. Evaluate each product’s actual transaction scope and query capabilities.

**Worked estimate** · A dashboard reading 200 devices one by one at 5 ms per call spends one second on serial lookups. A batch interface can remove most round trips.

## 💡 Tips & Tricks

**Field check** · List the five most expensive reads and the writes that maintain them. Model the query that crosses entity boundaries first.

## ⚠️ Edge Cases & Gotchas

**Quick quiz** · Do flexible documents remove schema migrations?

<details>
<summary>Check your reasoning</summary>

Readers still interpret fields. Support old and new representations while backfilling existing documents.

</details>
