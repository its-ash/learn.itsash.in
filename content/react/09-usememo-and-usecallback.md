---
title: "09 — `useMemo` & `useCallback`"
description: "Memoization, referential equality."
section: "Intermediate"
tags: ["usememo", "usecallback"]
---

# 09 — `useMemo` & `useCallback`

Every time a React component re-renders, its function body executes from top to bottom — creating brand-new memory addresses for every inline `{}` object, `[]` array, and `() => {}` closure. `useMemo` caches a computed **result** across renders, while `useCallback` caches a **function reference** across renders (`useCallback(fn, deps)` is equivalent to `useMemo(() => fn, deps)`). A pro treats manual memoization as a precision tool for **expensive CPU work** and **referential identity** — knowing both how to wire it accurately by hand and how React Compiler 1.0 automates it in modern builds.

**Practice goal** · Update a memoized list after replacing one row.

## Quick prediction

What happens when a click handler mutates `rows.push(newRow)` and triggers a re-render on a component containing this line?

::code-wrapper{language="javascript"}
```javascript
const visible = useMemo(() => rows.filter(r => r.active), [rows])
```
::

<details>
<summary>Check your reasoning</summary>

`visible` returns the **stale cached array** without `newRow`! React checks `Object.is(prevRows, nextRows)`. Because `.push()` mutates the array in place without changing its reference, `Object.is` returns `true` and `useMemo` skips recomputing. Always update arrays immutably (`setRows(prev => [...prev, newRow])`), and use `.toSorted()` instead of mutating `.sort()`.

</details>

## When Memoization Helps vs When It Is Pure Overhead

Memoization is not free: on every render React allocates the dependency array, stores cached pointers on the Fiber node, and runs `Object.is` across every dependency.

| Scenario | Use `useMemo` / `useCallback`? | Why |
|---|---|---|
| CPU-heavy transform (filtering/sorting 10,000 rows) | **Yes (`useMemo`)** | Saves milliseconds of main-thread work on unrelated re-renders |
| Prop passed to a `React.memo` child component | **Yes** | Preserves `Object.is` prop equality so the child skips rendering |
| Value/function inside a `useEffect` dependency array | **Yes** | Prevents the effect from tearing down and re-subscribing every render |
| Context Provider `value={{ user, logout }}` | **Yes** | Stops unrelated parent renders from re-rendering all consumers |
| Cheap math/strings (`a + b`) or handler on `<button>` | **No** | Hook comparison + closure allocation costs more than the work itself |
| Project with **React Compiler 1.0** enabled | **Rarely needed** | Compiler auto-memoizes values, callbacks, and JSX at build time |

## Expensive Computation + Non-Mutating Array Ops

**❌ Naive Render** — Re-sorting 25,000 items on every keystroke *and* mutating the prop array in place:

::code-wrapper{language="javascript"}
```javascript
function Leaderboard({ players, draftNote }) {
  const ranked = players.sort((a, b) => b.score - a.score) // mutates prop + runs on note keystroke!
  return <Grid rows={ranked} note={draftNote} />
}
```
::

**✅ Pro Fix** — Cache with `useMemo` and copy/sort immutably with `.toSorted()`:

::code-wrapper{language="javascript" filename="leaderboard.js"}
```javascript
function Leaderboard({ players, draftNote }) {
  const ranked = useMemo(
    () => players.toSorted((a, b) => b.score - a.score),
    [players]
  )
  return <Grid rows={ranked} note={draftNote} />
}
```
::

**Why**: Typing into `draftNote` re-renders `Leaderboard`, while `players` keeps the same array reference. `useMemo` sees `Object.is(prevPlayers, players) === true` and hands back `ranked` in $O(1)$ time without touching 25,000 elements.

## The Triad: `React.memo` + `useMemo` + `useCallback`

Wrapping `onClick` in `useCallback` for a native `<button>` or an un-memoized `<Child />` skips **zero** renders — when a parent re-renders, un-memoized children re-render unconditionally! To bail out an expensive child subtree manually, **every** non-primitive prop entering `React.memo` must stay referentially stable:

::code-wrapper{language="javascript" filename="memo_triad.js"}
```javascript
const ChartPanel = memo(function ChartPanel({ series, onPointClick }) {
  return <HeavyCanvas series={series} onClick={onPointClick} />
})

function Dashboard({ rawPoints, filter, sidebarOpen }) {
  const series = useMemo(() => rawPoints.filter(p => p.tag === filter), [rawPoints, filter])
  const handlePoint = useCallback((id) => trackSelection(id), [])
  return <ChartPanel series={series} onPointClick={handlePoint} />
}
```
::

Toggling `sidebarOpen` re-renders `Dashboard`, checks `Object.is` on `series` and `handlePoint` (both `true`), and **completely skips** re-rendering `ChartPanel` and `HeavyCanvas`.

## Architecture First: State Colocation Beats `memo` Soup

