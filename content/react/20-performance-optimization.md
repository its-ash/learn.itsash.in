---
title: "20 — Performance Optimization"
description: "Profiling, `memo`, virtualization."
section: "Advanced"
tags: ["performance", "optimization"]
---

# 20 — Performance Optimization

React is fast out of the box, yet two silent bottlenecks slow down growing apps: cascading re-renders triggered high in the tree and bloated DOM or JavaScript bundles. Whenever a component's state changes, React recursively re-renders **every** descendant inside it—not because their props changed, but because React assumes impure children might depend on parent render pass unless told otherwise. Staff engineers never scatter `memo` and `useCallback` blindly; they measure with the DevTools Profiler, isolate state structurally first, and apply memoization or virtualization only where flamecharts prove a cost.

**Practice goal** · Keep untouched row props stable during an edit.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
const Row = memo(({ id, onSave }) => <button onClick={() => onSave(id)}>Save</button>)
// Inside parent render:
<Row id={item.id} onSave={() => save(item.id)} />
```
::

<details>
<summary>Check your reasoning</summary>

`() => save(item.id)` allocates a brand-new function reference on every parent render. `memo`'s shallow prop check (`Object.is(prev.onSave, next.onSave)`) returns `false` every time, completely defeating `memo`. Pass a stable `useCallback` reference (`onSave={save}`) and let `Row` pass `id` on click.

</details>

## Step 1: Measure First with React Profiler

Optimize based on commit durations, never intuition. In React DevTools **Profiler**, turn on *"Record why each component rendered while profiling"*, record one user interaction, and inspect the **Ranked** chart.

| Profiler Signal | Root Cause | Best Fix |
|---|---|---|
| *"Parent rendered"* on expensive subtree | State lives too high in the tree | Move state down or pass `children` slots |
| *"Props changed: onSelect, style"* | Inline closures or object literals | Stabilize with `useCallback` / `useMemo` + `memo` (or React Compiler) |
| Single component takes 40ms internally | Heavy array sort/filter on every keystroke | `useMemo` the derivation |
| 5,000+ fast rows total 180ms together | DOM node count & layout thrashing | Virtualize the list |

You can also measure subtrees programmatically in development or CI with `<Profiler>`:

::code-wrapper{language="javascript"}
```javascript
import { Profiler } from 'react'

<Profiler id="Orders" onRender={(id, phase, actualDuration) => {
  if (actualDuration > 16) console.warn(`${id} (${phase}) took ${actualDuration.toFixed(1)}ms`)
}}>
  <OrdersTable />
</Profiler>
```
::

## Step 2: Structural Fixes Before Memoization

Before reaching for `React.memo`, eliminate wasted renders structurally with zero comparison overhead.

### Move State Down

**❌ Naive High State**: Every keystroke in `<textarea>` re-renders `<HeavyPriceChart />`.

::code-wrapper{language="javascript"}
```javascript
function ProductPage({ history }) {
  const [draft, setDraft] = useState('')
  return (
    <div>
      <HeavyPriceChart data={history} />
      <textarea value={draft} onChange={e => setDraft(e.target.value)} />
    </div>
  )
}
```
::

**✅ Pro Fix (Colocate State in a Leaf)**:

::code-wrapper{language="javascript"}
```javascript
function ProductPage({ history }) {
  return (
    <div>
      <HeavyPriceChart data={history} />
      <ReviewDraftBox />
    </div>
  )
}
```
::

### Lift Content Up (`children` Composition)

When a wrapper owns high-frequency state (like scroll offset or mouse coordinates), pass heavy content in via `children`. Because `children` JSX was created in the *outer* parent's render scope, its element reference stays identical when the wrapper re-renders, so React skips reconciling the subtree!

::code-wrapper{language="javascript"}
```javascript
function ScrollTracker({ children }) {
  const [y, setY] = useState(0)
  return (
    <div onScroll={e => setY(e.currentTarget.scrollTop)} data-scrolled={y > 20}>
      {children} {/* Same ReactElement reference on scroll -> skipped! */}
    </div>
  )
}
```
::

## Step 3: `React.memo` and Referential Stability

`React.memo` skips re-rendering a child when every prop satisfies `Object.is(prevProp, nextProp)`. **One unstable prop breaks `memo` completely.**

*(Note: Apps running **React Compiler 1.0+** automate component and hook memoization at build time, reducing manual `memo` / `useCallback` boilerplate—but understanding reference identity remains critical for debugging bailout misses.)*

::code-wrapper{language="javascript"}
```javascript
const ProductRow = memo(function ProductRow({ product, onSelect }) {
  return <tr onClick={() => onSelect(product.id)}><td>{product.name}</td></tr>
})

function ProductTable({ products }) {
  const [selectedId, setSelectedId] = useState(null)
  const handleSelect = useCallback(id => setSelectedId(id), []) // Stable reference!
  return <tbody>{products.map(p => <ProductRow key={p.id} product={p} onSelect={handleSelect} />)}</tbody>
}
```
::

### Preserving Structural Sharing on List Updates

**❌ Naive Clone-Everything Update**:

::code-wrapper{language="javascript"}
```javascript
// Clones EVERY item -> breaks React.memo on all 1,000 rows!
setItems(prev => prev.map(item => (item.id === id ? { ...item, qty } : { ...item })))
```
::

**✅ Pro Fix (Touch Only the Changed Reference)**:

::code-wrapper{language="javascript"}
```javascript
setItems(prev => prev.map(item => (item.id === id ? { ...item, qty } : item)))
```
::

## `useMemo` for Expensive Derivations

Reserve `useMemo` for measurably expensive work (filtering/sorting thousands of records) or stabilizing object props passed to `memo` children. Never mutate inputs with `.sort()`—use `.toSorted()` so renders stay pure and React Compiler-safe.

::code-wrapper{language="javascript"}
```javascript
function OrderSummary({ orders, query }) {
  const visible = useMemo(() => {
    const q = query.toLowerCase()
    return orders
      .filter(o => o.customer.toLowerCase().includes(q))
      .toSorted((a, b) => b.total - a.total)
  }, [orders, query])
  return <OrderGrid rows={visible} />
}
```
::

## List Virtualization (Windowing)

Rendering 10,000 DOM nodes stalls layout and paint even if React never re-renders them. Virtualizers (`@tanstack/react-virtual` or `react-window`) mount only the ~15 rows visible inside the viewport plus a small overscan buffer.

::code-wrapper{language="javascript"}
```javascript
import { FixedSizeList } from 'react-window'

