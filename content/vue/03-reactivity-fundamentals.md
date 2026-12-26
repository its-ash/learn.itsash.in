---
title: "03 — Reactivity Fundamentals"
description: "Track/trigger dependency graph, ref vs reactive, destructuring trap, `toRef`/`toRefs`, `shallowRef`, `customRef`."
section: "Foundations"
tags: ["reactivity", "fundamentals"]
---

# 03 — Reactivity Fundamentals

Reactivity in Vue is a runtime publish-subscribe dependency graph (`WeakMap<target, Map<key, Set<ReactiveEffect>>>`). Whenever a component render function, `computed`, or watcher runs, Vue sets it as the currently active effect; every reactive property it reads calls `track()` to subscribe, and every property write calls `trigger()` to re-run only those exact subscribers. Once you picture reactivity as **intercepted property access on a container**, every rule around `.value`, destructuring, reassignment, and `shallowRef` becomes obvious rather than magical.

**Practice goal** · Destructure properties from a `reactive()` object without severing their live connection to the Proxy.

## Quick prediction

What does `console.log(n)` output here?

::code-wrapper{language="typescript"}
```typescript
const state = reactive({ n: 0 })
const { n } = state
state.n++
console.log(n)
```
::

<details>
<summary>Check your reasoning</summary>

It logs **`0`**. JavaScript primitives (`number`, `string`, `boolean`) are copied by value. `const { n } = state` reads `state.n` once (`0`) and stores a plain primitive number in `n`, completely disconnected from `state`'s Proxy. Use `const { n } = toRefs(state)` and read `n.value` to keep a live link.

</details>

## `ref()` vs `reactive()` — Choosing the Right Container

JavaScript `Proxy` can only wrap **objects**, never primitives like `0` or `'hello'`. Vue solves this with two primitives:

| API | How It Tracks | Whole-Value Replacement | Best Default Choice |
|---|---|---|---|
| `ref(val)` | Wraps any value in an object with getter/setter on `.value` (objects inside become `reactive()` automatically) | ✅ `data.value = nextObj` triggers subscribers | **Primary default** for primitives, replaceable API payloads, and composable returns |
| `reactive(obj)` | Wraps an object directly in a `Proxy` (no `.value` needed) | ❌ Reassigning `let s = reactive(...)` breaks tracking | Tightly grouped mutable form fields or local state objects never replaced wholesale |

### The `reactive()` Reassignment Trap

**❌ Naive — Reassigning a `reactive` variable when new data arrives:**

::code-wrapper{language="typescript"}
```typescript
let user = reactive({ name: 'Ada' })
// ❌ Orphans the original Proxy! Templates still bound to old Proxy never update:
user = reactive({ name: 'Grace' })
```
::

**✅ Pro Fix — Use `ref()` whenever you replace the entire object, or `Object.assign` into `reactive`:**

::code-wrapper{language="typescript"}
```typescript
const user = ref({ name: 'Ada' })
user.value = { name: 'Grace' } // ✅ .value setter triggers every subscriber cleanly
```
::

**Why:** Reactivity lives on the `Proxy` reference, not the local JavaScript `let` variable binding. Reassigning a `let` variable points your local variable to a brand-new Proxy while the component's render effect remains subscribed to the old Proxy.

## Destructuring Without Losing Reactivity (`toRefs` & `toRef`)

Destructuring a `reactive()` object (or returning `{ ...state }` from a composable) copies values out and kills reactivity. Repair the link with `toRefs()` or `toRef()`:

::code-wrapper{language="typescript"}
```typescript
import { reactive, toRefs, toRef } from 'vue'

const form = reactive({ email: 'ada@dev.io', role: 'admin' })
const { email, role } = toRefs(form) // each key becomes a linked Ref<T>
const missingKey = toRef(form, 'role') // links a single key (even optional ones)

form.email = 'grace@dev.io'
console.log(email.value) // 'grace@dev.io' — reads directly through form's Proxy!
```
::

## Automatic Ref Unwrapping Rules

For ergonomics, Vue unwraps `.value` automatically in **two specific places** — and deliberately does **not** unwrap in collections:

1. **Templates (top-level refs only)**: `const count = ref(0)` renders via `{{ count }}` with no `.value`.
2. **Direct properties inside `reactive({})`**: `const state = reactive({ count: ref(0) })` unwraps `state.count` as a `number`.
3. **Arrays, `Map`, and `Set` do NOT auto-unwrap**:

::code-wrapper{language="typescript"}
```typescript
const list = reactive([ref(10), ref(20)])
console.log(list[0].value) // ✅ 10 — arrays do NOT auto-unwrap nested refs!
```
::

## `shallowRef()` — Fast Updates for Large Immutable Data

By default, `ref(hugeArray)` recursively converts every nested object into a deep `reactive()` Proxy on access. For a 10,000-row API payload, chart dataset, or GeoJSON feature list, deep Proxy wrapping wastes memory and CPU when you never mutate nested fields in place.

`shallowRef()` tracks **only `.value` replacement** and leaves inner objects untouched:

::code-wrapper{language="typescript"}
```typescript
import { shallowRef, triggerRef } from 'vue'

const rows = shallowRef<{ id: number; score: number }[]>([])
rows.value = await fetchTenThousandRows() // ✅ triggers UI update, zero deep Proxies

rows.value[0].score = 99 // ⚠️ silent: nested mutation is NOT tracked
triggerRef(rows)         // ✅ escape hatch if you must mutate in place
```
::

