---
title: "10 — `useReducer` & Complex State"
description: "Action-based state transitions."
section: "Intermediate"
tags: ["usereducer", "complex", "state"]
---

# 10 — `useReducer` & Complex State

When one user interaction has to update four coupled state variables at once — clearing errors, toggling `isSubmitting`, validating fields, and recording history — scattered `useState` setters quickly drift out of sync. `useReducer` moves *how* state changes out of event handlers and into a single, pure `(state, action) => nextState` transition function. Your UI components simply announce **what happened** (`dispatch({ type: 'submit' })`), while the reducer enforces every invariant in one unit-testable place.

**Practice goal** · Log the committed state after a reset.

## Quick prediction

Suppose `state.count` is currently `5`. What does `console.log(state.count)` print immediately after `dispatch`?

::code-wrapper{language="javascript"}
```javascript
dispatch({ type: 'reset' }); console.log(state.count)
```
::

<details>
<summary>Check your reasoning</summary>

It prints `5`! Just like `useState` setters, `dispatch` **schedules** a state transition for the *next* render rather than mutating the current render's `state` variable in place. The current closure still holds the immutable snapshot `{ count: 5 }` until React calls your component function again.

</details>

## `useState` vs `useReducer`: Choosing the Right Tool

| Signal in Your Component | Prefer `useState` | Prefer `useReducer` |
|---|---|---|
| Number & coupling of fields | 1–2 independent primitives | 3+ fields that change together atomically |
| Transition rules | Direct value assignment (`setOpen(true)`) | Multi-step domain rules or finite state machines |
| Debugging & auditability | Simple UI toggles | Named domain events (`'item_added'`, `'checkout_failed'`) |
| Unit testing | Tested through component rendering | Pure JS function tested directly (`expect(reducer(s, a))`) |
| Prop/Context passing | Multiple `setX`, `setY`, `setZ` callbacks | One permanently stable `dispatch` function |

## Reducer Anatomy & Pure Transitions

A reducer takes the current `state` and an `action` object, computes the next state **without mutating inputs or triggering side effects**, and returns a new reference when data changes:

::code-wrapper{language="javascript" filename="counter_reducer.js"}
```javascript
const initial = { count: 0, step: 1 }

function reducer(state, action) {
  switch (action.type) {
    case 'increment': return { ...state, count: state.count + state.step }
    case 'set_step':  return { ...state, step: action.step }
    case 'reset':     return initial
    default:          throw new Error(`Unhandled action: ${action.type}`)
  }
}

function StepCounter() {
  const [state, dispatch] = useReducer(reducer, initial)
  return <button onClick={() => dispatch({ type: 'increment' })}>+{state.step}: {state.count}</button>
}
```
::

## Making Impossible States Unreachable (State Machines)

**❌ Naive Multi-`useState`** — Independent booleans allow contradictory states (`loading === true` *and* `error !== null` *and* stale `data`):

::code-wrapper{language="javascript"}
```javascript
const [loading, setLoading] = useState(false)
const [error, setError] = useState(null)
const [data, setData] = useState(null)
// Forgot setError(null) on retry? UI renders Spinner AND red ErrorBanner simultaneously!
```
::

**✅ Pro Fix** — Model explicit status transitions in a reducer (even better with a TypeScript discriminated union):

::code-wrapper{language="typescript" filename="request_machine.ts"}
```typescript
type State<T> =
  | { status: 'idle' | 'loading'; data: null; error: null }
  | { status: 'success'; data: T; error: null }
  | { status: 'error'; data: null; error: string }

type Action<T> = { type: 'start' } | { type: 'resolve'; data: T } | { type: 'reject'; error: string }

function requestReducer<T>(_state: State<T>, action: Action<T>): State<T> {
  switch (action.type) {
    case 'start':   return { status: 'loading', data: null, error: null }
    case 'resolve': return { status: 'success', data: action.data, error: null }
    case 'reject':  return { status: 'error', data: null, error: action.error }
  }
}
```
::

**Why**: Every transition constructs the complete legal state shape at once. Forgetting to clear `error` on `'start'` becomes impossible at the type and runtime level.

## Coordinated Multi-Field Form Updates

When editing a form field must simultaneously update `values`, clear field-level `errors`, and preserve `touched` flags, one dispatched action keeps event handlers clean and declarative:

