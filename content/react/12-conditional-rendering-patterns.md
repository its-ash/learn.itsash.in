---
title: "12 — Conditional Rendering Patterns"
description: "`&&`, ternaries, early returns, pitfalls."
section: "Intermediate"
tags: ["conditional", "rendering", "patterns"]
---

# 12 — Conditional Rendering Patterns

Real UIs rarely render one fixed layout: prices go on sale, badges appear only for admins, and data swings between loading, empty, error, and populated states. Under the hood, JSX has no template directives like `v-if` — it evaluates ordinary JavaScript expressions into React elements or ignored primitives (`null`, `false`, `undefined`, `true`). A pro picks the exact branching shape that preserves hook call order, keeps DOM state intact when needed, and avoids accidental primitive leaks like a stray `0`.

**Practice goal** · Keep a zero price visible while hiding a missing price.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
{items.length ? <List /> : null}
```
::

<details>
<summary>Check your reasoning</summary>

Renders nothing for zero items. An `&&` expression with a numeric left operand (`{items.length && <List />}`) evaluates to `0`, which React prints directly into the DOM as text.

</details>

## What JSX Renders vs. Ignores

React treats primitive expression results differently depending on their type:

| Expression Result | What React Commits to the DOM |
| --- | --- |
| React element (`<Badge />`), string, number (`0`, `42`) | Rendered into the DOM (`0` renders as `"0"`) |
| `null`, `undefined`, `false`, `true` | Ignored completely (zero DOM nodes emitted) |
| `NaN` | Rendered as `"NaN"` text node |

Choose the branching tool that matches the cardinality of your UI states:

- **2 mutually exclusive branches**: Ternary (`cond ? <A /> : <B />`).
- **1 optional element or nothing**: Boolean `&&` (`Boolean(cond) && <A />` or `count > 0 && <A />`).
- **3+ whole-component states**: Early guard returns (`if (status === 'loading') return <Spinner />`).
- **N-way key-to-UI mapping**: Enum lookup object (`STATUS_BADGE[status] ?? <Fallback />`).

::code-wrapper{language="javascript"}
```javascript
function PriceTag({ price }) {
  if (price == null) return null // hides null and undefined, keeps 0!
  return <span>{price === 0 ? 'Free ($0)' : `$${price}`}</span>
}
```
::

## The Zero-Rendering Gotcha (`&&`)

JavaScript's `&&` does not return a boolean — it returns the **first falsy operand** (or the last operand if all are truthy).

**❌ Naive Beginner One-Liner**

::code-wrapper{language="javascript"}
```javascript
{items.length && <span>{items.length} items</span>}
```
::

**✅ Pro Fix**

::code-wrapper{language="javascript"}
```javascript
{items.length > 0 && <span>{items.length} items</span>}
```
::

**Why**: When `items` is `[]`, `items.length` is `0`. `0 && <span />` short-circuits and evaluates to the number `0`, which React's reconciler treats as valid text content and paints onto the page. Comparing with `> 0` forces a true boolean (`false`), which React ignores.

## Early Returns & the Rules of Hooks

Nested ternaries become unreadable at three or more branches. Flatten whole-component state machines into early guard clauses — **after** every hook call.

**❌ Naive Hook Placement**

::code-wrapper{language="javascript"}
```javascript
function DiscountBanner({ cartTotal }) {
  if (cartTotal < 50) return null
  const [dismissed, setDismissed] = useState(false) // crashes when cartTotal crosses 50!
  return dismissed ? null : <div>Free shipping!</div>
}
```
::

**✅ Pro Fix**

::code-wrapper{language="javascript"}
```javascript
function DiscountBanner({ cartTotal }) {
  const [dismissed, setDismissed] = useState(false)
  if (cartTotal < 50 || dismissed) return null
  return <button onClick={() => setDismissed(true)}>Free shipping! ×</button>
}
```
::

**Why**: React stores hook state in a fixed-order linked list on the component's Fiber node. Returning early before `useState` changes the number of hooks executed between renders, shifting state slots and throwing `"Rendered fewer hooks than expected"`.

## Enum Lookup Objects Over `if/else` Chains

When rendering depends on a discrete status or step key, replace linear `if/else` chains with an O(1) dictionary lookup and a nullish fallback.

::code-wrapper{language="javascript"}
```javascript
const STATUS_UI = {
  pending:  { label: 'Pending',  color: 'amber' },
  approved: { label: 'Approved', color: 'green' },
  rejected: { label: 'Rejected', color: 'red' },
}

function StatusPill({ status }) {
  const cfg = STATUS_UI[status] ?? { label: 'Unknown', color: 'gray' }
  return <span className={`pill-${cfg.color}`}>{cfg.label}</span>
}
```
::

For dynamic component registries (such as multi-step wizards), validate the lookup before rendering JSX:

::code-wrapper{language="javascript"}
```javascript
const STEPS = { account: AccountStep, billing: BillingStep, review: ReviewStep }

