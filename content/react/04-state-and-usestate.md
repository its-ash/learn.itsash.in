---
title: "04 — State & `useState`"
description: "Local state, batching, functional updates."
section: "Foundations"
tags: ["state", "usestate"]
---

# 04 — State & `useState`

Normal variables declared inside a component vanish every time the function returns, and mutating them never notifies React to repaint the screen. `useState` gives a component **persistent memory tied to its slot in the UI tree**. A pro pictures state not as a live mutable box, but as a **photograph (snapshot) stamped onto each render**: calling `setCount` never alters `count` in the currently running function—it queues an update on the Fiber node and schedules a fresh render where `count` holds the next snapshot.

**Practice goal** · Queue multiple state updates safely in one click, avoid stale closures, and reset state cleanly without `useEffect`.

## Quick prediction

If `count` starts at `0`, what number renders after clicking a button that runs these two lines?

::code-wrapper{language="javascript"}
```javascript
setCount(count + 1)
setCount(count + 1)
```
::

<details>
<summary>Check your reasoning</summary>

The screen renders **`1`**, not `2`! Within this render's closure snapshot, `count` is `0` on both lines—so both calls execute `setCount(0 + 1)`. To build each update on top of the latest queued value, pass a **functional updater**: `setCount(c => c + 1); setCount(c => c + 1)`.

</details>

## State as a Render Snapshot

`useState(initialValue)` returns a two-item tuple: `[currentSnapshot, setNextState]`. Even immediately after calling the setter, the local constant still holds the snapshot from when this render started:

::code-wrapper{language="javascript"}
```javascript
function Counter() {
  const [count, setCount] = useState(0)

  function handleClick() {
    setCount(count + 1)
    console.log(count) // Still logs 0! The new snapshot arrives on the NEXT render.
  }

  return <button onClick={handleClick}>Clicked {count} times</button>
}
```
::

Need the next value right away inside the same event handler (for analytics or validation)? Compute it in a local variable first (`const next = count + 1`), then pass `next` to both `setCount(next)` and `logAnalytics(next)`.

## Direct Updates vs. Functional Updaters

React processes a queue of state updates during the next render. Passing a raw value says *"replace queued state with X"*; passing an updater function `prev => next` says *"feed me the latest queued state and compute the next one"*.

**❌ Naive Direct Value (Overwrites Queued Updates & Traps Stale Closures)**:

::code-wrapper{language="javascript"}
```javascript
function AddThreeButton() {
  const [score, setScore] = useState(0)
  const addThree = () => {
    setScore(score + 1) // Queues: replace with 1
    setScore(score + 1) // Queues: replace with 1
    setScore(score + 1) // Queues: replace with 1 → final score: 1
  }
  return <button onClick={addThree}>{score}</button>
}
```
::

**✅ Pro Functional Updater (Chains Every Queued Step)**:

::code-wrapper{language="javascript"}
```javascript
function AddThreeButton() {
  const [score, setScore] = useState(0)
  const addThree = () => {
    setScore(s => s + 1) // 0 → 1
    setScore(s => s + 1) // 1 → 2
    setScore(s => s + 1) // 2 → 3 → final score: 3
  }
  return <button onClick={addThree}>{score}</button>
}
```
::

**Why**: React pushes each `(s => s + 1)` function onto the hook's update queue and pipes the return value of one directly into `s` of the next. Functional updaters also rescue long-lived `setInterval` callbacks from capturing a frozen `count = 0` from mount!

## Automatic Batching Across Async Boundaries

In React 18+, **all** state updates inside the same synchronous tick—whether inside React events, `setTimeout`, `Promise.then`, or after an `await`—are batched into a **single re-render**:

::code-wrapper{language="javascript"}
```javascript
async function handleCheckout() {
  setIsSubmitting(true)
  setError(null) // Batched with line above → 1 render before await

  const receipt = await submitPayment()
  setReceipt(receipt)
  setIsSubmitting(false) // Batched after await too → 1 render, zero half-baked UI!
}
```
::

## Lazy Initialization: `useState(fn)` vs. `useState(fn())`

Passing a function *call* into `useState` executes that function on **every single render**, even though React throws away the result after mount!

**❌ Naive Eager Call (Runs `JSON.parse` on Every Keystroke Render)**:

::code-wrapper{language="javascript"}
```javascript
const [draft, setDraft] = useState(JSON.parse(localStorage.getItem('draft') ?? '{}'))
```
::

**✅ Pro Lazy Initializer (Pass the Function Reference—Runs Once on Mount)**:

::code-wrapper{language="javascript"}
```javascript
const [draft, setDraft] = useState(() =>
  JSON.parse(localStorage.getItem('draft') ?? '{}')
)
```
::

**Why**: JavaScript evaluates function arguments eagerly before `useState` even runs. Wrapping expensive work in `() => ...` hands `useState` an uncalled function that React invokes strictly during initial mount.

## Immutable Updates for Objects & Arrays

