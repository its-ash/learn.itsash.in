---
title: "15 — Custom Directives"
description: "Hook lifecycle (created→unmounted), directive binding shape, `v-lazy` with IntersectionObserver, `v-copy` clipboard."
section: "Advanced"
tags: ["custom", "directives"]
---

# 15 — Custom Directives

Components encapsulate UI templates and Composables encapsulate reactive state, while **Custom Directives** exist for one specific job: reusable, low-level imperative access to a real DOM element (`el.focus()`, `IntersectionObserver`, `ResizeObserver`, third-party canvas mounts). Under the hood, Vue attaches directive hooks directly to the VNode patch lifecycle—invoking your callbacks right as the renderer creates, inserts, patches, and tears down the native DOM node. A pro reaches for directives sparingly, stores browser observer/listener handles cleanly per element without leaking memory, and makes them SSR-safe.

**Practice goal** · Focus a field after a hidden panel becomes visible.

## Quick prediction

A modal toggles open via `v-show="isOpen"`. Does the input receive focus when the user clicks "Open"?

::code-wrapper{language="html"}
```html
<script setup lang="ts">
const isOpen = ref(false)
const vFocus = { mounted: (el: HTMLInputElement) => el.focus() }
</script>

<template>
  <div v-show="isOpen"><input v-focus /></div>
</template>
```
::

<details>
<summary>Check your reasoning</summary>

**No.** `v-show` renders the `<div>` immediately on initial mount with `display: none`. `vFocus.mounted` runs once while the input is hidden (browsers ignore `.focus()` on `display: none` elements), and toggling `v-show` updates CSS without remounting! Either switch to `v-if="isOpen"` (which mounts on open) or pass `:v-focus="isOpen"` and check `binding.value` in `updated` too.

</details>

## Directive Hook Lifecycle & Binding Anatomy

Every directive hook receives `(el, binding, vnode, prevVnode)` and mirrors Vue's component DOM lifecycle:

| Hook | DOM State | Primary Use Case |
|---|---|---|
| `created` | Element created, before attributes/listeners applied | Early listener setup before Vue's own `@event` attrs |
| `beforeMount` | In memory, **not** in `document` yet | Non-layout DOM attributes |
| `mounted` | Inserted into live `document` | `.focus()`, `getBoundingClientRect()`, observers |
| `beforeUpdate` / `updated` | Before / after VNode & child DOM patch | Syncing external DOM state when `binding.value` changes |
| `beforeUnmount` / `unmounted` | Before / after removal from `document` | Disconnecting observers & removing event listeners |

For `<div v-track:impression.once="cardId">`, `binding` unpacks to:
- `binding.value`: result of `cardId` (`binding.oldValue` available in update hooks)
- `binding.arg`: `'impression'`
- `binding.modifiers`: `{ once: true }`

When `mounted` and `updated` share identical logic, use the **function shorthand**:

::code-wrapper{language="typescript" filename="vHighlight.ts"}
```typescript
import type { Directive } from 'vue'

// Runs automatically on BOTH mounted and updated
export const vHighlight: Directive<HTMLElement, string> = (el, { value }) => {
  el.style.backgroundColor = value
}
```
::

## Storing Per-Element Cleanup Without Global Leaks

Every `IntersectionObserver` or event listener registered in `mounted` **must** be torn down in `unmounted`. Using a `WeakMap<Element, Cleanup>` avoids polluting `HTMLElement` prototypes or `declare global` types and lets garbage collection reclaim detached nodes automatically:

::code-wrapper{language="typescript" filename="vLazyImage.ts"}
```typescript
const observers = new WeakMap<HTMLImageElement, IntersectionObserver>()

export const vLazy: Directive<HTMLImageElement, string> = {
  mounted(el, { value }) {
    const io = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return
      el.src = value; io.disconnect(); observers.delete(el)
    }, { rootMargin: '80px' })
    io.observe(el); observers.set(el, io)
  },
  updated(el, { value, oldValue }) {
    if (value !== oldValue && !observers.has(el)) el.src = value
  },
  unmounted: (el) => observers.get(el)?.disconnect(),
}
```
::

## Stale Closure Trap in Event-Listener Directives

If a directive binds a `click` listener in `mounted` that closes over `binding.value`, later reactive updates to `binding.value` won't update what the click copies!

**❌ Naive Closure (Copies Initial `binding.value` Forever)**

