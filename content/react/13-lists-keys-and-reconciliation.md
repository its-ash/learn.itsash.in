---
title: "13 — Lists, Keys & Reconciliation"
description: "Diffing algorithm, key stability."
section: "Intermediate"
tags: ["lists", "keys", "reconciliation"]
---

# 13 — Lists, Keys & Reconciliation

Whenever you sort a table, filter search results, or delete a message, React has to figure out which existing DOM nodes and component instances correspond to which items in the new array. Under the hood, React's Fiber reconciler runs an O(n) heuristic pass: without stable `key` props, it pairs old and new children purely by array index. A pro treats `key` not as a warning silencer, but as an explicit **identity contract** telling React whether to preserve, move, or destroy state.

**Practice goal** · Reorder rows while retaining each input draft.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
<Row key={index} item={item} />
```
::

<details>
<summary>Check your reasoning</summary>

Transfers local state or draft input text to the wrong item after sorting or deleting from the top/middle, because `key={index}` binds component identity to array position rather than the data record. Use a stable record ID (`key={item.id}`).

</details>

## How O(n) Reconciliation Works

A general tree-diff algorithm takes O(n³) operations — unusable at 60fps. React reduces diffing to **O(n)** using two rules:

1. **Different element type → full teardown**: Switching `<div>` to `<section>` or `<TabA />` to `<TabB />` destroys the entire old Fiber subtree (unmounting DOM + state + effects) and mounts a fresh tree.
2. **Same element type → reuse Fiber & update props**: If type and identity match, React keeps the DOM node and local `useState` alive, mutating only changed props.

For arrays of siblings, position becomes ambiguous the moment items insert, delete, or reorder:

| Scenario (`[A, B]` → `[B]`) | Positional Matching (No Key or `key={index}`) | Stable Key Matching (`key={item.id}`) |
| --- | --- | --- |
| **Index 0 check** | Old `0` (`A`) paired with New `0` (`B`) — mutated in place! | Key `"a"` missing → unmounted cleanly |
| **Remaining item `B`** | Inherits `A`'s old DOM node & `useState` | Key `"b"` matched → moved intact with its own state |
| **Trailing node** | Old index `1` (`B`'s old Fiber) unmounted | Nothing extra touched |

## The Index-as-Key Trap

When list items hold local `useState`, uncontrolled inputs (`defaultValue`, `defaultChecked`), or CSS transitions, `key={index}` silently attaches old state to new records.

**❌ Naive Index Key**

::code-wrapper{language="javascript"}
```javascript
{todos.map((todo, index) => (
  <li key={index}>
    <input type="checkbox" defaultChecked={todo.done} /> {todo.text}
  </li>
))}
```
::

**✅ Pro Fix**

::code-wrapper{language="javascript"}
```javascript
{todos.map(todo => (
  <li key={todo.id}>
    <input type="checkbox" defaultChecked={todo.done} /> {todo.text}
  </li>
))}
```
::

**Why**: If item 0 is checked and deleted, item 1 shifts to index `0`. With `key={index}`, React sees `key={0}` before and after, reuses item 0's `<input>` DOM node, and skips `defaultChecked` (which only applies on initial mount) — leaving item 1 falsely checked!

### When `key={index}` Is Actually Safe

Index keys are valid **only** when all three invariants hold simultaneously:
1. The list is static or append-only (never sorted, filtered, or deleted from the start/middle).
2. Items have no natural ID.
3. Rows hold zero local state, refs, uncontrolled inputs, or exit animations.

## Key Rules: Stable, Sibling-Unique, Outermost

Keys must come from the data (`item.id`, SKU, slug) — never generated on the fly during render.

**❌ Render-Time Random Key (Worst Performance Bug)**

::code-wrapper{language="javascript"}
```javascript
{items.map(item => <Row key={crypto.randomUUID()} item={item} />)}
```
::

**✅ Stable Key on the Direct `.map()` Element**

::code-wrapper{language="javascript"}
```javascript
{items.map(item => <Row key={item.id} item={item} />)}
```
::

**Why**: Calling `Math.random()` or `crypto.randomUUID()` during render produces a brand-new key on every parent render. React unmounts and remounts every single row on every keystroke, destroying input focus, scroll position, and performance.

When a single mapped item returns multiple sibling elements without a wrapper `<div>`, use an explicit `<Fragment key={...}>` (the `<>` shorthand cannot accept attributes):

::code-wrapper{language="javascript"}
```javascript
import { Fragment } from 'react'

