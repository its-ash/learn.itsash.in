---
title: "28 — TypeScript Essentials: Type System, Generics & Conditional Types"
description: "Structural typing, generics, conditional types, utility types, declaration files — add type safety to JS"
section: "Advanced"
tags: ["typescript", "essentials"]
---

# 28 — TypeScript Essentials: Type System, Generics & Conditional Types

TypeScript is a **compile-time structural type checker** layered directly over JavaScript—every type annotation, interface, and generic vanishes completely before V8 executes a single byte. Beginners treat TypeScript like Java, fighting the compiler with `any` casts and wide `string` types; pros treat types as **sets of possible runtime values**, letting literal inference, discriminated unions, and `satisfies` catch impossible states before code ever ships.

**Practice goal** · Constrain a parameter to literal values derived from a `readonly` source of truth without duplicating lists.

## Quick prediction

What happens here, and why?

::code-wrapper{language="typescript"}
```typescript
const ids = [1, 2] as const;
type Id = (typeof ids)[number];
```
::

<details>
<summary>Check your reasoning</summary>

`Id` resolves to the exact literal union `1 | 2`. Without `as const`, TypeScript assumes `ids` can be mutated later (`ids.push(99)`), widening `ids` to `number[]` and `(typeof ids)[number]` to `number`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="typescript"}
```typescript
const select = (id: Id) => id;
select(2); // ✅ compiles
// select(3); // ❌ Argument of type '3' is not assignable to parameter of type '1 | 2'
```
::

Remember: `Id` exists only at compile time—always validate untrusted JSON payloads at runtime boundaries!

</details>

## Structural Typing & Branded Types

Unlike Java or C# (**nominal typing**, where two classes with different names are incompatible), TypeScript uses **structural typing**: if type `B` has at least the properties required by type `A`, `B` is assignable to `A`.

**❌ Naive — Same underlying `number` shape allows swapping User IDs and Order IDs**

::code-wrapper{language="typescript"}
```typescript
type UserId = number;
type OrderId = number;
function chargeOrder(user: UserId, order: OrderId) {}

const uid: UserId = 42;
const oid: OrderId = 9001;
chargeOrder(oid, uid); // 😱 Compiles silently with arguments swapped!
```
::

**✅ Pro Fix — Branded intersection types enforce nominal safety at zero runtime cost**

::code-wrapper{language="typescript"}
```typescript
declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

type UserId = Brand<number, "UserId">;
type OrderId = Brand<number, "OrderId">;
const toUserId = (n: number) => n as UserId;
```
::

**Why**: Intersecting `number` with a phantom `[brand]` property makes `UserId` and `OrderId` structurally distinct sets at compile time while keeping the runtime value a raw unboxed JavaScript `number`.

## `interface` vs `type`

Both describe object shapes, and in modern TypeScript 95% of object definitions work identically with either. Know the exact semantic differences:

| Capability | `interface` | `type` |
|---|---|---|
| Unions, primitives, tuples (`"a" \| "b"`, `[number, string]`) | ❌ Cannot express | ✅ Native syntax |
| Mapped & conditional types (`[K in keyof T]`) | ❌ Cannot express | ✅ Native syntax |
| Declaration merging (defining same name twice merges fields) | ✅ Merges automatically (great for augmenting `Window`, dangerous by accident) | ❌ Duplicate identifier error |
| `extends` inheritance caching in `tsc` | ✅ Cached flat relationship checks | `&` intersections recompute recursively |

## Generics, Constraints & `infer`

Generics link input types to output types without erasing precision. Use `extends` to constrain what a type parameter accepts, and conditional `infer` to pattern-match inner types:

::code-wrapper{language="typescript"}
```typescript
function pluck<T, K extends keyof T>(items: readonly T[], key: K): T[K][] {
  return items.map((item) => item[key]);
}

const users = [{ id: 1, handle: "ada" }];
const handles = pluck(users, "handle"); // inferred as string[]
// pluck(users, "missing"); // ❌ Compile error: '"missing"' not in 'id' | 'handle'
```
::

Conditional types evaluate `T extends Pattern ? TrueBranch : FalseBranch` at the type level, and `infer` captures matched sub-types:

::code-wrapper{language="typescript"}
```typescript
type UnwrapPromise<T> = T extends Promise<infer U> ? UnwrapPromise<U> : T;
type FirstArg<F> = F extends (arg: infer A, ...rest: never[]) => unknown ? A : never;

type Data = UnwrapPromise<Promise<Promise<{ ok: boolean }>>>; // { ok: boolean }
type Input = FirstArg<(email: string, retries: number) => void>; // string
```
::

## Mapped Types, Key Remapping & Essential Utilities

Mapped types loop over keys (`[K in keyof T]`) and optionally rename them with template literal types (`as`):

::code-wrapper{language="typescript"}
```typescript
type Getters<T> = {
  [K in keyof T as `get${Capitalize<string & K>}`]: () => T[K];
};

type AccountGetters = Getters<{ id: number; active: boolean }>;
// { getId: () => number; getActive: () => boolean }
```
::

