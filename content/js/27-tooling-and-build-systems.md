---
title: "27 — Tooling & Build Systems: npm, ESLint, Vite & Bundler Internals"
description: "npm/pnpm, ESLint, Vite, tree-shaking, source maps — configure the modern JS toolchain"
section: "Advanced"
tags: ["tooling", "build", "systems"]
---

# 27 — Tooling & Build Systems: npm, ESLint, Vite & Bundler Internals

Modern JavaScript apps run very different code in development versus production: browsers want fast unbundled ES modules during local edits, while production demands minified, content-hashed, tree-shaken chunks with accurate source maps. Understanding *how* package managers resolve lockfiles, how bundlers prove an export is dead code, and how Vite splits dev and prod pipelines saves you from bloated MB-sized bundles and "works on my machine" CI failures.

**Practice goal** · Resolve static and worker assets relative to the module, independent of the page URL.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(new URL("./worker.js", import.meta.url).href);
```
::

<details>
<summary>Check your reasoning</summary>

Resolves `./worker.js` relative to **the current JS module's URL** (`import.meta.url`), not `window.location.href`. A bare string like `new Worker("./worker.js")` resolves against the HTML document path—which breaks whenever the page is served under a nested route like `/dashboard/settings/` or assets live on a CDN!

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
```
::

Bundlers like Vite statically recognize `new Worker(new URL(..., import.meta.url))` at build time, compile `worker.js` into its own hashed chunk, and rewrite the URL automatically.

</details>

## Package Managers, SemVer & Lockfiles

| Tool / Command | Node Modules Layout | When to Use |
|---|---|---|
| `npm install` | Flat `node_modules` (hoists transitive deps) | Adding/updating packages locally (mutates `package-lock.json`) |
| `npm ci` | Clean wipe + exact lockfile install | CI/CD and production builds (fails fast if `package.json` drifts from lockfile) |
| `pnpm install` | Content-addressable global store + hardlinks/symlinks | Monorepos & strict isolation (blocks accidental imports of phantom transitive deps) |

SemVer range prefixes in `package.json` control what `npm update` is allowed to pull:
- **`^1.4.2` (Caret)**: `>=1.4.2 <2.0.0` — allows minor and patch updates (watch out: `^0.4.2` only allows `<0.5.0` because `0.x` treats minors as breaking!).
- **`~1.4.2` (Tilde)**: `>=1.4.2 <1.5.0` — allows patch fixes only.
- **`1.4.2` (Exact)**: Pins exact version; combine with a committed lockfile for deterministic builds.

## ESLint 9+ Flat Config

ESLint 9 replaced cascading `.eslintrc` JSON files and hidden plugin resolution with a single explicit JavaScript array in `eslint.config.js`. Each object matches `files` globs and layers rules predictably from top to bottom:

::code-wrapper{language="javascript" filename="eslint.config.js"}
```javascript
import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["dist/**", "coverage/**"] }, // global ignore when object has only `ignores`
  js.configs.recommended,
  {
    files: ["src/**/*.js"],
    languageOptions: { ecmaVersion: "latest", globals: globals.browser },
    rules: {
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
];
```
::

## Vite Internals: Unbundled Dev vs Bundled Prod

Traditional bundlers rebuild the entire module graph before serving your first localhost page. Vite splits the problem into two specialized stages:

