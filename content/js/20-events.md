---
title: "20 — Event System: Bubbling, Capturing, Delegation & Custom Events"
description: "Capture/bubble, delegation, stopPropagation, CustomEvent, passive listeners — master browser events"
section: "Advanced"
tags: ["events"]
---

# 20 — Event System: Bubbling, Capturing, Delegation & Custom Events

Every user click, keypress, or touch travels down the DOM tree from `window` to the deepest clicked node and then bubbles right back up. Attaching thousands of individual listeners wastes memory and breaks whenever dynamic rows render, while non-passive scroll listeners stall the browser's compositor thread and cause visible scroll jank. A pro harnesses three-phase propagation to delegate actions through a single ancestor listener, tears down subscriptions cleanly via `AbortController`, and keeps touch scrolling locked at 60/120fps with `{ passive: true }`.

**Practice goal** · Dispatch a bubbling event and distinguish `event.target` from `event.currentTarget`.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(new Event("save").bubbles);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false`. Synthetic `Event` and `CustomEvent` instances default to `bubbles: false`, meaning ancestor delegation listeners will never see them unless you pass `{ bubbles: true }`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const parent = document.createElement("div");
const child = parent.appendChild(document.createElement("button"));
parent.addEventListener("save", (e) => console.log(e.target === child, e.currentTarget === parent));
child.dispatchEvent(new Event("save", { bubbles: true })); // true true
```
::

`e.target` points to the node that dispatched the event (`child`), while `e.currentTarget` points to the node currently running the listener (`parent`).

</details>

## Three-Phase Propagation: Capture → Target → Bubble

When a user clicks a `<button>` nested inside `<div>` → `<body>` → `<html>`, the browser dispatches the `MouseEvent` along a deterministic round-trip path:

| Phase | `event.eventPhase` | Direction | Listener Registration |
|---|---|---|---|
| **1. Capturing** | `1` (`CAPTURING_PHASE`) | `window` → `document` → `div` | `addEventListener(type, fn, { capture: true })` |
| **2. Target** | `2` (`AT_TARGET`) | Fires directly on `<button>` | Both capture and bubble listeners on target |
| **3. Bubbling** | `3` (`BUBBLING_PHASE`) | `div` → `body` → `document` → `window` | `addEventListener(type, fn)` (default `capture: false`) |

During propagation, two properties tell you *where the click started* versus *whose listener is currently executing*:

::code-wrapper{language="javascript"}
```javascript
const card = document.querySelector("#card");
card.addEventListener("click", (e) => {
  console.log("Origin:", e.target.tagName);        // e.g. "SPAN" inside a button
  console.log("Listener host:", e.currentTarget.id); // always "card"
});
```
::

Registering `{ capture: true }` intercepts events on the way **down** before any child bubble handler runs:

::code-wrapper{language="javascript"}
```javascript
parent.addEventListener("click", () => console.log("1. parent capture"), { capture: true });
parent.addEventListener("click", () => console.log("2. parent bubble"));
// Clicking a child inside parent logs: "1. parent capture" → child listeners → "2. parent bubble"
```
::

## Event Delegation

Attaching a separate click handler to 1,000 list items allocates 1,000 closures and misses items appended later. Delegation attaches **one** listener on the stable container and uses `e.target.closest()` to resolve the clicked item—even when the user clicks an icon `<span>` nested inside the button.

**❌ Naive — `N` Listeners + Broken Dynamic Rows**

::code-wrapper{language="javascript"}
```javascript
document.querySelectorAll(".todo-item").forEach((el) => {
  el.addEventListener("click", () => toggleTodo(el.dataset.id));
}); // newly appended .todo-item elements have NO listener!
```
::

**✅ Pro Fix — Single Delegated Listener with `closest()` + Boundary Guard**

::code-wrapper{language="javascript"}
```javascript
const list = document.querySelector("#todo-list");
list.addEventListener("click", (e) => {
  const item = e.target.closest(".todo-item");
  if (!item || !list.contains(item)) return; // ignore clicks outside items
  toggleTodo(item.dataset.id);
});
```
::

**Why**: Events bubble naturally from any nested `<svg>` or `<span>` up to `#todo-list`; `closest(".todo-item")` walks upward to find the logical row, and `list.contains(item)` ensures a nested portal or outer ancestor wasn't matched accidentally.

## Controlling Propagation & Browser Defaults

Beginners frequently confuse stopping propagation with cancelling the browser's built-in action (like form submission or link navigation). They are completely orthogonal switches:

| Method | Cancels Browser Default Action? | Stops Ancestor Listeners? | Stops Sibling Listeners on Same Node? |
|---|---|---|---|
| `e.preventDefault()` | **Yes** (if `e.cancelable`) | No (still bubbles!) | No |
| `e.stopPropagation()` | No | **Yes** | No (remaining listeners on same node run) |
| `e.stopImmediatePropagation()` | No | **Yes** | **Yes** (halts right after current listener) |

Notice the exact difference when two listeners sit on the **same** button:

::code-wrapper{language="javascript"}
```javascript
btn.addEventListener("click", (e) => {
  e.stopPropagation(); // blocks parent, NOT sibling listeners on btn!
  console.log("first");
});
btn.addEventListener("click", () => console.log("second")); // STILL FIRES!
```
::

