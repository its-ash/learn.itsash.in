---
title: "08 — `useRef` & DOM Access"
description: "Mutable values, imperative DOM access."
section: "Intermediate"
tags: ["useref", "dom", "access"]
---

# 08 — `useRef` & DOM Access

Sometimes a component needs to remember an interval ID, track an imperative Chart.js instance, or call `.focus()` on a real browser `<input>` without triggering a UI re-render. `useRef` gives your component an escape hatch from React's declarative data flow: a plain `{ current: value }` JavaScript object stored on the Fiber node whose identity stays strictly equal across every render. Mutating `ref.current` happens silently in place — zero state scheduling, zero diffing, zero re-renders.

**Practice goal** · Track render counts without creating a render loop.

## Quick prediction

What does the `<button>` display after clicking it three times?

::code-wrapper{language="javascript"}
```javascript
function Counter() {
  const countRef = useRef(0)
  return <button onClick={() => { countRef.current += 1 }}>{countRef.current}</button>
}
```
::

<details>
<summary>Check your reasoning</summary>

The button displays `0` after all three clicks! `countRef.current` becomes `3` in memory, but mutating `.current` never notifies React's scheduler. Until an unrelated state or prop update forces `Counter` to re-render, the DOM stays frozen at `0`.

</details>

## `useRef` vs `useState` vs Local Variables

Choosing the right storage container comes down to persistence and reactivity:

| Mechanism | Survives Re-renders? | Triggers Re-render on Change? | Safe to Read/Write in Render? |
|---|---|---|---|
| `let x = 0` inside component | No (reset every render) | No | Yes (ephemeral calculation) |
| `useState(0)` | Yes | **Yes** | Read: Yes · Write: Never |
| `useRef(0)` | Yes | **No** | **No** (mutate/read in handlers & effects) |

Use `useState` for anything visible on screen. Use `useRef` for behind-the-scenes bookkeeping like timer handles, WebSocket instances, or gesture coordinates:

::code-wrapper{language="javascript" filename="stopwatch_timer.js"}
```javascript
function Stopwatch() {
  const [seconds, setSeconds] = useState(0)
  const intervalRef = useRef(null) // internal handle — UI doesn't render the ID itself

  const start = () => {
    if (intervalRef.current !== null) return
    intervalRef.current = setInterval(() => setSeconds(s => s + 1), 1000)
  }
  const stop = () => { clearInterval(intervalRef.current); intervalRef.current = null }

  useEffect(() => stop, []) // cleanup on unmount
  return <button onClick={start}>{seconds}s (Double-click safe)</button>
}
```
::

## Imperative DOM Access & Focus Management

Pass `ref={myRef}` to a host JSX tag (`<input>`, `<dialog>`, `<canvas>`) and React sets `myRef.current` to the underlying DOM node during the **commit phase** (and resets it to `null` on unmount, or calls your ref cleanup in React 19).

::code-wrapper{language="javascript" filename="modal_focus.js"}
```javascript
function Modal({ isOpen, children }) {
  const dialogRef = useRef(null)
  const triggerRef = useRef(null)

  useEffect(() => {
    if (isOpen) {
      triggerRef.current = document.activeElement
      dialogRef.current?.focus()
    } else {
      triggerRef.current?.focus() // restore keyboard focus for accessibility
    }
  }, [isOpen])

  return isOpen ? <div ref={dialogRef} tabIndex={-1} role="dialog">{children}</div> : null
}
```
::

## Layout Measurement Without Flicker (`useLayoutEffect`)