::code-wrapper{language="javascript" filename="form_reducer.js"}
```javascript
function formReducer(state, action) {
  switch (action.type) {
    case 'change':
      return {
        ...state,
        values: { ...state.values, [action.field]: action.value },
        errors: { ...state.errors, [action.field]: null },
      }
    case 'submit_fail':
      return { ...state, submitting: false, errors: action.errors }
    default:
      return state
  }
}
```
::

## Lazy Initialization (3rd Argument)

Passing `computeInitialState(props)` as the 2nd argument runs that function on **every render** even though React only uses it on mount! Pass the initializer function as the **3rd argument** (`useReducer(reducer, initArg, initFn)`) so expensive setup runs once:

::code-wrapper{language="javascript" filename="lazy_reducer.js"}
```javascript
function initDraft(storageKey) {
  const raw = typeof window !== 'undefined' ? localStorage.getItem(storageKey) : null
  return raw ? JSON.parse(raw) : { text: '', dirty: false }
}

const [draft, dispatch] = useReducer(draftReducer, 'post-draft-42', initDraft)
```
::

## 💡 Tips & Tricks

- **Testing**: Export your reducer as a plain function and unit-test every edge case in milliseconds with Vitest (`expect(reducer(prev, action)).toEqual(next)`) — zero DOM or component mounting needed.
- **Performance**: `dispatch` has **guaranteed referential stability** for the lifetime of the component. Pass `dispatch` directly into `React.memo` children, `useEffect` deps, or a dedicated `DispatchContext` without `useCallback`.
- **Idiom**: Name actions after **past/present domain events** (`'cart_item_removed'`, `'coupon_applied'`) rather than imperative setter clones (`'setItems'`, `'setTotal'`). Event names keep business logic inside the reducer instead of leaking it back into click handlers.
- **Clarity**: When deeply nested immutable spreads (`...state.columns[id].tasks`) get noisy, `use-immer` (`useImmerReducer`) lets you write clean draft mutations that compile into immutable structural sharing automatically.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Mutating `state` in Place Bails Out of Rendering!)**: React compares `Object.is(prevState, nextState)` after calling your reducer. If you mutate `state` and `return state`, `Object.is` sees the **exact same object reference** and skips re-rendering completely:

::code-wrapper{language="javascript"}
```javascript
// ❌ Bug: mutates array in place & returns same state reference → UI never updates!
case 'add': state.items.push(action.item); return state
// ✅ Fix: return new object & array references
case 'add': return { ...state, items: [...state.items, action.item] }
```
::

- **Gotcha (Dropping Sibling Keys Without `...state`)**: Unlike legacy class `this.setState()`, a reducer **replaces** the entire state value with whatever you return. Returning `{ theme: 'dark' }` wipes out `fontSize`, `locale`, and every other key unless you spread `{ ...state, theme: 'dark' }`.
- **Gotcha (Impure Side Effects Inside Reducers)**: In `<StrictMode>` (and concurrent renders), React invokes your reducer **twice** with the same arguments to verify purity. Firing `fetch()`, `localStorage.setItem()`, or analytics inside a reducer will execute duplicate network/storage writes! Trigger side effects in event handlers or `useEffect` instead.
- **Gotcha (Silent Typos in `default: return state`)**: Returning `state` in `default` silently swallows `dispatch({ type: 'incremnet' })`. Throwing `new Error('Unknown action: ' + action.type)` (or an exhaustive TypeScript `never` check) catches typos immediately.

## 🔍 Spot the Bug

Clicking "Add Item" logs the updated array length inside the reducer, yet the `<ul>` on screen never renders the new item (and in `<StrictMode>`, once another state triggers a render, the item appears **twice**!):

::code-wrapper{language="javascript" filename="spot_the_bug.js"}
```javascript
function cartReducer(state, action) {
  switch (action.type) {
    case 'add':
      state.items.push(action.item)
      state.total += action.item.price
      return state
    default:
      return state
  }
}
```
::

<details>
<summary>Answer</summary>

`cartReducer` **mutates `state` in place** and returns the exact same `state` reference.

1. Because `Object.is(prevState, nextState)` is `true`, React concludes nothing changed and **bails out of re-rendering**!
2. Worse, in development `<StrictMode>`, React calls `cartReducer(state, action)` **twice** to detect impurity — mutating the shared `state.items` array twice so two copies of the item and double the price accumulate silently!

**Fix**: Return a brand-new state object and a new `items` array without mutating `state`:

::code-wrapper{language="javascript"}
```javascript
case 'add':
  return {
    ...state,
    items: [...state.items, action.item],
    total: state.total + action.item.price,
  }
```
::

</details>