function VirtualCatalog({ products }) {
  return (
    <FixedSizeList height={500} width="100%" itemCount={products.length} itemSize={44} overscanCount={5}>
      {({ index, style }) => (
        <div style={style}>{products[index].name}</div> // Must forward `style` for positioning!
      )}
    </FixedSizeList>
  )
}
```
::

## Code Splitting & Intent Prefetching

Split heavy routes or modals into separate chunks with `lazy()`, and warm the browser module cache on pointer hover/focus before the click lands:

::code-wrapper{language="javascript"}
```javascript
const loadChart = () => import('./RevenueChart')
const RevenueChart = lazy(loadChart)

function AnalyticsTrigger({ onOpen }) {
  return (
    <button onMouseEnter={loadChart} onFocus={loadChart} onClick={onOpen}>
      View Revenue Chart
    </button>
  )
}
```
::

### Tree-Shaking Heavy Barrels

**❌ Naive Default Import**: `import _ from 'lodash'` bundles ~70KB of unused helpers because CommonJS barrels defeat static tree-shaking.

**✅ Pro Fix**: Import specific ESM submodules (`import debounce from 'lodash-es/debounce'` or `es-toolkit`) and verify chunks with `rollup-plugin-visualizer` or `@next/bundle-analyzer`.

## 💡 Tips & Tricks

- **Performance**: Try **move state down** and **`children` composition** before `React.memo`—structural isolation requires zero prop comparisons and never rots when someone adds a new prop.
- **Performance**: Warm lazy chunks on `onMouseEnter` and `onFocus` to shave 100–300ms off perceived modal or tab load time.
- **Idiom**: Pass primitive props (`isSelected={selectedId === row.id}`) instead of the entire `selectedSet` object to `memo` rows so updating selection only re-renders the old and new selected rows (2 rows instead of *N*).
- **Debug**: Run bundle visualizers (`ANALYZE=true next build` or `rollup-plugin-visualizer`) in CI to catch accidental server/moment/lodash imports before deploy.
- **Safety**: Use stable database IDs for list `key` props; array index keys corrupt DOM input focus and row state whenever items sort, filter, or prepend.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Wrapping a `memo` component around JSX `children` rarely skips renders:

::code-wrapper{language="javascript"}
```javascript
// <span /> compiles to jsx('span', {}), creating a fresh object every parent render!
<MemoCard><span /></MemoCard>
```
::

- **Gotcha**: Wrapping cheap leaf components (`<span>{label}</span>`) in `React.memo` or trivial math (`a + b`) in `useMemo` adds net memory and comparison overhead that is *slower* than just running the function.
- **Gotcha**: Custom `React.memo(Comp, arePropsEqual)` comparators that omit function props introduce subtle stale-closure bugs when those callbacks close over updated parent state.
- **Gotcha**: Virtualized lists remove off-screen rows from the DOM, breaking native browser `Cmd+F` / `Ctrl+F` search and screen-reader item counts unless you add `aria-rowcount` / `aria-rowindex` attributes and in-app search.
- **Gotcha**: Dropping or overriding the `top` / `transform` properties on the `style` object supplied by `react-window` stacks all rows on top of pixel `0`.

## 🔍 Spot the Bug

Every `ProductRow` is wrapped in `React.memo`, yet typing in an unrelated filter input inside `Catalog` re-renders all 2,000 rows on every keystroke. Why?

::code-wrapper{language="javascript"}
```javascript
const ProductRow = memo(({ product, isFav, onFav }) => (
  <div onClick={() => onFav(product.id)}>{product.name} {isFav ? '★' : '☆'}</div>
))

function Catalog({ products }) {
  const [query, setQuery] = useState('')
  const [favs, setFavs] = useState(() => new Set())
  const toggleFav = id => setFavs(prev => new Set(prev).add(id))
  return (
    <>
      <input value={query} onChange={e => setQuery(e.target.value)} />
      {products.map(p => <ProductRow key={p.id} product={p} isFav={favs.has(p.id)} onFav={toggleFav} />)}
    </>
  )
}
```
::

<details>
<summary>Answer</summary>

`toggleFav` is re-declared on every render of `Catalog` without `useCallback`. When `query` updates on each keystroke, `toggleFav` gets a brand-new function reference, causing `ProductRow`'s `Object.is(prev.onFav, next.onFav)` check to fail on all 2,000 rows. (Notice `isFav={favs.has(p.id)}` was already smartly converted to a primitive `boolean`!)

**Fix**: Wrap `toggleFav` in `useCallback` with a functional state updater so its reference never changes:

::code-wrapper{language="javascript"}
```javascript
const toggleFav = useCallback(id => {
  setFavs(prev => new Set(prev).add(id))
}, [])
```
::

</details>