Before sprinkling `memo` and `useCallback` everywhere, check whether high-frequency state simply lives too high in the tree:

**❌ Over-Engineered** — Putting `query` state in `Page` forces you to memoize `SlowChart`:

::code-wrapper{language="javascript"}
```javascript
function Page({ data }) {
  const [query, setQuery] = useState('') // every keystroke re-renders Page + SlowChart!
  return <><input value={query} onChange={e => setQuery(e.target.value)} /><SlowChart data={data} /></>
}
```
::

**✅ Pro Fix** — Push local state down into its own leaf component:

::code-wrapper{language="javascript"}
```javascript
function SearchInput() {
  const [query, setQuery] = useState('')
  return <input value={query} onChange={e => setQuery(e.target.value)} />
}
function Page({ data }) { return <><SearchInput /><SlowChart data={data} /></> }
```
::

**Why**: Now keystrokes only re-render `SearchInput`. `SlowChart` never re-renders — zero `memo`, zero `useMemo`, zero `useCallback` required.

## 💡 Tips & Tricks

- **Performance**: Profile with **React DevTools Profiler** ("Record why each component rendered") before adding manual memoization. Optimize bottlenecks taking >16ms or re-rendering at high frequency.
- **Idiom**: Hoist static default arrays and objects to module scope (`const EMPTY_ITEMS = []`)! Writing `function List({ items = [] })` creates a brand-new `[]` reference every time `items` is `undefined`, silently breaking `useMemo` and `React.memo`.
- **Clarity**: When using `useCallback` to update state based on previous state, use a functional updater (`setItems(prev => [...prev, item])`) so `items` does not need to be in `deps` — keeping the callback stable across updates.
- **Performance**: For lists of 500+ rows, virtualization (`@tanstack/react-virtual`) delivers 10x–100x bigger wins than memoizing every row because off-screen DOM nodes are never mounted at all.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (JSX `children` Breaks `React.memo`)**: Every `<Tag />` JSX expression compiles to a fresh `{ type, props }` object on each render. Passing JSX children into a `React.memo` wrapper defeats shallow prop comparison!

::code-wrapper{language="javascript"}
```javascript
const Card = memo(({ children }) => <section className="card">{children}</section>)
// In Parent: <Card><span>Hello</span></Card> → children is a NEW React element every render!
```
::

- **Gotcha (`React.memo` Custom Comparator Polarity)**: In `memo(Comp, arePropsEqual)`, returning `true` means **props are equal — skip re-render** (the exact opposite of classic `shouldComponentUpdate`, where `true` meant re-render!). Forgetting to compare function props in a custom comparator also traps stale closures.
- **Gotcha (`useMemo` Is a Performance Hint, Not a Semantic Lock)**: React reserves the right to evict `useMemo` caches during offscreen `<Activity>` transitions or memory recovery. Never trigger side effects inside `useMemo`, and use `useRef` if creating a second instance would break correctness.
- **Gotcha (Stale Closures from Missing Dependencies)**: Omitting a prop or state variable from `useCallback(fn, [])` freezes that variable at its mount-time value forever. Always satisfy `exhaustive-deps`.

## 🔍 Spot the Bug

`DataGrid` is wrapped in `React.memo` and `onDelete` uses `useCallback`, yet `DataGrid` re-renders every time the user types in the unrelated notes box, **and** deleting a second row restores the first deleted row!

::code-wrapper{language="javascript" filename="spot_the_bug.js"}
```javascript
const DataGrid = memo(function DataGrid({ rows, style, onDelete }) { /* ... */ })
function Workspace({ initialRows }) {
  const [rows, setRows] = useState(initialRows)
  const [note, setNote] = useState('')
  const onDelete = useCallback((id) => setRows(rows.filter(r => r.id !== id)), [])
  return (
    <>
      <textarea value={note} onChange={e => setNote(e.target.value)} />
      <DataGrid rows={rows} style={{ height: 400 }} onDelete={onDelete} />
    </>
  )
}
```
::

<details>
<summary>Answer</summary>

There are **two classic bugs**:

1. **Broken `memo`**: `style={{ height: 400 }}` allocates a brand-new object reference on every render, so `DataGrid`'s shallow prop check fails on every keystroke in `note`.
2. **Stale closure**: `onDelete` has `[]` dependencies while closing over `rows`. Every click filters `initialRows` from the very first render, resurrecting previously deleted rows!

**Fix**: Hoist static `GRID_STYLE` outside the component and use a functional state updater `prev => prev.filter(...)`:

::code-wrapper{language="javascript"}
```javascript
const GRID_STYLE = { height: 400 }
// Inside Workspace:
const onDelete = useCallback((id) => setRows(prev => prev.filter(r => r.id !== id)), [])
// <DataGrid rows={rows} style={GRID_STYLE} onDelete={onDelete} />
```
::

</details>
