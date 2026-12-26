---
title: "02 — JSX Deep Dive"
description: "Syntax, expressions, escaping, compilation to `createElement`."
section: "Foundations"
tags: ["jsx", "deep", "dive"]
---

# 02 — JSX Deep Dive

JSX looks like HTML pasted into JavaScript, which tricks newcomers into treating it like a string template engine. In reality, JSX is **syntactic sugar for JavaScript function calls** that return plain element objects at runtime. Once you picture every `<Card title={x} />` as an ordinary JavaScript expression returning `{ type: Card, props: { title: x } }`, every JSX rule—why `if` statements fail inside `{}` braces, why `0` renders onto the page, and why inline `{{}}` objects break memoization—clicks immediately.

**Practice goal** · Hide an empty badge without leaking a literal `0` onto the screen, and group list siblings with keyed Fragments.

## Quick prediction

What does React render into the DOM when `count` is `0`?

::code-wrapper{language="javascript"}
```javascript
const count = 0
return <div>{count && <Badge count={count} />}</div>
```
::

<details>
<summary>Check your reasoning</summary>

It renders `<div>0</div>`! JavaScript's `&&` operator short-circuits and returns its left operand (`0`) when falsy—it does **not** coerce to `false`. Because React renders numbers (including `0`) as text nodes while ignoring booleans, `0` leaks right onto the screen. Fix it with an explicit boolean expression: `{count > 0 && <Badge count={count} />}`.

</details>

## JSX Compiles to Plain JavaScript Objects

Your bundler (Vite via Oxc/SWC/Babel) compiles JSX before any code reaches the browser:

::code-wrapper{language="javascript"}
```javascript
// JSX source:
const header = <h1 className="hero" id="top">Hello, {name}!</h1>

// Compiled JS call (classic runtime view):
const compiled = React.createElement(
  'h1',
  { className: 'hero', id: 'top' },
  'Hello, ',
  name,
  '!'
)
```
::

Because JSX evaluates to a regular JavaScript value, you can store it in variables, pass it as a prop (`<Layout sidebar={<Nav />} />`), or return it from helper functions—no special template directives needed.

## Expressions vs. Statements Inside `{}`

Curly braces `{ ... }` in JSX occupy a **function argument slot** inside `createElement(...)`. Anything valid as a function argument (an **expression** that produces a value) works; **statements** (`if`, `for`, `switch`, `const`) are syntax errors.

| What You Want | ❌ Invalid Statement in `{}` | ✅ Valid JSX Expression |
|---|---|---|
| Two-way branch | `{if (ok) <Yes /> else <No />}` | `{ok ? <Yes /> : <No />}` |
| Show or hide | `{if (open) <Modal />}` | `{open && <Modal />}` |
| Render a list | `{for (const x of list) <Row />}` | `{list.map(x => <Row key={x.id} item={x} />)}` |
| Multi-branch state | Nested 4-level ternaries | Early `if (...) return ...` *above* the JSX `return` |

Prefer early guard clauses outside JSX whenever branching grows past two states:

::code-wrapper{language="javascript"}
```javascript
function UserMenu({ user, isLoading, error }) {
  if (isLoading) return <Spinner />
  if (error) return <ErrorBanner message={error.message} />
  if (!user) return <LoginButton />
  return <ProfileDropdown user={user} />
}
```
::

## What React Renders vs. Ignores

Understanding which JavaScript primitives produce DOM text nodes saves hours of layout debugging:

| Expression Value | Rendered Output in DOM | Watch Out For |
|---|---|---|
| `null`, `undefined`, `true`, `false` | *Nothing* (zero DOM nodes) | Safe return values for "render nothing". |
| `0`, `-0` | Text node `"0"` | `{items.length && <List />}` prints `"0"` when empty! |
| `NaN` | Text node `"NaN"` | `{total && <Price />}` prints `"NaN"` when math fails! |
| `""` (empty string) | Empty text node / nothing visible | Still truthy-check hazardous if whitespace `" "` slips in. |

**❌ Naive Short-Circuit with a Number**:

::code-wrapper{language="javascript"}
```javascript
function CartIcon({ itemCount }) {
  return <button>Cart {itemCount && <Badge>{itemCount}</Badge>}</button>
}
```
::

**✅ Pro Boolean Comparison**:

::code-wrapper{language="javascript"}
```javascript
function CartIcon({ itemCount }) {
  return <button>Cart {itemCount > 0 && <Badge>{itemCount}</Badge>}</button>
}
```
::

**Why**: `0 > 0` evaluates to `false`, and React's reconciler completely skips boolean children instead of creating a text node.

## Fragments: `<></>` vs. `<Fragment key={...}>`

Every JSX expression needs a single root node, yet wrapping `<td>` or flex/grid children in a spare `<div>` breaks HTML semantics and CSS layout. Fragments group siblings with zero extra DOM nodes:

::code-wrapper{language="javascript"}
```javascript
function TableCells({ label, value }) {
  return (
    <>
      <td>{label}</td>
      <td>{value}</td>
    </>
  )
}
```
::

When mapping an array to Fragments, the shorthand `<>` **cannot accept attributes**—you must import `Fragment` explicitly to attach `key`:

::code-wrapper{language="javascript"}
```javascript
import { Fragment } from 'react'

function Glossary({ terms }) {
  return (
    <dl>
      {terms.map(({ id, term, definition }) => (
        <Fragment key={id}>
          <dt>{term}</dt>
          <dd>{definition}</dd>
        </Fragment>
      ))}
    </dl>
  )
}
```
::

## Attribute Differences, Prop Spreading & Reference Traps

Because JSX compiles to JavaScript properties mirroring DOM IDL attributes (not raw HTML attribute strings), several names differ: `className` instead of `class`, `htmlFor` instead of `for`, `tabIndex` instead of `tabindex`, and `style` expects a camelCased object (`style={{ backgroundColor: 'teal' }}`).

When spreading props (`{...props}`), **the last key wins**—just like `Object.assign`:

::code-wrapper{language="javascript"}
```javascript
// Caller can override type="button":
const flexible = <button type="button" {...props} />

// Caller CANNOT override disabled={true}:
const locked = <button {...props} disabled />
```
::

Watch out for inline object and array literals passed to memoized children:

**❌ Naive Inline Literal (New Reference Every Render)**:

::code-wrapper{language="javascript"}
```javascript
function Dashboard() {
  return <MemoChart options={{ legend: false, theme: 'dark' }} />
}
```
::

**✅ Pro Hoisted Constant (Stable Reference)**:

::code-wrapper{language="javascript"}
```javascript
const CHART_OPTIONS = { legend: false, theme: 'dark' }

function Dashboard() {
  return <MemoChart options={CHART_OPTIONS} />
}
```
::

**Why**: In JavaScript, `{ legend: false } === { legend: false }` is `false`. Creating a fresh object literal on every parent render defeats `React.memo` and re-triggers child `useEffect` dependency arrays.

## 💡 Tips & Tricks

- **Safety**: JSX automatically HTML-escapes string expressions inside `{userInput}` before inserting text into the DOM, blocking basic reflected XSS out of the box.
- **Idiom**: Use boolean shorthand `<Input required />` for `required={true}`, and omit or pass `required={false}` when dynamic—never pass the string `"false"`, which is truthy in JS!
- **Clarity**: Extract multi-branch UI into a small helper function or lookup object (`const STATUS_VIEW = { idle: <Idle />, busy: <Spinner /> }`) instead of chaining nested `? :` ternaries.
- **Performance**: Hoist static JSX elements (`const EMPTY_ICON = <EmptySvg />`) or static config objects to module scope so they allocate once for the lifetime of the bundle.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: HTML comments `<!-- like this -->` inside JSX fail to parse or render as literal text; always use JS block comments wrapped in braces: `{/* like this */}`.
- **Gotcha**: JSX collapses leading/trailing newline whitespace and strips blank lines between tags. If two inline elements touch without a space (`<span>Hello</span>\n<strong>World</strong>`), insert an explicit `{' '}` expression between them.
- **Gotcha**: Capitalization controls compilation! `<button />` (lowercase) compiles to `createElement('button')` (a native HTML tag), whereas `<Button />` (PascalCase) compiles to `createElement(Button)` (your JS function reference).
- **Gotcha**: Spreading arbitrary user-controlled JSON onto DOM tags (`<a {...untrustedData}>`) is an XSS vector—an attacker can supply `href: "javascript:alert(1)"` or `dangerouslySetInnerHTML: { __html: "..." }`. Destructure explicit allowed props instead.

## 🔍 Spot the Bug

Why does this product list trigger React's `"Each child in a list should have a unique 'key' prop"` warning—and scramble DOM updates when reordered—even though `key={p.id}` is right on `<h3>`?

::code-wrapper{language="javascript"}
```javascript
function PriceList({ products }) {
  return (
    <div>
      {products.map(p => (
        <>
          <h3 key={p.id}>{p.name}</h3>
          <p>${p.price}</p>
        </>
      ))}
    </div>
  )
}
```
::

<details>
<summary>Answer</summary>

Keys must live on the **outermost element returned directly by the `.map()` callback**, not buried inside its children! Here `.map()` returns a shorthand Fragment `<>...</>`, which has no `key`. Replace `<>` with `<Fragment key={p.id}>` (imported from `'react'`) and remove `key` from `<h3>`:

::code-wrapper{language="javascript"}
```javascript
import { Fragment } from 'react'

function PriceList({ products }) {
  return (
    <div>
      {products.map(p => (
        <Fragment key={p.id}>
          <h3>{p.name}</h3>
          <p>${p.price}</p>
        </Fragment>
      ))}
    </div>
  )
}
```
::

</details>