1. **Dev (`vite dev`)**: Pre-bundles heavy CommonJS/multi-file dependencies from `node_modules` once (convert CJS → single ESM file so `lodash-es` doesn't trigger 600 HTTP requests), then serves your `src/` files directly as **native browser ESM** on demand. Editing one file invalidates only that module via instant HMR.
2. **Prod (`vite build`)**: Runs a full static module graph build (Rollup / Rolldown) to tree-shake dead exports, split async chunks, inline small assets, and attach content hashes (`app.8f3a1c.js`) for immutable CDN caching.

::code-wrapper{language="javascript" filename="vite.config.js"}
```javascript
import { defineConfig } from "vite";

export default defineConfig({
  resolve: { alias: { "@": "/src" } },
  server: {
    proxy: { "/api": { target: "http://localhost:8080", changeOrigin: true } },
  },
  build: {
    target: "es2022",
    sourcemap: "hidden", // generate .map for Sentry without exposing //# URL to users
  },
});
```
::

## Tree-Shaking & Code Splitting Mechanics

Tree-shaking is static dead-code elimination over the ESM AST graph. Bundlers must be conservative: if evaluating an unused expression *could* mutate global state, the bundler keeps it!

**❌ Naive — CommonJS, namespace objects, or top-level calls defeat tree-shaking**

::code-wrapper{language="javascript"}
```javascript
// icons.js
export const registry = createRegistry(); // bundler assumes createRegistry() has side effects!
export const UsedIcon = "<svg>...</svg>";
export const GiantUnusedChart = buildChart(); // kept in bundle even if never imported!
```
::

**✅ Pro Fix — Pure annotations (`/*#__PURE__*/`), `"sideEffects": false`, and dynamic `import()`**

::code-wrapper{language="javascript"}
```javascript
// icons.js (with "sideEffects": false in package.json)
export const UsedIcon = "<svg>...</svg>";
export const GiantUnusedChart = /*#__PURE__*/ buildChart(); // dropped when unreferenced!

// app.js — split heavy routes/modals into lazy chunks loaded on demand:
button.addEventListener("click", async () => {
  const { openEditor } = await import("./heavy-editor.js");
  openEditor();
});
```
::

**Why**: ESM `import`/`export` bindings are static at parse time, whereas CommonJS `require(expr)` is runtime-dynamic. Marking `"sideEffects": false` in `package.json` and `/*#__PURE__*/` on pure factory calls proves to Rollup/esbuild that unused exports can be stripped safely.

## Source Maps Without Leaking Source Code

Source maps translate minified production coordinates (`app.min.js:1:4821`) back to original files and variable names (`src/checkout.ts:42:11`) using VLQ-encoded mappings:

| `build.sourcemap` | Output | Production Trade-off |
|---|---|---|
| `false` | None | Smallest build, but production stack traces are unreadable |
| `true` | `.js.map` + `//# sourceMappingURL=` comment | Anyone opening DevTools can read your full original source code |
| `"hidden"` | `.js.map` **without** the comment | Upload `.map` privately to Sentry/Datadog and delete from public CDN |
| `"inline"` | Base64 data URI inside `.js` | Doubles bundle download size — **dev/test only, never production!** |

## 💡 Tips & Tricks

- **CI Speed & Determinism**: Always run `npm ci` (or `pnpm install --frozen-lockfile`) in CI pipelines so builds never silently pull a newly published broken minor package.
- **Bundle Inspection**: Visualize what actually bloated your bundle before guessing—tools like `rollup-plugin-visualizer` reveal when a single helper pulled in all 70 KB of `moment` or `lodash`.
- **Subpath Exports**: Use modern `package.json` `"exports"` maps to expose clean entry points (`pkg/lite`) while hiding internal files from external consumers:

::code-wrapper{language="json" filename="package.json"}
```json
{
  "type": "module",
  "sideEffects": false,
  "exports": {
    ".": "./dist/index.js",
    "./lite": "./dist/lite.js"
  }
}
```
::

- **Preloading**: Vite automatically injects `<link rel="modulepreload">` for direct chunk dependencies so the browser fetches split chunks in parallel instead of discovering them in a serial network waterfall.

## ⚠️ Edge Cases & Gotchas

- **Barrel File Bloat**: Re-exporting 200 modules from a single `src/components/index.js` barrel file without `"sideEffects": false` forces dev servers and bundlers to parse all 200 modules when you import just one button! Import directly from leaf paths or mark packages side-effect free.
- **Flat Config Gotcha**: In `eslint.config.js`, writing `{ files: ["**/*.js"], ignores: ["dist/**"] }` only ignores `dist` for *that single config block*. To ignore directories globally across all plugins, `{ ignores: ["dist/**"] }` must be its own standalone object with no other keys.
- **Vite Env Leak**: Vite statically inlines every `import.meta.env.VITE_*` variable into the public client bundle! Never prefix database URLs or API secrets with `VITE_`.
- **Dynamic Import Glob Trap**: `import(variableUrl)` cannot be statically analyzed by a bundler! Constrain dynamic imports to a known directory template so Vite can generate finite chunks:

::code-wrapper{language="javascript"}
```javascript
// ❌ Cannot be bundled: await import(arbitraryPath)
// ✅ Bundler sees exact directory & extension glob:
const loadLocale = (lang) => import(`./locales/${lang}.json`);
```
::

## 🧠 Quick Quiz

You only import `formatDate` from `utils.js`, yet `heavyAnalyticsInit` still ends up inside your production bundle. Why?

::code-wrapper{language="javascript"}
```javascript
// utils.js
window.__APP_VERSION__ = "2.1.0";
export const formatDate = (d) => d.toISOString().slice(0, 10);
export const heavyAnalytics = initTracker();
```
::

<details>
<summary>Answer</summary>

Two top-level side effects block tree-shaking:
1. `window.__APP_VERSION__ = "2.1.0"` mutates global state on module evaluation, so the bundler must keep `utils.js` in the execution graph.
2. `initTracker()` runs eagerly at module top-level, and without a `/*#__PURE__*/` annotation, the bundler cannot prove `initTracker()` doesn't also mutate global state or DOM—so `initTracker()` and everything it imports remain in the bundle even though `heavyAnalytics` is unused!

**Fix**: Move initialization inside a lazy function (`export const getAnalytics = () => initTracker()`) or split pure utilities (`date.js`) away from side-effectful bootstrap code (`init.js`), and set `"sideEffects": ["./src/init.js"]` in `package.json`.

</details>
