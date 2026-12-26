---
title: "07 — Lists & Tuples"
description: "Mutability, slicing, comprehensions, packing/unpacking, `copy`/`deepcopy`."
section: "Intermediate"
tags: ["lists", "tuples"]
---

# 07 — Lists & Tuples

Lists and tuples look almost identical on the surface, yet CPython stores them for two very different jobs: a `list` is an over-allocated dynamic array of `PyObject*` pointers designed to grow and mutate, while a `tuple` is a fixed-size, compact inline pointer record. Choosing the right one determines whether your data can act as a dictionary key, survive accidental mutation across function boundaries, and avoid subtle shared-reference bugs in nested grids and caches.

**Practice goal** · Build three independent inventory rows without sharing inner references.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
rows = [[]] * 2; rows[0].append(1); print(rows)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `[[1], [1]]`. Multiplying a list with `*` duplicates object references, not the objects themselves, so `rows[0]` and `rows[1]` point to the exact same inner list (`rows[0] is rows[1]`). Use `[[] for _ in range(2)]` to allocate a fresh list on every iteration.

</details>

## Lists — Ordered, Mutable Pointer Arrays

A Python `list` holds pointers to arbitrary objects, so mixing types costs nothing extra and `len()` always runs in $O(1)$ time by reading the header's `ob_size` field.

::code-wrapper{language="python"}
```python
nums = [3, 1, 2]
nums.append(4)          # [3, 1, 2, 4] — O(1) amortized
nums.insert(0, 0)       # [0, 3, 1, 2, 4] — O(n) pointer shift
nums.remove(1)          # removes first matching VALUE → [0, 3, 2, 4]
last = nums.pop()       # removes and returns final item → 4
print(nums, last)       # [0, 3, 2] 4
```
::

### `append` vs `extend` vs `+=`

`append(x)` always adds `x` as a single slot, whereas `extend(it)` and `+=` iterate over `it` and append each yielded element. Watch out for strings: because a `str` is iterable, `extend("hi")` unpacks individual characters!

::code-wrapper{language="python"}
```python
a = [1, 2]; a.append([3, 4])      # [1, 2, [3, 4]] — nested list as 1 item
b = [1, 2]; b.extend([3, 4])      # [1, 2, 3, 4]   — unpacked items
c = [1, 2]; c += "ok"             # [1, 2, 'o', 'k'] — += calls __iadd__ (like extend)
# c = c + "ok"                    # TypeError: + requires two lists
print(a, b, c)
```
::

### In-Place Mutation Returns `None`

By CPython convention, methods that mutate a container in place (`sort`, `reverse`, `append`, `extend`, `clear`) return `None` so you never mistake an in-place side effect for a fresh allocation.

::code-wrapper{language="python"}
```python
nums = [3, 1, 2]
# ❌ Naive: assigns None and loses the list reference!
bad = nums.sort()
print(bad, nums)               # None [1, 2, 3]

# ✅ Pro: use sorted() when you want a new list back
fresh = sorted([3, 1, 2])      # [1, 2, 3]
```
::

### The Shared-Row Matrix Trap

`[0] * 3` is safe because `int` is immutable, so sharing pointers to `0` cannot leak mutations. Applying `* 3` to an outer list containing a mutable inner list copies the *pointer* to that single inner list across every row.

::code-wrapper{language="python"}
```python
# ❌ Naive: 3 pointers to the SAME inner list
bad_grid = [[0] * 3] * 3
bad_grid[0][0] = 9
print(bad_grid)                # [[9, 0, 0], [9, 0, 0], [9, 0, 0]]

# ✅ Pro: comprehension evaluates [0] * 3 fresh per row
pro_grid = [[0] * 3 for _ in range(3)]
pro_grid[0][0] = 9
print(pro_grid)                # [[9, 0, 0], [0, 0, 0], [0, 0, 0]]
```
::

## Slicing & Slice Assignment

Reading a slice (`seq[start:stop:step]`) clamps out-of-range bounds silently instead of raising `IndexError` and always allocates a **new shallow copy**.

