---
name: Vue
category: Web
icon: "ph:stack"
order: 5
title: Learn Vue.js — From First Reactive Binding to Staff Engineer
description: A beginner-to-pro Vue 3 guide covering Proxy reactivity internals, SFC compiler optimizations, Composition API, Pinia, Vue Router, TypeScript, testing, SSR/Nuxt, performance, and security — taught through compact, high-signal examples and production edge cases.
---

# 💚 Learn Vue.js — Beginner to Staff Engineer

Welcome to the Vue 3 track. Whether you are writing your very first `ref(0)` or auditing Virtual DOM patch flags in a large Nuxt production codebase, this curriculum takes you step by step from clear fundamentals to the exact mental models used by senior Vue and Nuxt engineers.

## What Vue Really Is & Who You Become

Vue is a **compiler-informed reactive UI framework**. Instead of forcing you to manually optimize re-renders or choose between HTML ergonomics and JavaScript power, Vue combines two engines that cooperate seamlessly:

1. **Fine-grained Proxy Reactivity**: JavaScript `Proxy` traps track exactly which component or computed property read which piece of state, updating only the subscribers that actually depend on a changed key.
2. **Ahead-of-Time SFC Compiler**: Single-File Components (`.vue`) are compiled at build time into render functions tagged with static hoisting and bitwise **PatchFlags**, letting the runtime skip unchanged DOM subtrees automatically.

By completing this track, you become the engineer who can build clean, accessible `<script setup lang="ts">` components rapidly — and immediately diagnose *why* a destructured prop went stale, *why* an index key corrupted form state, or *why* an uncleaned async watcher caused a data race.

## How Will I Learn This? (The Beginner-to-Pro Roadmap)

Every chapter uses **compact 3–15 line snippets**, side-by-side **❌ Naive → ✅ Pro Fix** comparisons, and scannable production caveats rather than overwhelming boilerplate files:

1. **Phase 1 — Foundations & Reactivity (Chapters 01–05)**: Master `createApp` isolation, template directives, Proxy `track`/`trigger` mechanics, `ref` vs `reactive`, lazy `computed` dirty flags, async watcher cleanup, and `<script setup>` component macros.
2. **Phase 2 — Component Architecture (Chapters 06–09)**: Design clean parent-child contracts, type-safe `provide`/`inject` hierarchies, leak-free composables, lifecycle hooks, and multi-field `v-model` forms.
3. **Phase 3 — State, Data & Routing (Chapters 10–13)**: Coordinate global state with Pinia setup stores, guard lazy-loaded routes with Vue Router, eliminate race conditions in data fetching, and compose flexible UIs with scoped slots.
4. **Phase 4 — Advanced Patterns (Chapters 14–17)**: Build dynamic KeepAlive views, custom DOM directives, Teleport modals, Suspense boundaries, and generic TypeScript components.
5. **Phase 5 — Production Engineering (Chapters 18–24)**: Test components and composables with Vitest, tune performance with `shallowRef` and `v-memo`, ship SSR apps with Nuxt, harden against XSS, and apply architectural patterns in capstone projects.

**How to practice**: Read the mental model at the top of each chapter, predict the output of the 1-line puzzle before opening the answer, trace each ❌/✅ pair, and solve the **Spot the Bug** challenge at the end before moving on.

## What Separates a Beginner from a Pro in Vue

| Dimension | Beginner Habit | Staff Vue Specialist Mental Model |
|---|---|---|
| **Reactivity** | Sprinkles `ref` and `reactive` interchangeably; loses reactivity when destructuring. | Understands `Proxy` property traps vs `.value` accessors; uses `toRefs()`, `toValue()`, and `shallowRef()` intentionally. |
| **Templates** | Uses array index `:key="i"` and mixes `v-if` with `v-for` on one element. | Keys by stable domain IDs so DOM nodes and focus survive reorders; filters lists in cached `computed()` properties. |
| **Derived State** | Recomputes derived data inside `watch` callbacks that mutate extra refs. | Uses pure, lazy `computed()` for derived state and reserves `watch` strictly for side effects with `onWatcherCleanup`. |
| **Components** | Mutates props or exposes whole component instances via template refs. | Enforces unidirectional data flow (`defineProps` / `defineEmits` / `defineModel`) and keeps `<script setup>` closed by default. |
| **Scale & Perf** | Deep-watches 10,000-row datasets and ships one giant bundle. | Uses `shallowRef` for immutable payloads, `v-memo` for hot rows, lazy route chunks, and hydration-safe SSR state. |

## Prerequisites

- **JavaScript (ES2020+)**: Variables, arrow functions, destructuring, modules (`import`/`export`), `async`/`await`, and basic objects/arrays.
- **HTML & CSS Basics**: Elements, attributes, events (`click`, `input`), and basic selectors.
- **Helpful (Taught Along the Way)**: Basic TypeScript syntax (`interface`, union types) — every TypeScript construct used in `<script setup lang="ts">` is kept concise and self-explanatory.
- **Local Setup**: Node.js LTS and an editor with the **Vue - Official** extension.

## Curriculum

### Part I — Foundations & Reactivity