::code-wrapper{language="typescript"}
```typescript
export const vCopyBad: Directive<HTMLElement, string> = {
  mounted(el, binding) {
    el.addEventListener('click', () => navigator.clipboard.writeText(binding.value))
    // 1. Stale if binding object isn't updated or listener isn't removed on unmount!
  },
}
```
::

**✅ Pro Fix (`WeakMap` State + Clean Teardown)**

::code-wrapper{language="typescript" filename="vCopy.ts"}
```typescript
const copyState = new WeakMap<HTMLElement, { text: string; onClick: () => void }>()

export const vCopy: Directive<HTMLElement, string> = {
  mounted(el, { value }) {
    const state = { text: value, onClick: () => void navigator.clipboard.writeText(state.text) }
    copyState.set(el, state)
    el.addEventListener('click', state.onClick)
  },
  updated(el, { value }) {
    const state = copyState.get(el)
    if (state) state.text = value // mutate stored text without re-binding listener!
  },
  unmounted(el) {
    const state = copyState.get(el)
    if (state) el.removeEventListener('click', state.onClick)
  },
}
```
::

Updating `state.text` in `updated` avoids tearing down and re-adding DOM listeners on every parent re-render while keeping `unmounted` leak-free.

## 💡 Tips & Tricks

- **Naming Convention**: In `<script setup>`, any camelCase variable starting with `v` (`const vFocus = ...`, `import { vLazy } from './vLazy'`) is automatically usable in the template as `v-focus` / `v-lazy` with zero registration boilerplate.
- **SSR Compatibility**: During Server-Side Rendering (Nuxt / Vue SSR), DOM hooks (`mounted`, `updated`) **never run** on the server. Implement `getSSRProps(binding)` on global directives when the server HTML needs initial attributes (like `style` or `aria-*`) to prevent hydration flicker:

::code-wrapper{language="typescript"}
```typescript
app.directive('color', {
  mounted(el, { value }) { el.style.color = value },
  getSSRProps({ value }) { return { style: { color: value } } },
})
```
::

- **Architecture**: Prefer **Composables + `useTemplateRef()`** when logic needs reactive return values (`const { isIntersecting } = useIntersectionObserver(elRef)`). Use a **Directive** when pure DOM side effects apply uniformly across dozens of tags (`v-tooltip="'Save'"`, `v-lazy="url"`).
- **Communication**: Directives don't have `defineEmits`. Dispatch a standard `CustomEvent` (`el.dispatchEvent(new CustomEvent('copied'))`) so templates can listen normally with `<button v-copy="code" @copied="notify" />`.

## ⚠️ Edge Cases & Gotchas

- **Multi-Root Component Warning**: Placing a custom directive on a **Component** (`<MyButton v-ripple />`) only works if `MyButton` renders a **single root DOM element**. If `MyButton` is a multi-root Fragment, Vue ignores the directive and logs `[Vue warn]: Runtime directive used on component with non-element root node`.
- **Infinite Update Loop**: Mutating reactive component state via `binding.instance` inside `updated()` schedules another component patch, which triggers `updated()` again in an infinite loop. Always guard `updated` work with `if (binding.value === binding.oldValue) return` (note: for object literals `v-dir="{ a: 1 }"`, a new object reference is created every render, so compare inner fields!).
- **Security (Auth Directives)**: Never rely on `v-permission="'admin'"` calling `el.remove()` as a security boundary. The payload and VNode data already shipped to the client bundle—hide UI buttons ergonomically, but enforce authorization on the backend API and route guards.

## 🔍 Spot the Bug

Why does `<Card v-track="{ id: card.id }" />` send duplicate analytics pings every single time an unrelated counter in the parent increments?

::code-wrapper{language="typescript" filename="vTrackBug.ts"}
```typescript
export const vTrack: Directive<HTMLElement, { id: string }> = {
  mounted(el, { value }) {
    sendAnalytics('view', value.id)
  },
  updated(el, { value, oldValue }) {
    if (value !== oldValue) sendAnalytics('view', value.id)
  },
}
```
::

<details>
<summary>Answer</summary>

Inline object literals in templates (`v-track="{ id: card.id }"`) allocate a **brand-new object reference** on every parent render! Even when `card.id` hasn't changed, `value !== oldValue` is always `true` because `{ id: '1' } !== { id: '1' }`.

**Pro Fix** — compare the semantic primitive key (`value.id !== oldValue?.id`):

::code-wrapper{language="typescript"}
```typescript
updated(el, { value, oldValue }) {
  if (value.id !== oldValue?.id) sendAnalytics('view', value.id)
}
```
::

</details>
