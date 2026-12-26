---
name: JavaScript
category: Languages
icon: "ph:brackets-curly"
order: 1
title: "JavaScript — Zero to Hero"
description: "An approachable, beginner-to-pro JavaScript curriculum covering V8 engine internals, language fundamentals, async patterns, browser APIs, functional programming, testing, performance, security, and production systems."
---

# JavaScript — Zero to Hero

Welcome to the JavaScript track. Whether you are writing your first variables today or debugging production latency in Node.js and the browser, this curriculum takes you step by step from clean fundamentals to staff-level runtime mastery.

## What JavaScript Really Is & Who You Become

JavaScript is the universal runtime language of the web—powering interactive browser UIs, high-concurrency Node.js/Bun servers, edge workers, and cross-platform apps. Beneath its friendly C-like syntax sits a single-threaded, event-driven, prototype-based engine with a multi-tier Just-In-Time (JIT) compiler.

By completing this track, you become the engineer who does not guess why `this` changed, why a microtask ran before a timer, or why `0.1 + 0.2 !== 0.3`. You will read any modern codebase—vanilla JS, TypeScript, React, Vue, or Node—and see the exact execution contexts, memory references, and event-loop turns happening underneath.

## How Will I Learn This? (The Beginner-to-Pro Roadmap)

1. **Follow the 5 Phases in Order (or Jump In by Topic)**: Start at **Part I: Foundations** if you want rock-solid mental models of values, types, and functions, or jump directly to any self-contained chapter to sharpen a specific skill.
2. **Predict Before You Peek**: Every chapter opens with a 1-line **Quick Prediction**. Pause for ten seconds and predict the output before expanding the answer—active prediction rewires how you read code.
3. **Learn Through Compact Contrasts**: Instead of 100-line walls of boilerplate, you will learn through punchy 1–12 line examples showing **Naive Beginner Code → Pro Fix → Engine Mechanism**.
4. **Run & Break the Snippets**: Open your browser DevTools Console (`Cmd+Option+J` / `Ctrl+Shift+J`) or run `node` in your terminal and tweak values to test the edge cases yourself.
5. **Lock It In with the End-of-Chapter Quiz**: Each chapter ends with a short challenge that tests the exact gotcha most developers miss in code review.

## What Separates a Beginner from a Pro in JavaScript

| Dimension | Beginner Mental Model | Pro / V8 Engineer Mental Model |
|-----------|-----------------------|--------------------------------|
| **Execution Order** | "Code runs top-to-bottom; `setTimeout(fn, 0)` runs immediately." | One call stack + microtask queue (drained completely after every turn) + macrotask queue. |
| **Types & Equality** | "`==` and `===` mostly do the same thing; `if (val)` checks if data exists." | Explicit contracts: `===` avoids coercion traps, `??` defaults only `null`/`undefined` while preserving `0` and `""`. |
| **Objects & Memory** | "`const` freezes an object; variables hold objects directly." | `const` locks the binding, not the heap object; consistent property shapes keep V8 hidden classes fast. |
| **Functions & `this`** | "Arrow functions are just shorter syntax for `function`." | Regular functions bind `this` dynamically at the call site; arrows capture `this` lexically from their defining scope. |
| **Async & Errors** | "Sprinkle `async`/`await` everywhere and ignore unhandled rejections." | `async` functions are Promise state machines; sequential `await` inside loops stalls throughput unless `Promise.all` is desired. |

## Prerequisites

- **Zero prior JavaScript required**: If you have basic familiarity with what a variable or loop is in *any* language (or even spreadsheet formulas), you are ready to start at Chapter 01.
- **A modern browser** (Chrome, Firefox, Edge, or Safari) for the built-in DevTools Console, **or Node.js 20+** in your terminal.
- **Any text editor** (VS Code recommended).

---

## Curriculum

### Part I: Foundations (01–10)
Build rock-solid mental models of how the engine parses and executes code, how values live on the stack and heap, and how functions, objects, arrays, and classes actually work.

| # | Topic | Why It Matters |
|---|-------|---------------|
| 01 | [Introduction & Setup](./01-introduction-and-setup) | V8 JIT pipeline, call stack, hidden classes, microtasks vs macrotasks, and heap GC |
| 02 | [Variables & Data Types](./02-variables-and-data-types) | `let`/`const` block scope, Temporal Dead Zone (TDZ), coercion rules, IEEE 754 floats, and `BigInt` |
| 03 | [Operators & Expressions](./03-operators-and-expressions) | Strict equality, remainder vs modulo, 32-bit bitwise ops, short-circuiting, `?.`, and `??` |
| 04 | [Control Flow](./04-control-flow) | Truthiness traps, `switch` vs lookup tables, `for...of` vs `for...in`, `finally` overrides, and retry backoff |
| 05 | [Functions & Scope](./05-functions-and-scope) | Declaration vs expression hoisting, lexical `this` in arrows, rest params, default-param TDZ, and IIFEs |
| 06 | [Strings & Template Literals](./06-strings-and-template-literals) | UTF-16 code units, surrogate pairs, tagged templates, and Unicode normalization |
| 07 | [Objects & Properties](./07-objects-and-properties) | Property descriptors, prototype lookup, `Object.freeze`, and `Proxy` traps |
| 08 | [Arrays & Array Methods](./08-arrays-and-array-methods) | Sparse holes vs `undefined`, mutating vs non-mutating methods, `reduce`, and typed arrays |
| 09 | [Destructuring & Spread](./09-destructuring-and-spread) | Nested extraction, `null` vs `undefined` defaults, shallow copy caveats, and rest patterns |
| 10 | [Classes & Prototypes](./10-classes-and-prototypes) | Prototypal delegation, `#private` fields, static initialization blocks, and composition |