**❌ Naive Measurement** — Measuring DOM geometry inside `useEffect`:

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  const rect = boxRef.current.getBoundingClientRect()
  setTop(rect.top - 40) // browser ALREADY painted at top=0 → visible 1-frame jump!
}, [])
```
::

**✅ Pro Fix** — Measure synchronously before paint with `useLayoutEffect`:

::code-wrapper{language="javascript" filename="tooltip_layout.js"}
```javascript
useLayoutEffect(() => {
  if (!targetRef.current || !tipRef.current) return
  const target = targetRef.current.getBoundingClientRect()
  const tip = tipRef.current.getBoundingClientRect()
  setCoords({ top: target.top - tip.height - 8, left: target.left })
}, [targetRef])
```
::

**Why**: `useLayoutEffect` fires **synchronously after React mutates the DOM but before the browser paints pixels**. React processes your `setCoords` re-render immediately in the same frame, so the user never sees the tooltip flash at `(0, 0)`.

## Callback Refs for Dynamic Mounts

An object ref (`useRef(null)`) does **not** notify you when a conditionally rendered child (`{open && <video ref={ref} />}`) mounts later. A **callback ref** runs at the exact commit moment a DOM node attaches or detaches.

::code-wrapper{language="javascript" filename="callback_ref.js"}
```javascript
const measureRef = useCallback((node) => {
  if (!node) return // node is null on detach (or omit if returning a React 19 cleanup fn)
  const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
  observer.observe(node)
  return () => observer.disconnect() // React 19+ supports cleanup functions on callback refs!
}, [])
```
::

## Passing Refs to Custom Components & `useImperativeHandle`

In **React 19+**, `ref` is passed as a regular prop — `forwardRef` is no longer required (though still supported in React 18 codebases). Pair it with `useImperativeHandle` when you want to expose a narrow, safe method contract instead of leaking your internal DOM structure:

::code-wrapper{language="javascript" filename="imperative_input.js"}
```javascript
function PinInput({ ref, ...props }) {
  const inputRef = useRef(null)
  useImperativeHandle(ref, () => ({
    focus: () => inputRef.current?.focus(),
    shakeAndClear: () => { if (inputRef.current) inputRef.current.value = '' },
  }), [])

  return <input ref={inputRef} {...props} />
}
```
::

*(In React 18 and earlier, wrap the component as `forwardRef(function PinInput(props, ref) { ... })`.)*

## 💡 Tips & Tricks

- **Performance**: Stabilize callback refs with `useCallback` (or React 19 ref cleanups). An inline `ref={node => ...}` creates a new function identity every render, causing React to call the old ref with `null` and the new ref with `node` on every single update!
- **Accessibility**: Add `tabIndex={-1}` to non-interactive containers (`<div>`, `<section>`, `<h1>`) when you need to move focus to them programmatically via `ref.current?.focus()` without adding them to the normal `Tab` key order.
- **Memory**: When wrapping non-React widgets (Mapbox, D3, Monaco, Chart.js), store the widget instance in a second ref (`instanceRef.current = new Map(domRef.current)`) and call `.destroy()` or `.dispose()` in effect cleanup.
- **Idiom**: Manage a dynamic list of refs with a single `useRef(new Map())` keyed by item ID rather than calling `useRef` inside `.map()` (which violates the Rules of Hooks):

::code-wrapper{language="javascript"}
```javascript
<li ref={node => node ? itemsRef.current.set(id, node) : itemsRef.current.delete(id)} />
```
::

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Mutating or Reading `ref.current` During Render)**: Render functions must stay pure so Concurrent React can pause, discard, or replay renders safely. Mutating `ref.current` in the component body produces unpredictable values under `<StrictMode>` and concurrent transitions:

::code-wrapper{language="javascript"}
```javascript
// ❌ Impure render: double-increments in StrictMode & aborted concurrent renders!
rendersRef.current += 1
// ✅ Pure: mutate inside useEffect after the render actually commits
useEffect(() => { rendersRef.current += 1 })
```
::

- **Gotcha (`ref.current` Is `null` on First Render & SSR)**: DOM nodes do not exist while your component function is executing or during Server-Side Rendering. Always guard imperative calls with optional chaining (`inputRef.current?.select()`) inside effects or event handlers.
- **Gotcha (Expensive `useRef` Initializer Runs Every Render)**: Unlike `useState(() => new HeavyParser())`, `useRef` does **not** accept a lazy initializer function! `useRef(new HeavyParser())` allocates and throws away a `HeavyParser` on every render. Lazy-init refs manually:

::code-wrapper{language="javascript"}
```javascript
const parserRef = useRef(null)
if (parserRef.current === null) parserRef.current = new HeavyParser()
```
::

- **Gotcha (`useLayoutEffect` Blocks Paint & Warns on SSR)**: Never run network fetches or heavy loops inside `useLayoutEffect` — it freezes the main thread before paint and logs hydration warnings on the server because no DOM layout exists during SSR.

## 🔍 Spot the Bug

Clicking "Focus Input" throws `TypeError: inputRef.current.focus is not a function` (or `Cannot read properties of null` in React 18/19):

::code-wrapper{language="javascript" filename="spot_the_bug.js"}
```javascript
function TextField({ label }) {
  return <label>{label}<input type="text" /></label>
}
function SearchForm() {
  const inputRef = useRef(null)
  return (
    <>
      <TextField ref={inputRef} label="Query" />
      <button onClick={() => inputRef.current.focus()}>Focus Input</button>
    </>
  )
}
```
::

<details>
<summary>Answer</summary>

Custom components **never** forward refs to an inner DOM element automatically (because React cannot guess whether `ref` belongs on `<label>` or `<input>`). Because `TextField` ignores the `ref` prop (and isn't using `forwardRef` in React 18), `inputRef.current` stays `null`!

**Fix**: Destructure `ref` in React 19 (or wrap with `forwardRef` in React 18) and attach it explicitly to `<input>`, plus use optional chaining:

::code-wrapper{language="javascript"}
```javascript
function TextField({ label, ref }) {
  return <label>{label}<input ref={ref} type="text" /></label>
}
// And in SearchForm: onClick={() => inputRef.current?.focus()}
```
::

</details>