Reach for built-in utility types instead of duplicating interfaces:
- **Object transforms**: `Partial<T>`, `Required<T>`, `Readonly<T>`, `Pick<T, K>`, `Omit<T, K>`, `Record<K, V>`.
- **Union filters**: `Exclude<Union, Excluded>`, `Extract<Union, Match>`, `NonNullable<T>`.
- **Function / Async**: `ReturnType<F>`, `Parameters<F>`, `Awaited<T>`.

## Narrowing, Discriminated Unions & Exhaustiveness

Never model mutually exclusive states with optional bag-of-properties (`{ data?: T; error?: string }`). Use a **discriminated union** tagged by a literal property (`ok: true` / `ok: false`) and enforce exhaustive handling with `never`:

::code-wrapper{language="typescript"}
```typescript
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function unwrap<T>(res: Result<T>): T {
  switch (res.ok) {
    case true: return res.value;   // narrowed to { ok: true; value: T }
    case false: throw new Error(res.error); // narrowed to { ok: false; error: string }
    default: {
      const _exhaustive: never = res; // fails compile if a 3rd union variant is added!
      return _exhaustive;
    }
  }
}
```
::

## High-Signal `tsconfig.json` & `.d.ts` Essentials

Enable strictness flags that close TypeScript's unsound historical loopholes—especially `noUncheckedIndexedAccess` (so `arr[99]` is typed `T | undefined` instead of lying that `arr[99]` is always `T`!):

::code-wrapper{language="json" filename="tsconfig.json"}
```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "skipLibCheck": true
  }
}
```
::

When typing untyped globals or Vite virtual modules in a `.d.ts` file, remember adding `export {}` turns the file into a module so `declare global` augments cleanly without polluting module scope:

::code-wrapper{language="typescript" filename="env.d.ts"}
```typescript
declare global {
  interface Window { __BUILD_SHA__?: string; }
}
export {};
```
::

## 💡 Tips & Tricks

- **Idiom (`satisfies`)**: Use `satisfies` when you want to validate an object against a schema **without widening** its inferred literal keys and values:

::code-wrapper{language="typescript"}
```typescript
const routes = {
  home: "/",
  user: "/users/:id",
} satisfies Record<string, `/${string}`>;
// routes.home is still literal "/" (not widened to `/${string}`), and routes.typo errors!
```
::

- **Safety**: Ban `any` at external boundaries (`JSON.parse`, `catch (err)`). Use `unknown`, which forces callers to narrow via `typeof`, `Array.isArray`, or a schema validator like Zod before dereferencing properties.
- **Bundler Hygiene**: With `"verbatimModuleSyntax": true`, always write `import type { User } from "./types.js"` for type-only imports so single-file transpilers (esbuild/SWC) erase the import cleanly without evaluating the target module.

## ⚠️ Edge Cases & Gotchas

- **Zero Runtime Enforcement**: `const user = await res.json() as User` performs **zero runtime checks**. If the API returns `{ id: "oops" }`, `user.id.toFixed()` crashes in V8 at runtime! Validate untrusted data with runtime guards or Zod.
- **Distributive Conditional Trap**: Bare type parameters distribute across unions (`ToArray<string | number>` produces `string[] | number[]`), and `ToArray<never>` evaluates to **`never`** (empty union)! Wrap both sides in tuple brackets `[T] extends [Pattern]` to disable distribution:

::code-wrapper{language="typescript"}
```typescript
type IsNeverWrong<T> = T extends never ? true : false;
type A = IsNeverWrong<never>; // never! (distributes over 0 union members)

type IsNever<T> = [T] extends [never] ? true : false;
type B = IsNever<never>;      // true ✅
```
::

- **`Object.keys` Widening**: `Object.keys(obj)` intentionally returns `string[]` (not `(keyof T)[]`) because structural typing allows a subtype passed as `T` to carry extra runtime properties beyond `T`'s declared keys.
- **Excess Property Check Asymmetry**: TypeScript checks for unknown extra fields *only* on fresh object literals (`const u: User = { id: 1, extra: true }` errors), whereas assigning an existing variable (`const tmp = { id: 1, extra: true }; const u: User = tmp`) compiles without error due to structural subtyping!

## 🔍 Spot the Bug

Why does `handle([])` crash at runtime even though `"strict": true` is enabled (without `noUncheckedIndexedAccess`), and how do you fix the type?

::code-wrapper{language="typescript"}
```typescript
function firstUpper(names: string[]): string {
  return names[0].toUpperCase();
}

firstUpper([]);
```
::

<details>
<summary>Answer</summary>

By default (even under `"strict": true`), TypeScript types `names[0]` on `string[]` as `string` rather than `string | undefined`. Passing an empty array `[]` returns `undefined` at index `0`, crashing V8 with `TypeError: Cannot read properties of undefined (reading 'toUpperCase')`.

**Fix**: Enable `"noUncheckedIndexedAccess": true` in `tsconfig.json` (which widens `names[0]` to `string | undefined` so the compiler catches it), or require a non-empty tuple `[string, ...string[]]`:

::code-wrapper{language="typescript"}
```typescript
function firstUpper(names: readonly [string, ...string[]]): string {
  return names[0].toUpperCase(); // guaranteed non-empty at compile time!
}
```
::

</details>
