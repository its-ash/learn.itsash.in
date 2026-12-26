---
title: "02 — Template Syntax & Directives"
description: "Compiler patch flags, keyed vnode diffing, modifier chains, v-model expansion, v-if/v-for precedence."
section: "Foundations"
tags: ["template", "syntax", "directives"]
---

# 02 — Template Syntax & Directives

Vue templates look like declarative HTML, but under the hood they are **static analysis input** for Vue's compiler. At build time, Vue separates static markup from dynamic bindings (`{{ }}`, `:prop`, `@event`, `v-for`, `v-if`) and tags dynamic Virtual DOM nodes with bitwise **PatchFlags** so runtime updates touch only what can actually change. Understanding how directives expand into JavaScript expressions and Virtual DOM keys eliminates subtle DOM reuse bugs, accidental truthy strings, and sluggish list updates.

**Practice goal** · Bind a real JavaScript boolean rather than a truthy string literal to toggle a native HTML `disabled` attribute.

## Quick prediction

Is this button clickable or disabled in the browser?

::code-wrapper{language="html"}
```html
<button :disabled="'false'">Save</button>
```
::

<details>
<summary>Check your reasoning</summary>

It stays **disabled**! Inside `:disabled="..."`, Vue evaluates a JavaScript expression. `'false'` (with inner quotes) is a non-empty string, which is **truthy** in JavaScript, so Vue renders `<button disabled>`. Pass the boolean literal `:disabled="false"` (no inner quotes) so Vue removes the `disabled` attribute completely.

</details>

## What Templates Compile Into: PatchFlags

Why do compiled Vue templates often outperform hand-written `h()` render functions? Because the compiler inspects your template at build time, hoists static elements outside the render loop, and marks dynamic VNodes with numeric **PatchFlags**:

::code-wrapper{language="html"}
```html
<div class="card">
  <h1>Static Header</h1>
  <p :class="{ active: isActive }">{{ message }}</p>
</div>
```
::

When `isActive` or `message` changes, Vue skips `<h1>` entirely (hoisted) and checks only `text` + `class` on `<p>` (`PatchFlag = 3 /* TEXT | CLASS */`) instead of diffing every attribute on the tree.

## Keyed List Rendering (`v-for` & `:key`)

When rendering arrays with `v-for`, Vue diffs the old VNode list against the new VNode list to minimize real DOM operations. `:key` tells Vue **which data item** each DOM element belongs to across renders.

**❌ Naive — Keying by array index (`:key="i"`):**

::code-wrapper{language="html"}
```html
<li v-for="(item, i) in items" :key="i">
  <input type="checkbox" /> {{ item.name }}
</li>
```
::

**✅ Pro Fix — Keying by a stable, unique domain identifier (`:key="item.id"`):**

::code-wrapper{language="html"}
```html
<li v-for="item in items" :key="item.id">
  <input type="checkbox" /> {{ item.name }}
</li>
```
::

**Why:** With `:key="i"`, removing `items[0]` shifts every remaining item down one index. Vue sees key `0` still exists, reuses the old first `<li>` DOM node for the second item, and leaves unmanaged DOM state (unchecked/checked inputs, focus, CSS transitions, child component local state) attached to the wrong record!

## The Vue 3 `v-if` + `v-for` Precedence Trap

In Vue 3, **`v-if` has higher precedence than `v-for`** (the exact opposite of Vue 2). Putting both on the same element causes a runtime error because `v-if` runs *before* the loop variable exists.

**❌ Naive — `v-for` and `v-if` on the same element:**

::code-wrapper{language="html"}
```html
<!-- ❌ todo is undefined when v-if evaluates! -->
<li v-for="todo in todos" v-if="!todo.done" :key="todo.id">{{ todo.text }}</li>
```
::

**✅ Pro Fix — Filter with a cached `computed()` property:**

::code-wrapper{language="html"}
```html
<script setup lang="ts">
import { computed } from 'vue'
const activeTodos = computed(() => todos.value.filter(t => !t.done))
</script>

<template>
  <li v-for="todo in activeTodos" :key="todo.id">{{ todo.text }}</li>
</template>
```
::

**Why:** Filtering in `computed()` avoids iterating every hidden item on unrelated re-renders and keeps template nodes 1-to-1 with visible items. (If you only want to conditionally wrap markup per iteration, place `v-for` on `<template v-for="todo in todos" :key="todo.id">` and `v-if` on the child `<li>`.)

## Conditional Rendering: `v-if` vs `v-show`

Choose based on **toggle frequency** vs **initial mount cost**:

| Directive | DOM Behavior | Lifecycle & Memory | Best Use Case |
|---|---|---|---|
| `v-if` | Destroys & recreates DOM/components | Lazy (zero cost if initially `false`); runs `onMounted`/`onUnmounted` on toggle | Modals, heavy charts, auth-gated views, rare toggles |
| `v-show` | Toggles inline `style="display: none"` | Always mounts upfront; stays alive in memory across toggles | Tooltips, dropdown menus, frequently toggled UI panels |
| `v-if` + `<KeepAlive>` | Detaches DOM without destroying Vue instance | Lazy initial mount, then cached in memory (`onActivated`/`onDeactivated`) | Multi-tab workspaces where form/scroll state must persist |

::code-wrapper{language="html"}
```html
<KeepAlive>
  <HeavyAnalyticsChart v-if="showChart" />
</KeepAlive>
<QuickTooltip v-show="isHovering" />
```
::

## Event Modifiers & Exact Key Chains

Vue chains event modifiers left-to-right so your handlers stay pure domain logic instead of `event.preventDefault()` boilerplate:

