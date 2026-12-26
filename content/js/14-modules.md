---
title: "14 — Module Systems: ESM Internals, CommonJS & Dynamic Import"
description: "ESM 3 phases, live bindings, CommonJS, dynamic import, circular deps — organize code at scale"
section: "Intermediate"
tags: ["modules"]
---

# 14 — Module Systems: ESM Internals, CommonJS & Dynamic Import

Before ES2015, JavaScript had no built-in module system—browsers concatenated globals while Node.js invented synchronous CommonJS (`require`). Modern **ES Modules (ESM)** operate at the engine parser level, building a static dependency graph of **live memory pointers** before executing a single line of code. Knowing how V8 constructs, instantiates, and evaluates modules explains why tree-shaking works, why circular dependencies behave differently in ESM vs CommonJS, and how `import()` splits production bundles.

**Practice goal** · Resolve a sibling asset from a module on a nested route.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(this === undefined)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true` at the top level of an ES module (every ESM file automatically runs in strict mode with top-level `this` bound to `undefined`). In a CommonJS file, top-level `this` points to `module.exports` (`{}`). Use `globalThis` whenever you need the global object across environments.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const iconUrl = new URL("./icon.svg", import.meta.url);
```
::

`import.meta.url` resolves relative to the **module file's own location**, not the browser's current document URL or `process.cwd()`.

</details>

## ES Modules: The 3-Phase Engine Lifecycle & Live Bindings

Unlike CommonJS, which discovers `require()` calls dynamically while executing code line by line, V8 loads an ES Module graph in three distinct phases:

1. **Construction (Parse & Fetch)**: Parse the entry file's static `import` statements, fetch dependencies asynchronously, and build `ModuleRecord` nodes for the entire graph—zero JS executes yet.
2. **Instantiation (Wire Live Bindings)**: Allocate a `Module Environment Record` in memory for every module and wire imported names directly to the memory slots of their exported bindings.
3. **Evaluation (Execute Bottom-Up)**: Run top-level module bodies depth-first (post-order) once per unique module URL, populating the wired memory slots.

::code-wrapper{language="javascript"}
```javascript
// math.js — named exports + single default export
export const PI = 3.14159;
export const add = (a, b) => a + b;
export default (a, b) => a * b;
```
::

::code-wrapper{language="javascript"}
```javascript
// app.js — static imports (wired during Phase 2 Instantiation)
import multiply, { PI, add as sum } from "./math.js";
import * as mathNs from "./math.js";
console.log(multiply(2, 3), sum(1, 2), mathNs.PI === PI); // 6 3 true
```
::

Because Phase 2 wires **live read-only views** onto the exporter's memory slot, mutations inside the exporting module immediately show up in every importer:

::code-wrapper{language="javascript"}
```javascript
// counter.mjs
export let count = 0;
export const inc = () => { count++; };

// app.mjs
import { count, inc } from "./counter.mjs";
inc();
console.log(count); // 1 (live binding reflects exporter's mutation!)
// count++;         // ❌ TypeError: Assignment to constant variable (read-only view)
```
::

## ESM vs CommonJS: The Fundamental Differences

In CommonJS, `module.exports` is just an ordinary JavaScript object constructed at runtime—destructuring primitives at `require()` time **copies values** instead of linking bindings.

::code-wrapper{language="javascript"}
```javascript
// counter.cjs
let count = 0;
module.exports = { count, inc: () => { count++; } };

// app.cjs
const { count, inc } = require("./counter.cjs");
inc();
console.log(count); // 0 — stale primitive copy!
```
::

| Capability | ES Modules (`import` / `export`) | CommonJS (`require` / `module.exports`) |
| :--- | :--- | :--- |
| **Resolution & Loading** | Static graph, asynchronous phases | Dynamic runtime function call, synchronous |
| **Export Semantics** | Live read-only memory bindings | Shallow object reference / value copy at call time |
| **Tree-Shaking** | Yes (static named exports analyzable at build) | Poor (`require(expr)` & dynamic property mutation) |
| **Top-Level `this`** | `undefined` (always strict mode) | `module.exports` (sloppy mode unless `"use strict"`) |
| **Top-Level `await`** | Supported natively (ES2022+) | Not supported (`SyntaxError`) |
| **Node File Trigger** | `.mjs`, or `.js` with `"type": "module"` | `.cjs`, or `.js` without `"type": "module"` |

## Dynamic `import()` and Code Splitting

Static `import` declarations must sit at the top level with string literals so phase 1 can build the graph ahead of time. When you want to lazy-load heavy features on click, split routes, or load platform-specific adapters conditionally, use the `import(specifier)` expression—it returns a Promise resolving to the module's **namespace object**:

::code-wrapper{language="javascript"}
```javascript
button.addEventListener("click", async () => {
  const { default: Chart, render } = await import("./heavy-chart.js");
  render(new Chart(canvas));
});
```
::

When loading multiple independent chunks on demand, trigger their network fetches concurrently with `Promise.all`:

::code-wrapper{language="javascript"}
```javascript
const [usersMod, billingMod] = await Promise.all([
  import("./features/users.js"),
  import("./features/billing.js"),
]);
```
::

## Circular Dependencies: TDZ vs Partial Exports