::code-wrapper{language="python"}
```python
nums = [0, 1, 2, 3, 4, 5]
print(nums[1:4], nums[-2:])    # [1, 2, 3] [4, 5]
print(nums[::2], nums[::-1])   # [0, 2, 4] [5, 4, 3, 2, 1, 0]
print(nums[50:100])            # [] — never raises IndexError
```
::

Assigning to a slice mutates the original list's pointer buffer directly, letting you replace, insert, or delete variable-length ranges in one operation:

::code-wrapper{language="python"}
```python
nums = [0, 1, 2, 3, 4]
nums[1:3] = [10, 20, 30]       # replace 2 items with 3 → [0, 10, 20, 30, 3, 4]
nums[1:4] = []                 # delete range in place  → [0, 3, 4]
nums[1:1] = [99]               # insert without replacing → [0, 99, 3, 4]
print(nums)
```
::

## Compact List Comprehensions

List comprehensions build a new list directly inside a fast bytecode loop without repeated `.append` attribute lookups. Keep filters (`if` at the end) distinct from conditional values (`a if cond else b` at the front).

::code-wrapper{language="python"}
```python
evens = [x * x for x in range(8) if x % 2 == 0]         # [0, 4, 16, 36]
tags = ["even" if x % 2 == 0 else "odd" for x in range(4)]
flat = [n for row in [[1, 2], [3, 4]] for n in row]     # [1, 2, 3, 4]
print(evens, tags, flat)
```
::

## Tuples — Fixed Records & Unpacking

It is the **comma**, not the parentheses, that constructs a tuple (except for the empty tuple `()`). Forgetting the trailing comma in a 1-element tuple silently produces a plain parenthesized expression.

::code-wrapper{language="python"}
```python
coords = 10, 20                # tuple packing → (10, 20)
single = (42,)                 # <class 'tuple'>
not_tuple = (42)               # <class 'int'> — just grouped math!
print(type(single), type(not_tuple))
```
::

Unpacking binds sequence items cleanly by position, supports `a, b = b, a` swaps on the stack without a temp variable, and uses `*rest` to capture remaining elements into a `list`:

::code-wrapper{language="python"}
```python
first, *middle, last = (10, 20, 30, 40, 50)
print(first, middle, last)     # 10 [20, 30, 40] 50

def divmod_pair(a: int, b: int) -> tuple[int, int]:
    return a // b, a % b

q, r = divmod_pair(17, 5)      # 3, 2
```
::

### Why Tuples Exist Alongside Lists

1. **Hashability**: A tuple whose items are all hashable can serve as a `dict` key or `set` element; a `list` never can.
2. **Record semantics**: A tuple signals a fixed heterogeneous record (`(lat, lon)`), whereas a list signals a homogeneous variable-length collection.
3. **Memory efficiency**: CPython caches small tuples and allocates tuples in a single contiguous header+payload block with zero over-allocation slack.

::code-wrapper{language="python"}
```python
grid_cache: dict[tuple[int, int], str] = {(0, 0): "origin"}
print(grid_cache[(0, 0)])      # 'origin'
# grid_cache[[0, 0]] = "fail"  # TypeError: unhashable type: 'list'
```
::

## Copying — Alias vs Shallow vs Deep

Assignment (`b = a`) never copies; both names point to the same object. A **shallow copy** (`a.copy()`, `a[:]`, `list(a)`) allocates a new outer container while sharing references to nested objects. Use `copy.deepcopy()` when nested structures are mutable.

::code-wrapper{language="python"}
```python
import copy

orig = [[1, 2], [3, 4]]
shallow = orig.copy()
deep = copy.deepcopy(orig)

shallow[0].append(99)          # mutates shared inner list!
deep[0].append(-1)             # completely isolated
print(orig, deep)              # [[1, 2, 99], [3, 4]] [[1, 2, -1], [3, 4]]
```
::

## Complexity & Front-Queue Alternatives

