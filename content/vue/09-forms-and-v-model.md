---
title: "09 — Forms & v-model"
description: "Modifier internals, `.lazy`/`.number`/`.trim` edge cases, schema validation, custom inputs, debounced search."
section: "Intermediate"
tags: ["forms", "v", "model"]
---

# 09 — Forms & v-model

Forms look simple until real users type CJK characters with an IME, clear a required numeric field, paste whitespace-padded tokens, or hammer a live-search endpoint on every keystroke. Vue's `v-model` is far more than naive `:value` + `@input` sugar: under the hood, the template compiler emits specialized runtime directives (`vModelText`, `vModelCheckbox`, `vModelSelect`) that pause updates during IME composition, coerce array/Set bindings for multi-checkboxes, and wire two-way component contracts via `defineModel()`.

**Practice goal** · Validate a cleared numeric input separately from zero.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="html"}
```html
<input v-model.number="qty" type="number" />
```
::

<details>
<summary>Check your reasoning</summary>

When the user types `"42"`, `qty` becomes the number `42`. When the user **clears** the input (or types an incomplete `"1e"` that the browser reports as `""`), `parseFloat("")` returns `NaN`, and Vue falls back to assigning the raw empty string `""`! Always check `typeof qty.value === 'number' && !Number.isNaN(qty.value)` before doing arithmetic.

</details>

## `v-model` Modifiers — What the Compiler Actually Emits

Vue adapts `v-model` compilation based on both the element tag (`input`, `select`, `textarea`) and modifiers.

| Modifier / Binding | Event Listened | Transformation & Edge Behavior |
|---|---|---|
| `v-model="text"` | `input` (+ IME `compositionend`) | Pauses reactive writes mid-IME composition so Asian scripts don't glitch |
| `v-model.lazy="text"` | `change` (fires on blur/Enter) | Cuts per-keystroke re-renders on heavy forms |
| `v-model.number="n"` | `input` | Runs `looseToNumber` (`parseFloat`); returns original string (`""`) if `NaN` |
| `v-model.trim="s"` | `input` | Calls `.trim()` on write; strips leading/trailing spaces |
| `type="checkbox"` | `change` | Toggles `boolean`, custom `true-value`/`false-value`, or pushes into `Array`/`Set` |

**❌ Naive Numeric Assumption — Treating `v-model.number` as Strictly `number`**

::code-wrapper{language="typescript" filename="tax-bug.ts"}
```typescript
const qty = ref<number>(1)
const total = computed(() => qty.value + 5) // ❌ Cleared input sets qty="" → "" + 5 === "5"!
```
::

**✅ Pro Fix — Type-Safe Nullable Number Normalization**

::code-wrapper{language="typescript" filename="tax-fix.ts"}
```typescript
const qty = ref<number | ''>(1)
const total = computed(() => (qty.value === '' ? 0 : qty.value + 5)) // ✅ Always numeric
```
::

**Why**: JavaScript's `+` operator performs string concatenation when `qty.value` reverts to `""` on an emptied `<input type="number">`, silently corrupting totals (`"" + 5 === "5"`).

## Custom Inputs & Custom Modifiers with `defineModel()`

Vue 3.4+ `defineModel()` replaces manual `modelValue` props and `update:modelValue` emits with a single writable ref, and its tuple return `[model, modifiers]` lets you build custom modifiers like `v-model.uppercase` or `v-model:code.alphanumeric`.

::code-wrapper{language="html" filename="CouponInput.vue"}
```html
<script setup lang="ts">
const [code, modifiers] = defineModel<string, 'uppercase'>({
  default: '',
  set(val) {
    return modifiers.uppercase ? val.trim().toUpperCase() : val
  },
})
</script>
<template>
  <input v-model="code" placeholder="SAVE20" />
</template>
```
::

When the parent writes `<CouponInput v-model.uppercase="promo" />`, every keystroke runs through `set(val)` before emitting `update:modelValue` to `promo`.

## Touch-Aware Reactive Form Validation

Showing red "Required" banners before a user touches an input creates terrible UX; waiting until submit frustrates users who fixed a field and want instant confirmation. A pro validation pattern tracks `touched` per field on `@blur`, validates all fields on `@submit.prevent`, and derives errors purely via `computed`.

::code-wrapper{language="typescript" filename="useLoginForm.ts"}
```typescript
import { reactive, computed } from 'vue'

export function useLoginForm() {
  const form = reactive({ email: '', age: '' as number | '' })
  const touched = reactive({ email: false, age: false })
  const rawErrors = computed(() => ({
    email: /.+@.+\..+/.test(form.email) ? '' : 'Enter a valid email',
    age: typeof form.age === 'number' && form.age >= 18 ? '' : 'Must be 18+',
  }))
  const visibleErrors = computed(() => ({
    email: touched.email ? rawErrors.value.email : '',
    age: touched.age ? rawErrors.value.age : '',
  }))
  const isValid = computed(() => !rawErrors.value.email && !rawErrors.value.age)
  const touchAll = () => { touched.email = true; touched.age = true }
  return { form, touched, visibleErrors, isValid, touchAll }
}
```
::

