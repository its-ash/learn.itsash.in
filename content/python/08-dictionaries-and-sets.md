---
title: "08 — Dictionaries & Sets"
description: "Insertion order, hashing, `defaultdict`, `Counter`, set algebra."
section: "Intermediate"
tags: ["dictionaries", "sets"]
---

# 08 — Dictionaries & Sets

Dictionaries and sets are the backbone of CPython itself — every module namespace, class body, and normal object attribute lookup runs through an open-addressed hash table. Under the hood, CPython stores dict entries in a compact insertion-ordered array indexed by a sparse hash-bucket table, giving you $O(1)$ average lookups while remembering exact insertion order. Mastering how `hash()` and `==` interact turns $O(n^2)$ list scans into instant lookups and shields you from subtle key-collision bugs.

**Practice goal** · Separate boolean flags from integer keys and avoid accidental `defaultdict` insertions.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
print(len({True, 1, 1.0}), {1: "a", True: "b", 1.0: "c"})
```
::

<details>
<summary>Check your reasoning</summary>

Prints `1 {1: 'c'}`. Hash tables treat two keys as identical when `hash(a) == hash(b)` **and** `a == b`. In Python, `bool` subclasses `int`, so `1 == 1.0 == True` and all three hash to `1` — the dict keeps the **first** key object inserted (`1`) and overwrites its value with the **last** one (`'c'`).

</details>

## Dictionary Lookups, Mutation & Order

Direct subscripting (`d[k]`) raises `KeyError` when `k` is missing; `.get(k, default)` returns `default` without mutating the dict, and `.pop(k, default)` removes and returns a key safely.

::code-wrapper{language="python"}
```python
user = {"name": "Ada", "age": 36}
print(user.get("email", "n/a"))   # 'n/a' — never raises KeyError
user["email"] = "ada@x.com"       # insert or overwrite
del user["age"]                   # remove (raises KeyError if absent)
print(user.pop("missing", None))  # None — safe removal
```
::

Since Python 3.7, dictionaries guarantee **insertion order**. Overwriting an existing key keeps its original slot, whereas deleting and re-inserting moves it to the end:

::code-wrapper{language="python"}
```python
d = {"a": 1, "b": 2}
d["a"] = 99                       # {'a': 99, 'b': 2} — position preserved
del d["a"]; d["a"] = 1            # {'b': 2, 'a': 1}  — re-inserted at tail
print(d)
```
::

### `get()` vs `setdefault()` for Grouping

Calling `d.get(k, []).append(x)` is a classic bug: when `k` is missing, `.get()` returns a fresh list *without storing it in `d`*, so your `.append(x)` vanishes into thin air!

::code-wrapper{language="python"}
```python
# ❌ Naive: mutates an unreferenced temporary list
tags: dict[str, list[str]] = {}
tags.get("py", []).append("fast")
print(tags)                       # {} — lost!

# ✅ Pro: setdefault inserts the default list if absent and returns it
tags.setdefault("py", []).append("fast")
print(tags)                       # {'py': ['fast']}
```
::

### Live Views & Mutating While Iterating

`.keys()`, `.values()`, and `.items()` return lightweight **dynamic view objects**, not copied lists. Adding or deleting keys while iterating directly over a dict or its views raises `RuntimeError`:

::code-wrapper{language="python"}
```python
prices = {"a": 10, "b": 0, "c": 25}
view = prices.keys()              # live view — reflects mutations immediately

# ✅ Snapshot keys with list(prices) before deleting in place
for k in list(prices):
    if prices[k] == 0:
        del prices[k]
print(list(view))                 # ['a', 'c']
```
::

## Merging Dictionaries (`|` and `|=`)

Python 3.9+ provides clean union operators for dicts where **right-hand keys win** on collisions:

::code-wrapper{language="python"}
```python
defaults = {"theme": "light", "timeout": 5}
overrides = {"theme": "dark"}

merged = defaults | overrides     # new dict → {'theme': 'dark', 'timeout': 5}
cfg = defaults.copy()
cfg |= overrides                  # in-place merge (like cfg.update(overrides))
print(merged == cfg)              # True
```
::

## `defaultdict` & `Counter`

`collections.defaultdict` invokes a zero-argument factory whenever you subscript a missing key, eliminating boilerplate initialization loops:

::code-wrapper{language="python"}
```python
from collections import defaultdict

groups: defaultdict[str, list[str]] = defaultdict(list)
for word in ["apple", "banana", "avocado"]:
    groups[word[0]].append(word)  # auto-creates [] on first access
print(dict(groups))               # {'a': ['apple', 'avocado'], 'b': ['banana']}
```
::

`collections.Counter` tallies hashable items, returns `0` (not `KeyError`) for unseen keys, and supports multiset arithmetic:

::code-wrapper{language="python"}
```python
from collections import Counter