function Glossary({ terms }) {
  return (
    <dl>
      {terms.map(t => (
        <Fragment key={t.id}>
          <dt>{t.word}</dt>
          <dd>{t.meaning}</dd>
        </Fragment>
      ))}
    </dl>
  )
}
```
::

## Deliberately Forcing a Remount with `key`

Because changing an element's `key` instructs React that it is a **completely different component instance**, `key` doubles as the cleanest state-reset primitive in React.

::code-wrapper{language="javascript"}
```javascript
function UserWorkspace({ selectedUserId }) {
  // Switching selectedUserId unmounts the old draft editor and mounts a clean one
  return <ProfileDraftEditor key={selectedUserId} userId={selectedUserId} />
}
```
::

No `useEffect` syncing props into state is required — React tears down the old user's Fiber and initializes fresh `useState` hooks for the new `selectedUserId` in a single render pass.

## Assigning Keys When External Data Lacks IDs

If third-party data (such as parsed CSV rows) arrives without IDs, assign IDs **once at ingestion time** — never inside JSX:

::code-wrapper{language="javascript"}
```javascript
function ingestRows(rawRows) {
  return rawRows.map(data => ({ id: crypto.randomUUID(), data }))
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Key on the **outermost** element returned inside `.map()` (`<UserRow key={u.id} />`), never on the `<tr>` hidden inside `UserRow`.
- **Debug**: Whenever local state, input focus, or animations "jump" to a neighbor row after sorting or deleting, search for `key={index}` or duplicate keys first.
- **Idiom**: Keys only need to be unique **among direct siblings in the same array** — `orders.map(o => <Order key={o.id} />)` and `users.map(u => <User key={u.id} />)` can safely share numeric IDs in adjacent lists.
- **Performance**: For lists exceeding ~200 rows, combine stable data keys with window virtualization (`@tanstack/react-virtual`) so offscreen DOM nodes aren't mounted simultaneously.
- **Clarity**: Use `<Form key={version} />` (incrementing `version` on reset) to reset complex multi-component forms to initial defaults in one line.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Composite Keys Containing `index`)**: Writing ``key={`${item.name}-${index}`}`` does **not** fix index instability — when the list reorders, `index` changes, changing the string and breaking identity anyway.
- **Gotcha (Duplicate Keys Corrupt Lists)**: If two siblings share `key="42"`, React logs a dev warning and can leave ghost DOM nodes behind on deletion because its internal `Map(key → Fiber)` overwrites the earlier entry.
- **Gotcha (`key` Is Stripped from `props`)**: Components cannot read `props.key` (it evaluates to `undefined`). Pass an explicit prop if the child needs the ID:

::code-wrapper{language="javascript"}
```javascript
<InvoiceRow key={inv.id} invoiceId={inv.id} />
```
::

- **Gotcha (Optimistic Temp ID → Real Server ID)**: Replacing `id: "temp-1"` with `id: 984` after a `POST` response changes `key`, remounting that row (losing input focus or restarting entry animations). Keep a stable client-generated `clientKey` on optimistic items if the row remains editable during save.
- **Gotcha (Inline Component Definition Inside Render)**: Defining `const Row = () => <li />` inside a parent component creates a new function reference every render — rule #1 of reconciliation sees a "new element type" and remounts every row even when keys are 100% stable!

## 🔍 Spot the Bug

Users type notes into a sortable candidate list, click "Sort A–Z", and watch their typed drafts end up attached to the wrong candidates:

::code-wrapper{language="javascript"}
```javascript
function CandidateList({ candidates }) {
  const [asc, setAsc] = useState(true)
  const sorted = [...candidates].sort((a, b) =>
    asc ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name)
  )
  return (
    <>
      <button onClick={() => setAsc(a => !a)}>Flip Sort</button>
      {sorted.map((c, i) => <CandidateRow key={`${i}`} candidate={c} />)}
    </>
  )
}
```
::

<details>
<summary>Answer</summary>

`key={`${i}`}` keys each `CandidateRow` by its post-sort array position (`"0"`, `"1"`, ...). When `Flip Sort` reverses `sorted`, React pairs the new index `0` candidate with the old `key="0"` `CandidateRow` Fiber — keeping whatever local draft state was typed at row 0 while swapping `candidate` props underneath it.

**Fix**: key by the candidate's stable record identifier:

::code-wrapper{language="javascript"}
```javascript
{sorted.map(c => <CandidateRow key={c.id} candidate={c} />)}
```
::

Now each `CandidateRow` Fiber moves across the DOM alongside its matching candidate record, keeping every draft paired with the right person.

</details>