## `customRef()` — Fine-Grained Track/Trigger Control

`customRef` gives you direct control over `track()` and `trigger()`, making patterns like a debounced `v-model` ref clean and reusable:

::code-wrapper{language="typescript" filename="useDebouncedRef.ts"}
```typescript
import { customRef, type Ref } from 'vue'

export function useDebouncedRef<T>(value: T, delay = 250): Ref<T> {
  let timer: ReturnType<typeof setTimeout>
  return customRef((track, trigger) => ({
    get() { track(); return value },
    set(next) {
      clearTimeout(timer)
      timer = setTimeout(() => { value = next; trigger() }, delay)
    },
  }))
}
```
::

## Immutability & Escapes: `readonly()`, `markRaw()`, `effectScope()`

- **`readonly(state)`**: Wraps an object or ref in a read-only Proxy so consumers can read reactively without mutating store/composable internals directly:

::code-wrapper{language="typescript"}
```typescript
export function useCounter() {
  const count = ref(0)
  return { count: readonly(count), inc: () => count.value++ }
}
```
::

- **`markRaw(instance)`**: Permanently tags an object so `reactive()` will **never** wrap it in a Proxy. Essential for class instances with private `#fields`, WebGL contexts, Monaco Editor instances, or Vue component definitions stored inside state.
- **`effectScope()`**: Groups multiple `computed` and `watch` effects so a single `scope.stop()` disposes all of them at once (used internally by `<script setup>` and Pinia stores, and ideal for shared singleton composables).

## 💡 Tips & Tricks

- **Idiom (`toValue` in composables)**: Accept `MaybeRefOrGetter<T>` (`T | Ref<T> | (() => T)`) in your composables and normalize with `toValue(input)` (Vue 3.3+). Callers can pass a plain value, a `ref`, or a getter `() => props.id` seamlessly:

::code-wrapper{language="typescript"}
```typescript
import { toValue, type MaybeRefOrGetter } from 'vue'
function useUrl(path: MaybeRefOrGetter<string>) {
  return computed(() => `https://api.example.com${toValue(path)}`)
}
```
::

- **Performance**: Prefer `shallowRef` over `ref` whenever storing immutable data structures, Redux/XState snapshots, or large JSON responses that are always replaced via `.value = newPayload`.
- **Debug (`onTrack` / `onTrigger`)**: Pass `{ onTrigger(e) { debugger } }` to `computed` or `watch` in development to pause the exact moment a rogue mutation dirties your state and inspect `e.key`, `e.oldValue`, and `e.newValue`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Private `#fields` break inside `reactive()`)**: JavaScript private class fields (`#secret`) check brand identity on `this`. Accessing a method through a `Proxy` without binding or `markRaw` throws `TypeError: Cannot read private member from an object whose class did not declare it` (for example, native `Date` or custom SDK classes). Store third-party SDK instances in `shallowRef()` or wrap them with `markRaw()`.
- **Gotcha (Proxy identity `!==` raw object)**: Wrapping an object in `reactive(raw)` returns a *different* identity (`proxy !== raw`). Calling `reactiveArray.includes(rawItem)` checks securely in Vue 3 because Vue overrides array search methods (`includes`, `indexOf`, `lastIndexOf`), **but** `Set.prototype.has` or strict `===` comparisons between raw and proxied references can still mismatch if you mix raw and reactive references!

::code-wrapper{language="typescript"}
```typescript
const raw = { id: 1 }
const proxy = reactive(raw)
console.log(proxy === raw) // false! Use toRaw(proxy) === raw when comparing identity
```
::

- **Gotcha (Nested ref in template object)**: In Vue 3.1+, top-level refs unwrap anywhere in templates (`{{ count + 1 }}`), *except* if a ref is nested inside a plain non-reactive JS object (`const obj = { count: ref(0) }`). Doing `{{ obj.count + 1 }}` evaluates `"[object Object]1"` unless `obj` is reactive or `obj.count` is destructured at top level!

## 🔍 Spot the Bug

A composable tracks network status, yet components calling `const { isOnline } = useNetwork()` never re-render when the browser goes offline.

::code-wrapper{language="typescript" filename="useNetwork.ts"}
```typescript
import { reactive, onMounted, onUnmounted } from 'vue'

export function useNetwork() {
  const state = reactive({ isOnline: true })
  const update = () => { state.isOnline = navigator.onLine }
  onMounted(() => window.addEventListener('offline', update))
  onUnmounted(() => window.removeEventListener('offline', update))
  return { ...state }
}
```
::

<details>
<summary>Answer</summary>

`return { ...state }` uses object spread on a `reactive()` object! Spread copies `state.isOnline`'s current boolean value (`true`) into a **plain, non-reactive JavaScript object**, severing the Proxy connection before the caller even receives it.

**Fix** — either use individual `ref()`s (the recommended Vue composable convention) or return `toRefs(state)`:

::code-wrapper{language="typescript" filename="useNetwork.ts"}
```typescript
import { ref, readonly, onMounted, onUnmounted } from 'vue'

export function useNetwork() {
  const isOnline = ref(true)
  const update = () => { isOnline.value = navigator.onLine }
  onMounted(() => window.addEventListener('offline', update))
  onUnmounted(() => window.removeEventListener('offline', update))
  return { isOnline: readonly(isOnline) }
}
```
::

</details>