React compares `Object.is(prevState, nextState)` before scheduling a re-render. Mutating an array or object in place leaves its memory address unchanged, so React bails out and the UI stays frozen!

| Operation | ❌ Mutates In Place (UI Won't Update!) | ✅ Creates Fresh Reference (Triggers Render) |
|---|---|---|
| Append item | `items.push(newItem); setItems(items)` | `setItems(prev => [...prev, newItem])` |
| Remove item | `items.splice(idx, 1); setItems(items)` | `setItems(prev => prev.filter(i => i.id !== id))` |
| Update item | `item.done = true; setItems(items)` | `setItems(prev => prev.map(i => i.id === id ? { ...i, done: true } : i))` |
| Update object key | `form.email = v; setForm(form)` | `setForm(prev => ({ ...prev, email: v }))` |

## Derived Values & Resetting State with `key`

Never copy props or existing state into another `useState` and try to keep them synced with `useEffect`. Compute derived data straight during render, and use the `key` prop when you genuinely want fresh local state for a new entity.

**❌ Naive Prop-to-State `useEffect` Sync (Causes Extra Render + Stale Flash)**:

::code-wrapper{language="javascript"}
```javascript
function EditDraft({ user }) {
  const [bio, setBio] = useState(user.bio)
  useEffect(() => { setBio(user.bio) }, [user.bio]) // Flashes old user's bio first!
  return <textarea value={bio} onChange={e => setBio(e.target.value)} />
}
```
::

**✅ Pro `key` Reset Pattern (Zero Effects, Instant Clean Slate)**:

::code-wrapper{language="javascript"}
```javascript
// Child stays simple:
function EditDraft({ initialBio }) {
  const [bio, setBio] = useState(initialBio)
  return <textarea value={bio} onChange={e => setBio(e.target.value)} />
}

// Parent resets state cleanly whenever user.id changes:
// <EditDraft key={user.id} initialBio={user.bio} />
```
::

**Why**: Changing a component's `key` tells React's Fiber reconciler that this is a brand-new conceptual instance, unmounting the old state slot and mounting a fresh one in a single render pass.

## 💡 Tips & Tricks

- **Architecture**: Keep state minimal—if `fullName` or `filteredItems` can be computed from existing props/state (`const fullName = first + ' ' + last`), compute it directly during render instead of storing a redundant `useState` copy.
- **Idiom**: Group fields into one object `useState` when they always transition together (e.g., `{ x, y }` coordinates), and keep independent `useState` hooks when fields change separately. Graduate to `useReducer` (Chapter 10) when one user action updates 3+ interdependent fields.
- **Performance**: Calling `setCount(5)` when `count` is already `5` is a zero-cost bailout (`Object.is(5, 5) === true`), whereas `setUser({ ...user })` allocates a new object reference (`Object.is` is `false`) and forces an unnecessary re-render.
- **Safety**: Keep functional updaters (`prev => next`) **100% pure**—React `StrictMode` calls your updater function twice in development to verify you aren't mutating `prev` in place!

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Never call `useState` inside an `if`, loop, or after an early `return`! React tracks hooks by their **exact call-index order** (`hook[0]`, `hook[1]`, ...) on the component's Fiber node. Skipping a hook shifts every subsequent hook's slot and crashes with `"Rendered fewer hooks than expected"`.
- **Gotcha**: Storing a function *inside* `useState` requires wrapping it in an extra arrow function (`useState(() => myFn)` and `setFn(() => nextFn)`). Otherwise React thinks `myFn` is a lazy initializer or functional updater and calls it immediately!
- **Gotcha**: `Array.prototype.push()` returns the **new array length (a number)**, not the array! Writing `setItems(items.push(x))` mutates the old array *and* overwrites `items` state with the integer `4`, crashing `items.map` on the very next render.
- **Gotcha**: Need to force React to flush a state update synchronously to the DOM *right now* (for example, scrolling to a newly added DOM node before browser paint)? `flushSync` from `'react-dom'` opts out of batching—use it only as a rare last resort.

## 🔍 Spot the Bug

Why does clicking "Sort A–Z" do nothing on screen the first time you click it, even though `names` is updated in memory?

::code-wrapper{language="javascript"}
```javascript
function Roster() {
  const [names, setNames] = useState(['Zoe', 'Ada', 'Max'])

  function sortAlphabetically() {
    setNames(names.sort())
  }

  return <button onClick={sortAlphabetically}>{names.join(', ')}</button>
}
```
::

<details>
<summary>Answer</summary>

`names.sort()` sorts the array **in place** and returns the **exact same array reference** (`names`). When `setNames` checks `Object.is(prevNames, nextNames)`, both references point to the same array in memory (`true`), so React assumes nothing changed and **skips re-rendering**!

Copy before sorting (or use ES2023's immutable `.toSorted()`):

::code-wrapper{language="javascript"}
```javascript
function sortAlphabetically() {
  setNames(prev => prev.toSorted()) // Fresh sorted array reference → triggers re-render!
}
```
::

</details>
