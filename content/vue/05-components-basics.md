---
title: "05 — Components Basics"
description: "`defineProps`/`defineEmits`/`defineExpose` macros, prop validation, attr fallthrough, async components, `defineModel`."
section: "Foundations"
tags: ["components", "basics"]
---

# 05 — Components Basics

Components are Vue's boundary of state isolation, reuse, and Virtual DOM update scoping: when a child component's own reactive state changes, Vue re-renders **only that child** without re-running the parent unless emitted events mutate parent state. Inside `<script setup lang="ts">`, compiler macros like `defineProps`, `defineEmits`, `defineModel`, and `defineExpose` vanish at build time into zero-overhead runtime component definitions while keeping the component's internal variables **closed and private by default**. Mastering prop contracts, one-way data flow, and `$attrs` fallthrough lets you design components that compose cleanly without surprising cross-instance leaks.

**Practice goal** · Distinguish an omitted boolean prop (`undefined`) from an explicit `:enabled="false"` instead of falling into Vue's default boolean `false` coercion.

## Quick prediction

If a parent renders `<FeatureFlag />` without passing `enabled` at all, what is `props.enabled`?

::code-wrapper{language="typescript"}
```typescript
const props = defineProps<{ enabled?: boolean }>()
```
::

<details>
<summary>Check your reasoning</summary>

`props.enabled` evaluates to **`false`**, **not** `undefined`! To mimic native HTML boolean attributes (`<input disabled>` vs `<input>`), Vue's compiler automatically casts any absent `boolean` prop to `false` unless you explicitly declare `undefined` as the default (`const { enabled = undefined } = defineProps<{ enabled?: boolean }>()` or `withDefaults(..., { enabled: undefined })`).

</details>

## `<script setup>` Compiler Macros (`defineProps` & `defineEmits`)

`defineProps` and `defineEmits` are **compile-time macros** — you never import them, and they must live at the top level of `<script setup>`. In Vue 3.5+, destructuring `defineProps` directly preserves full reactivity because the compiler rewrites reads of `role` to `__props.role` under the hood!

::code-wrapper{language="html" filename="UserBadge.vue"}
```html
<script setup lang="ts">
const { userId, role = 'member', tags = () => [] } = defineProps<{
  userId: number
  role?: 'admin' | 'member' | 'guest'
  tags?: string[]
}>()

const emit = defineEmits<{
  promote: [userId: number, nextRole: 'admin' | 'member']
}>()
</script>

<template>
  <button @click="emit('promote', userId, 'admin')">{{ role }} ({{ tags.length }})</button>
</template>
```
::

*(Note: In Vue 3.3–3.4 before reactive prop destructure, use `withDefaults(defineProps<{...}>(), { role: 'member', tags: () => [] })` and read `props.role` so reactivity is preserved.)*

## One-Way Data Flow & `defineModel()` (Vue 3.4+)

Props flow **strictly one-way down** (parent → child). Mutating a prop directly inside a child violates ownership and triggers a Vue readonly warning.

**❌ Naive — Mutating a prop directly on input:**

::code-wrapper{language="html"}
```html
<script setup lang="ts">
const props = defineProps<{ query: string }>()
</script>
<template>
  <!-- ❌ Mutates parent prop directly — runtime warning & broken state flow! -->
  <input v-model="props.query" />
</template>
```
::

**✅ Pro Fix — Use `defineModel()` for clean two-way `v-model` component contracts:**

::code-wrapper{language="html" filename="SearchBox.vue"}
```html
<script setup lang="ts">
// Compiles to a `modelValue` prop + `update:modelValue` emit automatically!
const query = defineModel<string>({ required: true })
</script>

<template>
  <input v-model="query" placeholder="Search..." />
</template>
```
::

**Why:** Writing to `query.value` (or binding `v-model="query"` inside the child) never mutates the prop in place — it emits `update:modelValue` up to the parent (`<SearchBox v-model="searchText" />`), letting the parent stay the single source of truth. You can even declare named models like `const title = defineModel<string>('title')` for `<Editor v-model:title="docTitle" />`.

## Runtime Prop Validation & Factory Defaults

When authoring shared JavaScript libraries (or validating untrusted runtime props), runtime `defineProps({...})` checks constructors in development. Any `Object` or `Array` default **must** use a factory function `() => ...`:

::code-wrapper{language="javascript"}
```javascript
const props = defineProps({
  status: {
    type: String,
    default: 'draft',
    validator: (v) => ['draft', 'published', 'archived'].includes(v),
  },
  items: {
    type: Array,
    default: () => [], // ✅ fresh array per component instance!
  },
})
```
::

## Fallthrough Attributes (`$attrs` & `inheritAttrs: false`)

Any attribute passed to a component that is **not** declared in `defineProps` or `defineEmits` (such as `class`, `style`, `data-testid`, `aria-label`, `placeholder`, or native `@focus`) lands in `$attrs`:

- **Single root element**: Vue merges `class` and `style` and forwards `$attrs` onto the root element automatically.
- **Wrapper around an inner `<input>`**: You usually want `class` on the outer `<div>` wrapper or `placeholder`/`disabled` on the inner `<input>`, not the outer `<div>`! Disable automatic root inheritance with `defineOptions({ inheritAttrs: false })` and bind `$attrs` explicitly:

