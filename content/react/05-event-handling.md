---
title: "05 — Event Handling"
description: "Synthetic events, delegation, handler patterns."
section: "Foundations"
tags: ["event", "handling"]
---

# 05 — Event Handling

When you write `<button onClick={handleSave}>` in JSX, it looks like an old-school inline HTML `onclick` attribute—but React never attaches thousands of individual listeners to every button in your DOM. Instead, React uses **root-level event delegation**: it attaches a single listener per event type onto your `createRoot` container, catches bubbling browser events, wraps them in a normalized **`SyntheticEvent`**, and dispatches the matching handler from your Fiber tree. Keeping this delegation pipeline in your head explains why `target` vs. `currentTarget` matters, why `stopPropagation` affects analytics listeners, and why calling `fn()` instead of passing `fn` fires during render.

**Practice goal** · Pass parameterized event handlers without firing them at render time, control default browser actions, and contain event bubbling cleanly.

## Quick prediction

What happens as soon as React renders this button—before the user ever touches the mouse?

::code-wrapper{language="javascript"}
```javascript
<button onClick={deleteOrder(order.id)}>Delete Order</button>
```
::

<details>
<summary>Check your reasoning</summary>

`deleteOrder(order.id)` executes **immediately during render**! Whatever it returns (usually `undefined` or a Promise) gets assigned to `onClick`, leaving the button dead on actual clicks—or causing an infinite render loop if `deleteOrder` sets state. Wrap parameterized calls in an arrow function: `onClick={() => deleteOrder(order.id)}`.

</details>

## Passing a Function Reference vs. Invoking It

Event props expect a **function value** that React can invoke *later* when the user interacts.

| Use Case | ❌ Render-Time Invocation Bug | ✅ Deferred Function Reference |
|---|---|---|
| No extra arguments | `onClick={handleSave()}` | `onClick={handleSave}` |
| Needs an item ID | `onClick={remove(item.id)}` | `onClick={() => remove(item.id)}` |
| Needs event + ID | `onClick={edit(e, item.id)}` | `onClick={e => edit(e, item.id)}` |

Inside `.map()` lists, passing a concise inline arrow function per row is clean, idiomatic, and fast:

::code-wrapper{language="javascript"}
```javascript
function OrderList({ orders, onCancel }) {
  return (
    <ul>
      {orders.map(order => (
        <li key={order.id}>
          <span>Order #{order.id}</span>
          <button type="button" onClick={() => onCancel(order.id)}>Cancel</button>
        </li>
      ))}
    </ul>
  )
}
```
::

## `SyntheticEvent` & `target` vs. `currentTarget`

React's `SyntheticEvent` gives you the standard W3C interface (`preventDefault()`, `stopPropagation()`, `key`, `clientX`) across every browser, plus `e.nativeEvent` when you ever need the raw browser event.

The #1 bug in icon buttons comes from confusing `e.target` with `e.currentTarget`:

**❌ Naive `e.target` Read on a Button with Nested Elements**:

::code-wrapper{language="javascript"}
```javascript
function ActionBtn({ actionId, onAction }) {
  return (
    <button data-id={actionId} onClick={e => onAction(e.target.dataset.id)}>
      <svg aria-hidden="true" /> <span>Archive</span>
    </button>
  )
}
```
::

**✅ Pro `e.currentTarget` Read**:

::code-wrapper{language="javascript"}
```javascript
function ActionBtn({ actionId, onAction }) {
  return (
    <button data-id={actionId} onClick={e => onAction(e.currentTarget.dataset.id)}>
      <svg aria-hidden="true" /> <span>Archive</span>
    </button>
  )
}
```
::

**Why**: If the user clicks directly on the `<svg>` or `<span>`, `e.target` points to that child tag (whose `dataset.id` is `undefined`!). `e.currentTarget` **always** points to the `<button>` where `onClick` was registered.

## Root Event Delegation (React 17+)

Prior to React 17, React attached all delegated listeners to `document`, which caused headaches when microfrontends or legacy jQuery widgets called `stopPropagation()`. React 17+ attaches listeners directly to the **root DOM node** passed to `createRoot(rootEl)`:

| Aspect | React ≤ 16 | React 17 / 18 / 19+ |
|---|---|---|
| **Delegation target** | Global `document` node | The `rootEl` passed to `createRoot(rootEl)` |
| **Event pooling** | Pooled & nulled out after handler returned (`e.persist()` needed) | **Removed**—`e.type` and `e.target` remain safe to read asynchronously |
| **Capture phase** | `onClickCapture` | `onClickCapture` (maps to native capture phase at root) |

*(Note: Even without React event pooling, browsers themselves reset `event.currentTarget` to `null` once synchronous dispatch finishes—extract `const form = e.currentTarget` before any `await`!)*

## Essential `preventDefault()` Patterns

React cannot cancel native browser actions unless you call `e.preventDefault()` explicitly. Three spots trip developers most often:

1. **Form submission (`onSubmit`)**: Stops the browser from doing a full-page HTTP GET/POST refresh that wipes all React memory.
2. **Drag-and-drop (`onDragOver`)**: Browsers refuse drop events by default unless `onDragOver` calls `e.preventDefault()`.
3. **Custom client-side links (`onClick` on `<a>`)**: Stops full browser navigation when handing control to a client router.