::code-wrapper{language="html"}
```html
<!-- Stops bubbling, prevents form reload, and detaches after first click -->
<button @click.stop.prevent.once="submitOrder">Pay Now</button>

<!-- .self fires ONLY when clicking the backdrop itself, ignoring clicks inside .modal -->
<div class="backdrop" @click.self="closeModal">
  <div class="modal">Dialog body</div>
</div>

<!-- .exact prevents firing if Shift or Alt are also held -->
<button @click.ctrl.exact="openInNewPane">Open</button>
<input @keydown.meta.enter="sendShortcut" />
```
::

Never combine `.passive` and `.prevent` (e.g. `@touchmove.passive.prevent`): `.passive` promises the browser you will *not* call `preventDefault()` to unlock smooth 60fps scrolling, so `.prevent` will be ignored with a console warning.

## Class, Style & Two-Way `v-model` Expansion

Static `class` and dynamic `:class` merge automatically without overwriting each other, supporting objects and arrays simultaneously:

::code-wrapper{language="html"}
```html
<button class="btn" :class="[{ 'btn-active': isActive }, `btn-${size}`]">
  Apply
</button>
```
::

On native form controls, `v-model` is more than `:value` + `@input` — it compiles to internal directives (`vModelText`, `vModelCheckbox`, `vModelSelect`) that also suppress premature updates mid-IME composition (Chinese/Japanese/Korean input) and support inline modifiers:

::code-wrapper{language="html"}
```html
<!-- Syncs on 'change' (blur), trims whitespace, and parses valid numbers -->
<input v-model.lazy.trim.number="age" type="number" />
```
::

## 💡 Tips & Tricks

- **Performance (`v-memo`)**: In huge lists (1,000+ rows), `v-memo` skips Virtual DOM diffing for a row completely unless one of the dependency values in its array changed:

::code-wrapper{language="html"}
```html
<tr v-for="row in rows" :key="row.id" v-memo="[row.status, row.selected]">
  <td>{{ row.name }}</td>
  <td>{{ row.status }}</td>
</tr>
```
::

- **Performance (`v-once`)**: Add `v-once` to expensive subtrees that never change after initial mount; Vue treats the subtree as static on every subsequent update.
- **Idiom (Object `v-bind` spread & shorthand)**: Pass an object of attributes via `v-bind="inputAttrs"`, or use Vue 3.4+ same-name shorthand `:id` instead of `:id="id"`:

::code-wrapper{language="html"}
```html
<input :id :aria-label="label" v-bind="extraInputAttrs" />
```
::

- **Idiom (Dynamic arguments)**: Bind dynamic attribute or event names with square brackets, such as `<a :[attrName]="url">` or `<button @[eventName]="handle">` (evaluates to `null` to remove the binding cleanly).

## ⚠️ Edge Cases & Gotchas

- **Safety (`v-html` XSS vector)**: Mustache `{{ userBio }}` always HTML-escapes text safely. `v-html="userBio"` injects raw DOM nodes directly — **never** pass user-supplied strings to `v-html` without sanitizing through `DOMPurify.sanitize()` first.
- **Gotcha (`v-for="n in 5"` is 1-indexed)**: Numeric range `v-for="n in 5"` yields `1, 2, 3, 4, 5`, **not** `0..4`! Always check off-by-one indexing when indexing into a zero-based array with `n - 1`.
- **Gotcha (Plain object iteration order)**: `v-for="(val, key) in obj"` follows JavaScript's `Object.keys()` spec: non-negative integer-like keys sort **numerically first** (`"1"`, `"2"`), followed by string keys in insertion order. Use an array or `Map` whenever display order matters.
- **Gotcha (`.number` modifier empty input)**: With `v-model.number="qty"`, clearing the `<input>` sets `qty` to `""` (empty string), not `0` or `null`, because `parseFloat("")` is `NaN` and Vue falls back to the raw value. Type your ref as `number | ''` or normalize before submitting.
- **Gotcha (Sandboxed template globals)**: Template expressions can only access a strict whitelist of globals (`Math`, `Number`, `Date`, `Intl`, `JSON`, `encodeURIComponent`). Reading `window.innerWidth` or `localStorage` directly inside `{{ }}` resolves to `undefined` — expose values from `<script setup>` instead.

## 🔍 Spot the Bug

A user types a note into the first row's `<input>`, then clicks **Delete First**. The first row disappears, *but the typed text stays visible inside the remaining row's input box!*

::code-wrapper{language="html" filename="EditableList.vue"}
```html
<script setup lang="ts">
import { ref } from 'vue'
const users = ref([{ id: 10, name: 'Ada' }, { id: 20, name: 'Grace' }])
</script>

<template>
  <div v-for="(user, index) in users" :key="index">
    <span>{{ user.name }}</span>
    <input placeholder="Private note..." />
  </div>
  <button @click="users.shift()">Delete First</button>
</template>
```
::

<details>
<summary>Answer</summary>

Because `:key="index"` keys by array position (`0`, `1`), shifting `'Ada'` out moves `'Grace'` to index `0`. Vue sees key `0` still exists, patches `<span>` text from `'Ada'` to `'Grace'`, and **reuses the exact same uncontrolled `<input>` DOM element** at index `0` — keeping whatever text the user typed for Ada!

**Fix** — bind `:key="user.id"` so Vue destroys key `10`'s DOM subtree and preserves key `20`'s exact `<input>`:

::code-wrapper{language="html"}
```html
<div v-for="user in users" :key="user.id">
  <span>{{ user.name }}</span>
  <input placeholder="Private note..." />
</div>
```
::

</details>