hits = Counter("mississippi")
print(hits.most_common(2))        # [('i', 4), ('s', 4)]
print(hits["z"])                  # 0 — missing keys never raise KeyError
print(Counter(a=3, b=1) - Counter(a=1, b=2))  # Counter({'a': 2}) — drops <= 0
```
::

## Sets — Fast Algebra & Deduplication

A `set` is a dictionary with keys and no values — unordered, unique, and $O(1)$ for membership and set algebra (`|` union, `&` intersection, `-` difference, `^` symmetric difference).

::code-wrapper{language="python"}
```python
a, b = {1, 2, 3}, {3, 4, 5}
print(a | b, a & b)               # {1, 2, 3, 4, 5} {3}
print(a - b, a ^ b)               # {1, 2} {1, 2, 4, 5}
a.discard(999)                    # safe no-op if missing (.remove(999) raises KeyError)
```
::

Remember that `{}` creates an empty **`dict`**, never an empty set (always write `set()`). And because sets do **not** guarantee insertion order, use `dict.fromkeys()` when deduplicating while keeping original order:

::code-wrapper{language="python"}
```python
emails = ["b@x.com", "a@x.com", "b@x.com", "c@x.com"]
ordered_unique = list(dict.fromkeys(emails))
print(ordered_unique)             # ['b@x.com', 'a@x.com', 'c@x.com']
```
::

## Dict & Set Comprehensions

Comprehensions construct dicts (`{k: v for ...}`) and sets (`{x for ...}`) in a single expression:

::code-wrapper{language="python"}
```python
raw = {"ada": 98, "alan": 72, "grace": 95}
passed = {name.title(): score for name, score in raw.items() if score >= 90}
initials = {name[0] for name in raw}
print(passed, initials)           # {'Ada': 98, 'Grace': 95} {'a', 'g'}
```
::

## Hashability & Performance Cheat Sheet

An object is hashable only if its hash value never changes during its lifetime. Mutable built-ins (`list`, `dict`, `set`) set `__hash__ = None` so you cannot corrupt bucket invariants by mutating a key after insertion. Use `tuple` instead of `list`, and `frozenset` instead of `set`, whenever you need composite keys:

::code-wrapper{language="python"}
```python
routes = {frozenset({"NYC", "LON"}): 3459}
print(routes[frozenset({"LON", "NYC"})])  # 3459 — order-independent key!
```
::

| Operation | `dict` / `set` | `list` | Why It Matters |
|---|---|---|---|
| Membership `x in c` | $O(1)$ average | $O(n)$ scan | 100,000-item `in set` is ~1,000x faster than `in list` |
| Insert / Delete | $O(1)$ average | $O(1)$ end / $O(n)$ mid | Hash buckets avoid array shifting |
| Iteration | $O(n)$ | $O(n)$ | `dict` preserves insertion order; `set` order is arbitrary |

## 💡 Tips & Tricks

- **Performance**: Convert any collection checked repeatedly with `in` inside a loop from a `list` to a `set` (`allowed = set(raw_ids)`) — it drops total runtime from $O(n \times m)$ to $O(n + m)$.
- **Idiom**: Layer configuration overrides (CLI flags -> env vars -> defaults) without copying dictionaries using `collections.ChainMap(cli, env, defaults)`.
- **Safety**: Reach for `frozenset` when memoizing functions or indexing tables by an unordered group of tags or permissions.
- **Clarity**: Set comprehensions and set operators (`missing = required_fields - payload.keys()`) validate dictionary schemas in one readable line: dict `.keys()` views support set algebra directly!

::code-wrapper{language="python"}
```python
required = {"id", "email", "role"}
payload = {"id": 7, "email": "a@b.co"}
print(required - payload.keys())  # {'role'} — dict_keys supports set operators!
```
::

## ⚠️ Edge Cases & Gotchas

- **Read-Triggers-Write on `defaultdict`**: Simply *reading* `d[missing_key]` on a `defaultdict` calls the factory and **inserts `missing_key` into the dict**. Use `d.get(key)` or `key in d` when checking without mutating!
- **Boolean/Numeric Key Collisions**: `{0: "zero", False: "false"}` collapses to `{0: "false"}` because `0 == False` and `hash(0) == hash(False)`. If you must distinguish `bool` from `int` keys, key on `(type(k), k)`.
- **String Pitfall in `set()`**: `set("hello")` iterates characters (`{'h', 'e', 'l', 'o'}`), whereas `{"hello"}` creates a 1-element set containing the string `'hello'`.
- **Non-Deterministic Set Order**: `PYTHONHASHSEED` randomizes string hashes on every interpreter startup to prevent hash-DoS attacks, so `list({"a", "b", "c"})` order can change across runs — wrap in `sorted()` whenever output order must be reproducible.
- **`NaN` Keys Break Lookup**: `float('nan') != float('nan')`, yet CPython checks identity (`is`) before `==` on bucket lookup — inserting fresh `float('nan')` objects creates duplicate unreachable keys in the same dict!

## 🔍 Spot the Bug

An API rate-limiter uses `defaultdict(int)` to track active callers and exposes an `/admin/status` check. Why does checking an innocent user's quota inflate the active-user metric?

::code-wrapper{language="python"}
```python
from collections import defaultdict

quotas: defaultdict[str, int] = defaultdict(int)

def record_hit(user_id: str) -> None:
    quotas[user_id] += 1

def check_hits(user_id: str) -> int:
    return quotas[user_id]

record_hit("alice")
print(check_hits("bob"), len(quotas))
```
::

<details>
<summary>Answer</summary>

Prints `0 2` instead of `0 1`. Subscripting `quotas["bob"]` inside `check_hits` triggers `defaultdict.__missing__`, which calls `int()` and **permanently inserts `"bob": 0`** into `quotas` even though `"bob"` never made a request.

Use `.get(user_id, 0)` for read-only lookups so missing keys are never inserted:

::code-wrapper{language="python"}
```python
def check_hits(user_id: str) -> int:
    return quotas.get(user_id, 0)
```
::

</details>