::code-wrapper{language="html" filename="TextField.vue"}
```html
<script setup lang="ts">
defineOptions({ inheritAttrs: false })
defineProps<{ label: string }>()
const model = defineModel<string>()
</script>

<template>
  <label class="field-wrap">
    <span>{{ label }}</span>
    <input v-model="model" v-bind="$attrs" class="field-input" />
  </label>
</template>
```
::

## Closed Encapsulation (`defineExpose`) & Async Components

Unlike Options API (where parent template refs could poke at every internal method and variable on a child), `<script setup>` components are **closed by default**. Expose only a minimal, intentional imperative handle (such as `focus()` or `reset()`) with `defineExpose`:

::code-wrapper{language="typescript"}
```typescript
import { useTemplateRef } from 'vue'
const inputEl = useTemplateRef<HTMLInputElement>('inputEl')

defineExpose({
  focus: () => inputEl.value?.focus(),
})
```
::

For heavy tabs, modals, or charts not visible on initial page load, wrap imports in `defineAsyncComponent` so Vite splits them into separate on-demand JS chunks:

::code-wrapper{language="typescript"}
```typescript
import { defineAsyncComponent } from 'vue'

const AsyncReportModal = defineAsyncComponent({
  loader: () => import('./ReportModal.vue'),
  loadingComponent: ModalSkeleton,
  delay: 200, // prevents spinner flash on fast >200ms networks
})
```
::

## 💡 Tips & Tricks

- **Idiom (`useTemplateRef` in Vue 3.5+)**: Prefer `const el = useTemplateRef<HTMLInputElement>('myInput')` with `<input ref="myInput" />` over the older magic variable-name matching `const myInput = ref(null)` — it separates script variable names cleanly from template `ref` strings.
- **Performance (`shallowRef` for dynamic `:is` components)**: Never store Vue component definitions inside `reactive()` or `ref()`. Wrap dynamic component maps in `shallowRef` (or `markRaw`) so Vue skips proxying internal component metadata:

::code-wrapper{language="typescript"}
```typescript
const activeView = shallowRef(OverviewTab) // <component :is="activeView" />
```
::

- **Clarity (Template kebab-case vs Script camelCase)**: Declare props in `camelCase` (`userId`) and pass them as `<UserCard :user-id="42" />` or `<UserCard :userId="42" />`; declare emits in `camelCase` (`updateItem`) and listen via `@update-item` or `@updateItem`. Vue normalizes casing seamlessly.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Watching destructured props in Vue 3.5+)**: With Vue 3.5 reactive prop destructuring (`const { userId } = defineProps<{ userId: number }>()`), `userId` compiles to a property access (`__props.userId`), **not** a `Ref`. Passing `watch(userId, ...)` passes a primitive value and fails — always wrap destructured props in a getter:

::code-wrapper{language="typescript"}
```typescript
const { userId } = defineProps<{ userId: number }>()
watch(() => userId, (nextId) => loadUser(nextId)) // ✅ getter required!
```
::

- **Gotcha (Mutating nested fields on an Object prop)**: While `props` itself is `shallowReadonly`, nested objects inside an object/array prop (`props.user.name = 'X'`) are **not** deeply locked for performance reasons — mutating them silently corrupts parent state in place! Treat all props as deeply immutable.
- **Gotcha (`defineModel` local divergence when parent omits `v-model`)**: If a child uses `const open = defineModel<boolean>({ default: false })` and a parent passes *neither* `v-model` nor `:model-value`, `defineModel` maintains an internal fallback ref so clicking inside the child still works standalone. However, if a parent passes static `:model-value="false"` *without* `@update:model-value`, parent re-renders will snap the child back to `false`.
- **Safety (TypeScript prop checks are compile-time only)**: `defineProps<{ amount: number }>()` compiles down to `{ amount: { type: Number } }`, which only logs a dev-mode console warning if a malformed backend JSON response passes `"100"` in production. Validate external API payloads at the network boundary (e.g., Zod) before passing into components.

## 🔍 Spot the Bug

Every `<TagSelector>` widget on the dashboard starts empty, *but adding a tag inside Widget A mysteriously adds the same tag inside Widget B whenever neither parent passed `:selected`!*

::code-wrapper{language="html" filename="TagSelector.vue"}
```html
<script setup lang="ts">
const props = defineProps({
  selected: {
    type: Array,
    default: [],
  },
})

function addTag(tag: string) {
  props.selected.push(tag)
}
</script>

<template>
  <button @click="addTag('urgent')">Tags: {{ selected.join(', ') }}</button>
</template>
```
::

<details>
<summary>Answer</summary>

There are **two compounding bugs** here:
1. **Shared mutable default reference**: `default: []` allocates a **single array** when the module loads and hands that exact same array reference to every `<TagSelector>` instance using the default.
2. **Direct prop mutation**: `props.selected.push(tag)` mutates the prop array in place instead of emitting an update to the parent!

**Fix** — always use a factory function `() => []` for array/object defaults, and clone + emit via `defineModel`:

::code-wrapper{language="html" filename="TagSelector.vue"}
```html
<script setup lang="ts">
const selected = defineModel<string[]>('selected', { default: () => [] })

function addTag(tag: string) {
  selected.value = [...selected.value, tag]
}
</script>

<template>
  <button @click="addTag('urgent')">Tags: {{ selected.join(', ') }}</button>
</template>
```
::

</details>