### Part II: Async, Scope & Modularity (11–18)
Master closures, dynamic `this` binding, ES modules, and the asynchronous concurrency model that powers modern web applications and servers.

| # | Topic | Why It Matters |
|---|-------|---------------|
| 11 | [The `this` Keyword](./11-this-keyword) | The 4 call-site binding rules, lexical arrows, `call`/`apply`/`bind`, and lost-receiver bugs |
| 12 | [Closures & Lexical Scope](./12-closures-and-lexical-scope) | Lexical environments, loop capture fixes, closure memory retention, and memoization/debounce |
| 13 | [Higher-Order Functions](./13-higher-order-functions) | `map`/`filter`/`reduce`, function composition, currying, and declarative pipelines |
| 14 | [Modules](./14-modules) | ES module linking phases, live bindings vs CommonJS copies, dynamic `import()`, and circular dependencies |
| 15 | [Callbacks & Event Loop](./15-callbacks-and-the-event-loop) | Event-loop ticks, `queueMicrotask`, render frames, and preventing microtask starvation |
| 16 | [Promises](./16-promises) | Promise state machines, chaining, `all`/`allSettled`/`race`/`any`, and rejection propagation |
| 17 | [Async/Await](./17-async-await) | Promise desugaring, sequential vs concurrent `await`, cancellation with `AbortController`, and top-level `await` |
| 18 | [Error Handling](./18-error-handling) | Custom `Error` hierarchies, `cause` chaining, async boundary recovery, and global rejection hooks |

### Part III: Browser & Web Platform APIs (19–22)
Connect JavaScript to the browser environment: manipulate the DOM without layout thrashing, handle events cleanly, persist data, and schedule work smoothly at 60+ FPS.

| # | Topic | Why It Matters |
|---|-------|---------------|
| 19 | [The DOM](./19-the-dom) | Querying, live vs static collections, `DocumentFragment`, `MutationObserver`, and Shadow DOM |
| 20 | [Events](./20-events) | Capture and bubble phases, event delegation, `stopPropagation` pitfalls, `CustomEvent`, and passive listeners |
| 21 | [Web Storage & APIs](./21-web-storage-and-apis) | `localStorage` limits, `IndexedDB`, streaming `fetch`, and the `Cache` API |
| 22 | [Timers & Scheduling](./22-timers-and-scheduling) | Timer clamping and drift, `requestAnimationFrame`, `scheduler.yield()`, debounce, and throttle |

### Part IV: Architecture & Quality (23–25)
Scale from single scripts to maintainable systems using functional patterns, proven architectural building blocks, and automated test suites.

| # | Topic | Why It Matters |
|---|-------|---------------|
| 23 | [Functional Programming](./23-functional-programming) | Purity, structural immutability, Result/Either error flows, and predictable state reducers |
| 24 | [Design Patterns](./24-design-patterns) | Idiomatic JS Module, Pub/Sub Observer, Strategy, finite State Machine, and Builder patterns |
| 25 | [Testing](./25-testing) | Unit and async testing with Vitest, spies/mocks, dependency injection, and regression-proof suites |

### Part V: Production Engineering (26–30)
Optimize V8 execution and memory, configure modern build toolchains, layer static types with TypeScript, harden against web attacks, and ship complete systems.

| # | Topic | Why It Matters |
|---|-------|---------------|
| 26 | [Performance & Optimization](./26-performance-and-optimization) | Inline caches, deopt triggers, heap leak diagnosis, lazy iteration, and honest benchmarking |
| 27 | [Tooling & Build Systems](./27-tooling-and-build-systems) | Package managers (`pnpm`/`npm`), linting, Vite bundling, tree-shaking, and source maps |
| 28 | [TypeScript Essentials](./28-typescript-essentials) | Structural typing, narrowing, generics, discriminated unions, utility types, and `.d.ts` boundaries |
| 29 | [Security](./29-security) | Defending against XSS, CSRF, prototype pollution, unsafe deserialization, and weak CSPs |
| 30 | [Exercises & Projects](./30-exercises-and-projects) | End-to-end builds: reactive state store, resilient API client, virtual DOM, and realtime chat |