Suppose `a` imports `b` and `b` imports `a`. Neither module system prevents cycles, but they fail in completely different ways when you read an import **synchronously at the top level**:

- **CommonJS** hands `b.cjs` the **unfinished** `module.exports` object of `a.cjs` (`{}`), silently yielding `undefined` for properties `a.cjs` hasn't assigned yet.
- **ESM** wires live bindings up front, but `a.mjs`'s `const`/`let` exports remain uninitialized in the **Temporal Dead Zone (TDZ)** while `b.mjs` evaluates, throwing a loud `ReferenceError`!

**❌ Naive (reading cyclic ESM bindings at top-level evaluation time):**

::code-wrapper{language="javascript"}
```javascript
// a.mjs: import { bVal } from "./b.mjs"; export const aVal = 1;
// b.mjs: import { aVal } from "./a.mjs"; export const bVal = aVal + 1;
// ❌ ReferenceError: Cannot access 'aVal' before initialization
```
::

**✅ Pro Fix (defer cyclic reads inside functions called after evaluation completes):**

::code-wrapper{language="javascript"}
```javascript
// b.mjs — safe: aVal is read only when computeB() is invoked post-evaluation
import { aVal } from "./a.mjs";
export const computeB = () => aVal + 1;
```
::

Better yet, break cycles structurally by extracting shared constants or types into a third leaf module `c.mjs`.

## Re-exports, Barrel Files & `package.json` Exports

A **barrel file** (`index.js`) re-exports symbols from sibling modules without binding them into its own local scope:

::code-wrapper{language="javascript"}
```javascript
// ui/index.js
export { Button } from "./Button.js";
export { default as Modal } from "./Modal.js";
export * as icons from "./icons.js";
```
::

In modern libraries, prefer explicit **`"exports"` subpath maps** in `package.json` over giant barrel files. Giant barrels force bundlers and test runners (like Vitest/Jest) to parse hundreds of unused files if any transitive dependency has side effects, whereas `"exports"` encapsulates internal files and keeps tree-shaking fast:

::code-wrapper{language="json" filename="package.json"}
```json
{
  "type": "module",
  "sideEffects": false,
  "exports": {
    ".": "./dist/index.js",
    "./button": "./dist/Button.js"
  }
}
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer **named exports** (`export function parse()`) over a single `export default { parse, format }` object bag—bundlers tree-shake unused named exports cleanly, whereas properties on a default object literal stay bundled.
- **Interop**: In Node.js ESM, `__dirname` and `require` do not exist. Use `import.meta.dirname` (Node 21.2+) and `createRequire`:

::code-wrapper{language="javascript"}
```javascript
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const legacyPkg = require("./legacy.cjs");
```
::

- **Idiom**: Use `import.meta.resolve("./worker.js")` to synchronously compute full module specifier URLs for `new Worker(...)` without hardcoding paths.
- **Architecture**: Node.js 22.12+ supports `require("./esm-module.mjs")` synchronously *only* if that ES module (and its entire subgraph) contains **no top-level `await`**. Keep shared libraries free of top-level `await` for dual CJS/ESM compatibility!

## ⚠️ Edge Cases & Gotchas

- **Singleton Module Cache & URL Query Busting**: Modules execute **at most once per resolved URL specifier**. However, `./mod.js` and `./mod.js?v=2` have distinct URLs and create **two separate module instances** with duplicate state!
- **Top-Level `await` Waterfall**: Using top-level `await fetch(...)` inside a leaf module blocks evaluation of the parent module chain. Two sibling imports still start in parallel, but any sequential `await` stalls application startup.
- **Browser Bare & Extensionless Specifiers**: Native browser ESM requires explicit file extensions (`import "./math.js"`), and bare specifiers (`import "lodash"`) throw a `TypeError` unless mapped via `<script type="importmap">`.
- **Reassigning `exports` vs `module.exports` in CJS**: In CommonJS, `exports` is merely a local parameter initialized to `module.exports`. Reassigning `exports = fn` breaks the reference and exports `{}`!

::code-wrapper{language="javascript"}
```javascript
// legacy.cjs
exports = () => "hello";        // ❌ caller receives {}!
module.exports = () => "hello"; // ✅ caller receives the function
```
::

## 🔍 Spot the Bug

Why does `app.mjs` log `"1: child"`, `"2: setup"`, instead of running `window.API_URL = ...` before `client.mjs` reads it?

::code-wrapper{language="javascript"}
```javascript
// app.mjs
globalThis.API_URL = "https://api.itsash.in";
console.log("2: setup");
import "./client.mjs"; // client.mjs logs "1: child" and reads globalThis.API_URL (undefined!)
```
::

<details>
<summary>Answer</summary>

All static `import` declarations are hoisted to **Phase 1 & 2** and evaluated **depth-first before a single line of the parent module's body runs**! `client.mjs` executes completely while `globalThis.API_URL` is still `undefined`, and only afterward does `app.mjs` run line 1.

Fix it by moving `globalThis.API_URL = ...` into its own `env.mjs` imported *first* (`import "./env.mjs"; import "./client.mjs";`), or load `./client.mjs` lazily with `await import("./client.mjs")` after setting the global.

</details>