| # | Topic | Why It Matters |
|---|---|---|
| 01 | [Introduction & Setup](/vue/01-introduction-and-setup) | Proxy reactivity internals, `createApp` isolation, SFC compilation pipeline, multi-instance mounting. |
| 02 | [Template Syntax & Directives](/vue/02-template-syntax-and-directives) | Compiler patch flags, keyed vnode diffing, modifier chains, `v-model` expansion, `v-if`/`v-for` precedence. |
| 03 | [Reactivity Fundamentals](/vue/03-reactivity-fundamentals) | Track/trigger dependency graph, `ref` vs `reactive`, destructuring trap, `toRef`/`toRefs`, `shallowRef`, `customRef`. |
| 04 | [Computed & Watchers](/vue/04-computed-and-watchers) | Computed dirty flag caching, `watch` vs `watchEffect`, flush timing, deep watch cost, race condition cleanup. |
| 05 | [Components Basics](/vue/05-components-basics) | `defineProps`/`defineEmits`/`defineExpose` macros, prop validation, `$attrs` fallthrough, async components, `defineModel`. |

### Part II — Component Architecture

| # | Topic | Why It Matters |
|---|---|---|
| 06 | [Component Communication](/vue/06-component-communication) | Props down/events up contract, `provide`/`inject` with typed `InjectionKey`, `$attrs` forwarding, multi-`v-model`. |
| 07 | [Composition API In Depth](/vue/07-composition-api-in-depth) | `setup()` vs `<script setup>`, composable patterns, module-scoped singletons, `effectScope` cleanup, async setup. |
| 08 | [Lifecycle Hooks](/vue/08-lifecycle-hooks) | Full lifecycle sequence, `onMounted` DOM init, `onUnmounted` cleanup, KeepAlive activation, `onErrorCaptured` boundaries. |
| 09 | [Forms & v-model](/vue/09-forms-and-v-model) | Modifier internals, `.lazy`/`.number`/`.trim` edge cases, schema validation, custom inputs, debounced search. |

### Part III — State, Data & Routing

| # | Topic | Why It Matters |
|---|---|---|
| 10 | [State Management with Pinia](/vue/10-state-management-pinia) | Setup vs options store, `$patch` batch mutations, cross-store deps, persistence plugin, SSR hydration. |
| 11 | [Routing with Vue Router](/vue/11-routing-vue-router) | Lazy loading + code splitting, guard composition, scroll restoration, `beforeRouteUpdate`, typed routes. |
| 12 | [Fetching Data & Async](/vue/12-fetching-data-and-async) | `AbortController` race prevention, request deduplication, SWR pattern, pagination, optimistic updates, Suspense. |
| 13 | [Slots & Scoped Slots](/vue/13-slots-and-scoped-slots) | Default/named slots, scoped slot data passing, renderless components, slot compilation, conditional slots. |

### Part IV — Advanced Patterns

| # | Topic | Why It Matters |
|---|---|---|
| 14 | [Dynamic & Async Components](/vue/14-dynamic-and-async-components) | `<component :is>`, `defineAsyncComponent` states, KeepAlive LRU caching, `shallowRef` for component refs, Suspense. |
| 15 | [Custom Directives](/vue/15-custom-directives) | Hook lifecycle (`created` → `unmounted`), directive binding shape, `v-lazy` with `IntersectionObserver`, `v-copy` clipboard. |
| 16 | [Teleport & Suspense](/vue/16-teleport-and-suspense) | Teleport stacking context escape, `disabled` prop, nested Suspense boundaries, async error handling, SSR-safe teleport. |
| 17 | [TypeScript with Vue](/vue/17-typescript-with-vue) | `defineProps` generics, `defineEmits` signatures, `InjectionKey` typing, generic composables, template type narrowing. |

### Part V — Production Engineering

| # | Topic | Why It Matters |
|---|---|---|
| 18 | [Testing](/vue/18-testing) | Vue Test Utils mounting, `effectScope` for composable tests, Pinia store mocking, async test patterns, `flushPromises`. |
| 19 | [Performance Optimization](/vue/19-performance-optimization) | Patch flag compiler hints, `v-memo` for large lists, `shallowRef` for big data, `v-once`, manual chunk splitting. |
| 20 | [SSR & Nuxt Basics](/vue/20-ssr-and-nuxt-basics) | Hydration lifecycle, `onServerPrefetch`, state serialization, hydration mismatch causes, Nuxt `useFetch`, SSR-safe composables. |
| 21 | [Build Tooling & Vite](/vue/21-build-tooling-and-vite) | HMR internals, plugin pipeline, env variables, CSS scoped/modules/preprocessors, production build optimization. |
| 22 | [Security](/vue/22-security) | XSS auto-escaping vs `v-html`, DOMPurify sanitization, CSP configuration, credential handling, content security. |
| 23 | [Design Patterns](/vue/23-design-patterns) | Store pattern, renderless components, composable composition, provider/consumer DI, observer event bus, feature modules. |
| 24 | [Exercises & Projects](/vue/24-exercises-and-projects) | Capstone projects: Kanban board, real-time WebSocket chat, SSR Nuxt blog, generic TypeScript component library. |