::code-wrapper{language="javascript"}
```javascript
function QuickSearch({ onSearch }) {
  function handleSubmit(e) {
    e.preventDefault() // Prevents full-page reload!
    const q = new FormData(e.currentTarget).get('q')
    onSearch(String(q ?? '').trim())
  }
  return (
    <form onSubmit={handleSubmit}>
      <input name="q" placeholder="Search docs..." />
      <button type="submit">Go</button>
    </form>
  )
}
```
::

## Bubbling: `stopPropagation()` vs. Backdrop Target Checks

Events bubble up the **React component tree** (even across Portals!). Calling `e.stopPropagation()` on an inner modal box prevents clicks from reaching the backdrop's `onClose`, but it also blinds global click-analytics or open-dropdown-dismiss listeners higher up.

**❌ Aggressive `stopPropagation()` (Blinds Ancestor Listeners)**:

::code-wrapper{language="javascript"}
```javascript
function Modal({ onClose, children }) {
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="dialog" onClick={e => e.stopPropagation()}>{children}</div>
    </div>
  )
}
```
::

**✅ Surgical Target Check (Preserves Normal Bubbling)**:

::code-wrapper{language="javascript"}
```javascript
function Modal({ onClose, children }) {
  function handleBackdropClick(e) {
    if (e.target === e.currentTarget) onClose() // True ONLY when backdrop itself is clicked
  }
  return (
    <div className="backdrop" onClick={handleBackdropClick}>
      <div className="dialog">{children}</div>
    </div>
  )
}
```
::

**Why**: Checking `e.target === e.currentTarget` closes the modal only on direct backdrop clicks while allowing clicks inside `.dialog` to bubble naturally to window/analytics observers.

## 💡 Tips & Tricks

- **Accessibility**: Always attach `onClick` to a real `<button type="button">` (not `<div onClick={...}>`). Native `<button>` gives you Tab focus, Enter/Space activation, and screen-reader semantics for free—and `type="button"` prevents accidental form submission when placed inside a `<form>`!
- **Idiom**: Prefer `onMouseEnter` / `onMouseLeave` over `onMouseOver` / `onMouseOut` for hover menus; `Enter`/`Leave` do not bubble from child elements, eliminating hover flicker.
- **Performance**: Don't prematurely wrap list row handlers in `useCallback`. Inline `onClick={() => onSelect(id)}` allocates in nanoseconds and only matters when passing props to a `React.memo`-optimized heavy subtree.
- **Idiom**: Need capture-phase interception before any child sees an event? Append `Capture` to any React event prop: `onClickCapture`, `onKeyDownCapture`, `onFocusCapture`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: React's `onChange` on `<input>` and `<textarea>` fires on **every single keystroke** (wiring into the native `input` event), unlike plain HTML's `onchange`, which waits until blur. Use `onBlur` when you only want commit-on-leave validation.
- **Gotcha**: React registers wheel and touch listeners (`onWheel`, `onTouchMove`) as **passive** in modern browsers for smooth 60fps scrolling—calling `e.preventDefault()` inside `onWheel` logs `"Unable to preventDefault inside passive event listener"`. Attach a native listener via `ref` with `{ passive: false }` when building custom zoom canvases:

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  const el = canvasRef.current
  const onWheel = e => { e.preventDefault() }
  el?.addEventListener('wheel', onWheel, { passive: false })
  return () => el?.removeEventListener('wheel', onWheel)
}, [])
```
::

- **Gotcha**: Portals (`createPortal(<Modal />, document.body)`) bubble React synthetic events through the **React component parent**, NOT the physical DOM parent! Clicking inside a portaled modal can unexpectedly fire an `onClick` sitting on the React wrapper component that rendered it.
- **Gotcha**: `e.currentTarget` becomes `null` after an `await` boundary because the browser finishes dispatching the event synchronously:

::code-wrapper{language="javascript"}
```javascript
async function handleUpload(e) {
  const input = e.currentTarget // Capture BEFORE await!
  await uploadFile(input.files[0])
  input.value = '' // Safe! (e.currentTarget here would be null)
}
```
::

## 🔍 Spot the Bug

Clicking the "Save Draft" secondary button inside this `<form>` unexpectedly triggers `handlePublish` and publishes the post live! Why?

::code-wrapper{language="javascript"}
```javascript
function PostEditor({ onSaveDraft, onPublish }) {
  return (
    <form onSubmit={e => { e.preventDefault(); onPublish() }}>
      <textarea name="body" />
      <button onClick={onSaveDraft}>Save Draft</button>
      <button type="submit">Publish</button>
    </form>
  )
}
```
::

<details>
<summary>Answer</summary>

According to the HTML specification, **a `<button>` inside a `<form>` without an explicit `type` attribute defaults to `type="submit"`**! Clicking "Save Draft" fires `onSaveDraft` and then immediately bubbles a form submission event that invokes `onSubmit` (`onPublish`).

Always specify `type="button"` on every non-submitting button:

::code-wrapper{language="javascript"}
```javascript
<button type="button" onClick={onSaveDraft}>Save Draft</button>
```
::

</details>