On form submission, call `touchAll()`, check `if (!isValid.value) return`, and focus the first `[aria-invalid="true"]` input for keyboard accessibility.

## Rich Value Bindings — Objects, Sets, & Custom Checkboxes

Unlike plain HTML forms that force every `<option>` or checkbox value to a string, Vue's `:value` binding on `<option>`, radio buttons, and checkboxes preserves full JavaScript types—including objects, numbers, and `Set` memberships.

::code-wrapper{language="html" filename="RichBindings.vue"}
```html
<script setup lang="ts">
import { ref } from 'vue'
const status = ref<'active' | 'paused'>('paused')
const selectedRoles = ref(new Set<number>())
const plan = ref<{ id: string; seats: number } | null>(null)
</script>
<template>
  <input type="checkbox" v-model="status" true-value="active" false-value="paused" />
  <input type="checkbox" :value="101" v-model="selectedRoles" />
  <select v-model="plan">
    <option :value="{ id: 'pro', seats: 10 }">Pro (10 seats)</option>
  </select>
</template>
```
::

## Debounced Search Without Laggy Typing (`customRef` vs Watcher)

Debouncing `v-model` directly can delay input cursor rendering if bound improperly; `customRef` holds the latest value immediately for fast local reads while delaying `trigger()` so expensive downstream computed filters or API watchers wait until typing pauses.

::code-wrapper{language="typescript" filename="useDebouncedRef.ts"}
```typescript
import { customRef, onScopeDispose } from 'vue'

export function useDebouncedRef<T>(initial: T, delay = 250) {
  let value = initial
  let timer: ReturnType<typeof setTimeout>
  onScopeDispose(() => clearTimeout(timer))
  return customRef<T>((track, trigger) => ({
    get() { track(); return value },
    set(next) {
      clearTimeout(timer)
      timer = setTimeout(() => { value = next; trigger() }, delay)
    },
  }))
}
```
::

## 💡 Tips & Tricks

- **Accessibility**: Use Vue 3.5+ `useId()` to generate SSR-safe unique IDs connecting `<label :for="id">` and `<input :id="id" :aria-describedby="errId">` without client/server hydration mismatches.
- **Performance**: Pair `v-model.lazy` with expensive regex or schema validators on long text fields so validation runs once on blur rather than 60 times per paragraph.
- **Idiom**: Bind multi-select checkboxes to a `ref(new Set<string>())` instead of an array when toggling hundreds of permissions—Vue 3 natively mutates `Set` bindings in $O(1)$ time instead of $O(n)$ array scans.
- **UX**: Always put `@submit.prevent="onSubmit"` on a real `<form>` element rather than `@click` on a `<button>` so pressing `Enter` in any input submits naturally and password managers work properly.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — `v-model` Pauses During IME Composition**: When users type Chinese, Japanese, Korean, or mobile swipe-keyboard compositions, `v-model` intentionally waits for `compositionend` before updating the ref. If you need live per-syllable autocomplete during IME input, bind `:value="q" @input="q = ($event.target as HTMLInputElement).value"` manually.
- **Trap — `v-model.number` on `type="text"` Truncates Partial Strings**: Because `v-model.number` uses `parseFloat()`, typing `"42px"` into `<input type="text" v-model.number="size" />` silently strips `"px"` and overwrites the field with `42`! Pair `.number` with `type="number"` or validate explicitly.
- **Gotcha — Mutating `v-for` Loop Primitives with `v-model`**: `<input v-for="tag in tags" v-model="tag" />` fails to update the `tags` array because `tag` is a local loop variable alias. Bind by index (`v-model="tags[i]"`) or wrap items in objects (`v-model="item.label"`).
- **Edge Case — `defineModel` Round-Trip Timing**: When a child writes `model.value = 'next'`, it emits `update:modelValue`. If the parent passed a static prop `:model-value="'locked'"` without `v-model`, Vue 3.4+'s internal local sync diverges unless the parent listens to the update—always pair `defineModel` with `v-model` or document optional controlled behavior.

## 🔍 Spot the Bug

A checkout form lets users enter a tip amount (`0` is valid, empty input should block checkout). Why does entering `$0` wrongly disable the "Pay Now" button?

::code-wrapper{language="html" filename="TipCheckoutBug.vue"}
```html
<script setup lang="ts">
import { ref, computed } from 'vue'
const tip = ref<number | ''>(0)
const canPay = computed(() => Boolean(tip.value) && tip.value >= 0)
</script>
<template>
  <input type="number" v-model.number="tip" min="0" />
  <button :disabled="!canPay">Pay Now</button>
</template>
```
::

<details>
<summary>Answer</summary>

`Boolean(0)` evaluates to `false` in JavaScript! Checking truthiness (`Boolean(tip.value)` or `!!tip.value`) treats a valid `0` tip identically to an empty `""` string.

**Fix** — validate the runtime type and `Number.isFinite` explicitly instead of truthiness:

::code-wrapper{language="typescript"}
```typescript
const canPay = computed(() => typeof tip.value === 'number' && Number.isFinite(tip.value) && tip.value >= 0)
```
::

</details>