| Operation | `list` | `tuple` | Time Complexity |
|---|---|---|---|
| Index read `seq[i]` | Yes | Yes | $O(1)$ |
| Append / pop at end | `.append()` / `.pop()` | N/A | $O(1)$ amortized |
| Insert / pop at index `0` | `.insert(0, x)` / `.pop(0)` | N/A | $O(n)$ pointer shift |
| Value search `x in seq` | Yes | Yes | $O(n)$ linear scan |

Whenever you need fast FIFO queue operations at the front of a sequence, reach for `collections.deque` instead of `list.pop(0)`:

::code-wrapper{language="python"}
```python
from collections import deque

q = deque(["job1", "job2"])
q.appendleft("urgent")         # O(1) — no array shifting
print(q.popleft())             # 'urgent' — O(1)
```
::

## 💡 Tips & Tricks

- **Idiom**: Prefer `sorted(items, key=len, reverse=True)` over `sorted(items, key=len)[::-1]` — it avoids an extra slice copy and preserves true sort stability for tied keys.
- **Clarity**: Grab boundary elements without fragile index math using starred unpacking: `head, *_, tail = records`.
- **Performance**: Maintain an already-sorted list in $O(\log n)$ search time with `bisect.insort(scores, new_score)` instead of re-sorting on every insertion.
- **Safety**: Pass `default=` to `min()` / `max()` on potentially empty lists (`max(scores, default=0)`) so empty inputs don't crash with `ValueError`.
- **Memory**: Convert read-only configuration lists into tuples (`ALLOWED = ("GET", "HEAD")`) so callers cannot accidentally `.append()` to global state.

## ⚠️ Edge Cases & Gotchas

- **Reference Trap**: `[obj] * n` duplicates pointers to `obj` — if `obj` is a list, dict, or mutable instance, mutating one slot mutates all `n` slots simultaneously.
- **Tuple Mutability Paradox**: A tuple is immutable only in *which object pointers it holds*; if a tuple holds a list, mutating that list via `+=` raises `TypeError` *and still mutates the list*!

::code-wrapper{language="python"}
```python
t = ([1, 2],)
try:
    t[0] += [3]                # list.__iadd__ mutates in place, then tuple slot write fails!
except TypeError:
    pass
print(t)                       # ([1, 2, 3],) — mutated despite raising TypeError!
```
::

- **Silent Clamping**: `items[999:1005]` returns `[]` without error — helpful for pagination, dangerous if you assumed out-of-bounds slices would alert you to bad indices.
- **Mutation During Iteration**: Calling `items.remove(x)` inside `for x in items:` shifts subsequent elements left by one index, causing the loop iterator to skip the element immediately following `x`.

::code-wrapper{language="python"}
```python
nums = [1, 2, 2, 3]
for x in nums:                 # ❌ skips the second 2 after index shift!
    if x == 2: nums.remove(x)
print(nums)                    # [1, 2, 3] — use [x for x in nums if x != 2] instead
```
::

- **Lexicographical Comparison**: Lists and tuples compare element-by-element (`[1, 9] < [2, 0]` is `True`), raising `TypeError` if the first differing pair has incompatible types (e.g., `int` vs `str`).

## 🔍 Spot the Bug

A developer writes a helper to normalize batches without touching the caller's nested rows. Why does `raw_batches` still get corrupted?

::code-wrapper{language="python"}
```python
def add_sentinel(batches: list[list[int]]) -> list[list[int]]:
    safe = batches[:]
    for row in safe:
        row.append(-1)
    return safe

raw_batches = [[10, 20], [30]]
add_sentinel(raw_batches)
print(raw_batches)
```
::

<details>
<summary>Answer</summary>

Prints `[[10, 20, -1], [30, -1]]`. `batches[:]` creates a **shallow copy** — `safe` is a brand-new outer list, but `safe[0]` and `safe[1]` still point to the caller's original inner lists. Calling `row.append(-1)` mutates each shared inner list in place.

Build fresh inner lists instead (or use `copy.deepcopy` for arbitrary nesting):

::code-wrapper{language="python"}
```python
def add_sentinel(batches: list[list[int]]) -> list[list[int]]:
    return [[*row, -1] for row in batches]
```
::

</details>