function CheckoutStep({ step, ...props }) {
  const StepComponent = STEPS[step]
  if (!StepComponent) throw new Error(`Invalid checkout step: "${step}"`)
  return <StepComponent {...props} />
}
```
::

## Mount/Unmount vs. CSS Show/Hide

Conditional rendering (`{open && <Panel />}`) **destroys and recreates** the Fiber subtree, resetting all child state and re-running effects. Toggling CSS visibility keeps the Fiber alive.

| Strategy | DOM & Memory | Local State & Scroll | Effects (`useEffect`) | Best For |
| --- | --- | --- | --- | --- |
| **Mount / Unmount** (`{active && <Tab />}`) | Removed when hidden | Reset on every toggle | Cleaned up on hide, re-run on show | Modals, lightweight views, fresh forms |
| **CSS Show / Hide** (`hidden={!active}`) | Stays in DOM | Preserved across toggles | Stay active even while hidden | Expensive charts/maps, multi-tab form drafts |
| **Lazy Keep-Alive** (mount on first visit, hide after) | Grows only for visited tabs | Preserved after first open | Run once per visited tab | Heavy multi-tab dashboards |

::code-wrapper{language="javascript"}
```javascript
function KeepAliveTabs({ activeId, tabs }) {
  const [visited, setVisited] = useState(() => new Set([activeId]))
  useEffect(() => setVisited(prev => new Set(prev).add(activeId)), [activeId])

  return tabs.map(t => visited.has(t.id) && (
    <section key={t.id} hidden={t.id !== activeId}>{t.content}</section>
  ))
}
```
::

## Extracting Complex Predicates

Never bury multi-clause boolean algebra directly inside JSX braces. Name intermediate booleans above `return` so intent reads like prose.

::code-wrapper{language="javascript"}
```javascript
function PostActions({ user, post, isLocked }) {
  const isOwner = user?.id === post.authorId
  const canEdit = Boolean(user) && (isOwner || user.role === 'admin') && !isLocked

  return canEdit ? <EditButton postId={post.id} /> : null
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `value != null` when `0` or `""` are valid displayable values — loose `!= null` rejects both `null` and `undefined` while letting `0` pass through.
- **Clarity**: Extract 3+ chained boolean conditions into named `const canApprove = ...` variables right before `return` for self-documenting JSX.
- **Safety**: Always pair dictionary lookups with `?? defaultEntry` or an explicit `if (!Component) throw ...` guard so typos never render `<undefined />`.
- **Performance**: Prefer the native HTML `hidden` attribute (`hidden={!isActive}`) or `display: none` when hiding heavy editor/chart subtrees whose initialization takes >50ms.
- **Idiom**: Prefer custom hooks over render-prop wrappers (`<Tracker>{pos => ...}</Tracker>`) when sharing pure data/state, reserving render props for true rendering inversion.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`0` and `NaN` Leak into DOM)**: `{count && <Badge />}` prints `"0"` when `count === 0`, and `{total && <Price />}` prints `"NaN"` when math produces `NaN`. Always coerce or compare (`count > 0`, `Number.isFinite(total)`).
- **Gotcha (`&&` Mixed with `||`)**: `{isAdmin && <AdminPanel /> || <GuestPanel />}` falls through to `<GuestPanel />` if `<AdminPanel />` ever evaluates to a falsy value, and operator precedence surprises readers. Use `isAdmin ? <AdminPanel /> : <GuestPanel />`:

::code-wrapper{language="javascript"}
```javascript
// Always use an explicit ternary for either/or branches
{isAdmin ? <AdminPanel /> : <GuestPanel />}
```
::

- **Gotcha (Hidden Panels Still Run Effects)**: A component hidden with `display: none` or `hidden` remains mounted — its intervals, WebSockets, and `useEffect` listeners keep firing in the background unless gated by an `isActive` prop.
- **Gotcha (Accessibility of Hidden Subtrees)**: Always verify screen-reader behavior when keeping elements mounted. The HTML `hidden` attribute (`display: none`) removes nodes from the accessibility tree, whereas `opacity: 0` leaves hidden buttons focusable via Tab!
- **Gotcha (Cryptic `Element type is invalid`)**: Rendering `<Comp />` when `Comp` is `undefined` (from a missed object lookup key) crashes the tree with `"expected a string or a class/function but got: undefined"`.

## 🔍 Spot the Bug

An e-commerce card displays a discount tag, yet products with invalid/missing `msrp` sometimes print `"NaN"` right inside the card:

::code-wrapper{language="javascript"}
```javascript
function DiscountTag({ price, msrp }) {
  const pct = Math.round(((msrp - price) / msrp) * 100)
  return (
    <div className="price-row">
      <span>${price}</span>
      {pct && <span className="sale">-{pct}%</span>}
    </div>
  )
}
```
::

<details>
<summary>Answer</summary>

Two primitive leaks happen here:
1. When `msrp === 0` or `msrp` is `undefined`, `((msrp - price) / msrp)` evaluates to `-Infinity` or `NaN`. `Math.round(NaN)` is `NaN`, and `NaN && <span />` short-circuits to `NaN` — which React renders into the DOM as `"NaN"`.
2. When `msrp === price`, `pct` is `0`, and `0 && <span />` renders `"0"`.

**Fix**: guard the inputs and require a strict boolean comparison (`pct > 0`):

::code-wrapper{language="javascript"}
```javascript
function DiscountTag({ price, msrp }) {
  const pct = msrp > 0 ? Math.round(((msrp - price) / msrp) * 100) : 0
  return (
    <div className="price-row">
      <span>${price}</span>
      {pct > 0 && <span className="sale">-{pct}%</span>}
    </div>
  )
}
```
::

</details>