To halt sibling listeners registered later on the exact same element, call `e.stopImmediatePropagation()` instead.

## `CustomEvent`, `EventTarget` & `AbortController` Teardown

Any domain store or service can subclass the built-in `EventTarget` interface—no third-party pub/sub package required—and carry typed payloads on `CustomEvent.detail`:

::code-wrapper{language="javascript"}
```javascript
class CartStore extends EventTarget {
  add(sku) {
    this.dispatchEvent(new CustomEvent("cart:add", { detail: { sku } }));
  }
}
const cart = new CartStore();
cart.addEventListener("cart:add", (e) => console.log("Added:", e.detail.sku));
cart.add("JS-PRO-01");
```
::

When tearing down UI components, manually calling `removeEventListener` for six handlers requires saving six function references and matching options. Passing a shared `AbortSignal` unsubscribes every listener in one `.abort()` call:

::code-wrapper{language="javascript"}
```javascript
function mountModal(modal) {
  const ac = new AbortController();
  const opts = { signal: ac.signal };
  window.addEventListener("keydown", (e) => e.key === "Escape" && close(), opts);
  window.addEventListener("resize", repositionModal, opts);
  return () => ac.abort(); // removes BOTH listeners at once, even inline arrows!
}
```
::

## Passive Listeners & Compositor Smoothness

On mobile and trackpads, the browser's GPU compositor wants to scroll the page immediately on `touchmove` or `wheel`. If a JS listener might call `e.preventDefault()`, the compositor **must stall every frame** until the main thread finishes running your JS callback!

**❌ Naive — Blocking the Compositor Thread on Touch/Wheel**

::code-wrapper{language="javascript"}
```javascript
document.addEventListener("touchmove", () => {
  updateScrollProgress(); // browser waits for JS before scrolling if passive is false!
}, { passive: false });
```
::

**✅ Pro Fix — Promise Not to Cancel via `{ passive: true }`**

::code-wrapper{language="javascript"}
```javascript
document.addEventListener("touchmove", () => {
  updateScrollProgress();
}, { passive: true }); // compositor scrolls immediately on GPU thread; zero jank
```
::

**Why**: `{ passive: true }` guarantees to the rendering engine upfront that `preventDefault()` will not be honored, decoupling hardware-accelerated scrolling from main-thread JavaScript pauses.

## 💡 Tips & Tricks

- **Idiom**: Use `{ once: true }` for one-shot lifecycle or transition hooks (`el.addEventListener("animationend", cleanup, { once: true })`) so the engine garbage-collects the listener automatically after its first firing.
- **Clarity**: Route multiple toolbar buttons through one delegated listener using `data-action` attributes:

::code-wrapper{language="javascript"}
```javascript
toolbar.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-action]");
  if (btn) actions[btn.dataset.action]?.(btn.dataset.id);
});
```
::

- **Shadow DOM**: Set `{ bubbles: true, composed: true }` on `CustomEvent` when an event emitted inside a Shadow DOM web component needs to cross the shadow boundary to outer document listeners.
- **Safety**: Check `if (e.defaultPrevented) return;` in global shortcut or analytics handlers so you don't double-handle an event a child component already cancelled.
- **Debug**: Check `e.isTrusted` to distinguish real hardware user input (`true`) from script-generated `dispatchEvent()` calls (`false`).

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Inline arrow functions passed to `addEventListener` cannot be removed with `removeEventListener` unless you stored the exact function reference—or passed `{ signal: controller.signal }`:

::code-wrapper{language="javascript"}
```javascript
el.addEventListener("click", () => run());
el.removeEventListener("click", () => run()); // NO-OP! Two distinct function objects!
```
::

- **Gotcha**: Not all DOM events bubble! `focus` and `blur` do **not** bubble (use `focusin` and `focusout` for delegation); `mouseenter` and `mouseleave` do **not** bubble (use `mouseover` / `mouseout` or `pointerover` / `pointerout`).
- **Gotcha**: Inside an arrow-function listener, `this` is lexically bound to the outer scope—**not** the element. Read `e.currentTarget` instead of `this`.
- **Gotcha**: Calling `removeEventListener(type, fn)` fails silently if the listener was registered during the **capture** phase (`{ capture: true }`) unless you also pass `{ capture: true }` to `removeEventListener`.
- **Gotcha**: Calling `e.preventDefault()` inside a `{ passive: true }` listener is ignored and logs a console error (`Unable to preventDefault inside passive event listener invocation`).

## 🧠 Quick Quiz

When a user clicks `#inner` inside `<div id="outer"><button id="inner">Go</button></div>`, in what exact order do these four listeners log?

::code-wrapper{language="javascript"}
```javascript
outer.addEventListener("click", () => console.log("A"));
outer.addEventListener("click", () => console.log("B"), { capture: true });
inner.addEventListener("click", () => console.log("C"));
inner.addEventListener("click", () => console.log("D"), { capture: true });
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="shell"}
```shell
B
D
C
A
```
::

1. **Capture phase (`window` → `#outer`)**: `#outer`'s capture listener fires first → **`B`**.
2. **Target phase (`#inner`)**: `#inner` is the event target; capture listeners fire before bubble listeners on the target in modern browsers → **`D`**, then **`C`**.
3. **Bubble phase (`#inner` → `#outer`)**: `#outer`'s default bubble listener fires on the way back up → **`A`**.

</details>
