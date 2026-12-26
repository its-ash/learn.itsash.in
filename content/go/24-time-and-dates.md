---
title: "24 — Time & Dates"
description: "Monotonic vs wall clock, reference time format, `==` vs `Equal`, time zones, tickers/timers."
section: "Advanced"
tags: ["time", "dates"]
---

# 24 — Time & Dates

Time bugs break billing cycles, expire tokens prematurely, and stall timeouts whenever NTP adjusts a server clock or daylight saving shifts an hour. A `time.Time` value in Go quietly packs two distinct clocks into one 24-byte struct: a wall clock for human calendars and a monotonic stopwatch that never jumps backward. Mastering time in Go means knowing which operations read which clock—and why `==`, `time.After`, and `"EST"` are silent traps in production.

**Practice goal** · Clamp a leap-day anniversary to February 28 without overflowing into March.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
fmt.Println(time.Date(2024, 1, 31, 0, 0, 0, 0, time.UTC).AddDate(0, 1, 0))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `2024-03-02 00:00:00 +0000 UTC`. `AddDate(0, 1, 0)` constructs "February 31, 2024" and normalizes the overflow (2024 is a leap year with 29 days in February, so +2 days lands on March 2). Always clamp day-of-month explicitly for month-end billing!

</details>

## `time.Time` — Wall Clock + Monotonic Clock

Every `time.Time` returned by `time.Now()` carries both a **wall clock** (real-world date/time, subject to NTP jumps and leap seconds) and a **monotonic clock** (nanoseconds since process start, guaranteed never to move backward).

| Source / Operation | Wall Clock | Monotonic Clock | Why It Matters |
| :--- | :--- | :--- | :--- |
| `time.Now()` | Yes | Yes | Safe for measuring elapsed latency via `time.Since(start)`. |
| `time.Parse` / `time.Date` | Yes | **No** | Constructed from calendar text/fields; `Sub` falls back to wall clock. |
| `t.In(loc)` / `t.UTC()` / `t.Round(0)` | Yes | **Stripped** | Location/rounding helpers strip or alter representation; `t.Round(0)` explicitly strips monotonic data. |
| `t2.Sub(t1)` / `time.Since(t1)` | Fallback | **Preferred** | Uses monotonic delta whenever both values carry a monotonic reading. |

::code-wrapper{language="go"}
```go
start := time.Now() // captures both wall and monotonic clocks
doWork()
elapsed := time.Since(start) // monotonic delta: immune to NTP clock jumps
fmt.Println(elapsed)
```
::

## The Reference Time — Format by Example

Instead of `%Y-%m-%d` directives, Go formats and parses dates using one specific reference moment: **`Mon Jan 2 15:04:05 MST 2006`** (mnemonic: **1/2 3:04:05PM '06 -0700**, counting `1, 2, 3, 4, 5, 6, 7`).

| Component | Reference Token | Example Output (`2024-03-15 14:30:45 UTC`) |
| :--- | :--- | :--- |
| ISO Date | `"2006-01-02"` | `"2024-03-15"` |
| 24-Hour Timestamp | `"2006-01-02 15:04:05"` | `"2024-03-15 14:30:45"` |
| 12-Hour Clock | `"01/02/2006 3:04 PM"` | `"03/15/2024 2:30 PM"` |
| Standard RFC 3339 | `time.RFC3339` | `"2024-03-15T14:30:45Z"` |

### ❌ Naive Layout & Timezone-Blind Parsing

Using arbitrary example digits silently scrambles output, and `time.Parse` defaults to UTC when no offset is in the string:

::code-wrapper{language="go"}
```go
bad := now.Format("2024-01-01")           // ❌ prints literal "2024" + month twice!
t, err := time.Parse("2006-01-02", input) // ❌ assumes UTC, ignoring user's timezone
```
::

### ✅ Pro Reference Layout & Location-Aware Parsing

Use the exact `2006-01-02` reference digits, and use `time.ParseInLocation` when parsing local dates without an embedded offset:

::code-wrapper{language="go"}
```go
loc, err := time.LoadLocation("Asia/Kolkata")
if err != nil {
	return err
}
t, err := time.ParseInLocation("2006-01-02", "2024-03-15", loc)
```
::

**Why**: Go's layout parser scans your format string for the exact magic tokens (`2006`, `01`, `02`, `15`, `04`, `05`); any non-reference digits are printed verbatim as literal characters.

## `==` vs `Equal` — The Comparison Trap

The `==` operator compares struct fields directly: wall clock, monotonic reading, **and** the `*time.Location` pointer.

### ❌ Naive Struct Equality (`==`)

::code-wrapper{language="go"}
```go
t1, _ := time.Parse(time.RFC3339, "2024-03-15T14:30:00Z")
t2, _ := time.Parse(time.RFC3339, "2024-03-15T09:30:00-05:00")
fmt.Println(t1 == t2) // false! Same instant, different Location pointers
```
::

### ✅ Pro Instant Comparison (`Equal`)

::code-wrapper{language="go"}
```go
fmt.Println(t1.Equal(t2)) // true — compares the exact UTC instant
```
::

**Why**: `t1.Equal(t2)` normalizes timezone offsets and ignores monotonic clock differences, checking only whether both values represent the exact same point in time (just like `Before` and `After`).

## Time Zones & Calendar Arithmetic

Always store and transmit timestamps in **UTC**, converting to an IANA location (`"America/New_York"`, not `"EST"`) only at the display or calendar-rule boundary.

### ❌ Naive Fixed Offsets & 24-Hour Days

::code-wrapper{language="go"}
```go
loc, _ := time.LoadLocation("EST") // ❌ fixed UTC-5 forever; ignores summer DST!
nextDay := t.Add(24 * time.Hour)   // ❌ lands on 23:00 or 01:00 across DST shifts
```
::

### ✅ Pro IANA Locations & Safe Month Clamping

::code-wrapper{language="go"}
```go
func addMonthClamped(t time.Time) time.Time {
	y, m, d := t.Date()
	firstNext := time.Date(y, m+1, 1, t.Hour(), t.Minute(), t.Second(), t.Nanosecond(), t.Location())
	lastDay := time.Date(y, m+2, 0, 0, 0, 0, 0, t.Location()).Day() // day 0 = last day of m+1
	return firstNext.AddDate(0, 0, min(d, lastDay)-1)
}
```
::

**Why**: `time.Duration` is pure `int64` nanoseconds without calendar awareness, while `time.Date` normalizes day `0` of month `m+2` to the exact final day of month `m+1` (28, 29, 30, or 31).

## Tickers, Timers & Cancellable Loops

In hot loops, `time.After(d)` allocates a brand-new runtime timer on every iteration that stays alive in the timer heap until `d` expires, even if another `select` case wins immediately.

### ❌ Leaking `time.After` in a Loop

::code-wrapper{language="go"}
```go
for {
	select {
	case msg := <-ch:
		handle(msg)
	case <-time.After(5 * time.Minute): // ❌ leaks a 5-min timer on EVERY message!
		return
	}
}
```
::

### ✅ Reusable Timer & Cancellable Background Ticker

For per-message idle timeouts, reuse a single `time.NewTimer` with `Reset` (in Go 1.23+, `Reset` and `Stop` safely drain stale ticks automatically). For periodic jobs, pair `time.NewTicker` with `ctx.Done()`:

::code-wrapper{language="go"}
```go
func runCleanup(ctx context.Context, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop() // releases runtime timer immediately on exit
	for {
		select {
		case <-ticker.C:
			purgeExpired(ctx)
		case <-ctx.Done():
			return
		}
	}
}
```
::

**Why**: `defer ticker.Stop()` unregisters the timer from the Go runtime's per-P timer heap immediately instead of leaking background ticks forever.

## 💡 Tips & Tricks

- **Idiom**: Use `time.Since(start)` instead of `time.Now().Sub(start)` — it is cleaner and guarantees monotonic elapsed-time math.
- **Safety**: Always compare instants with `t1.Equal(t2)` rather than `==`, especially in tests after JSON round-trips (marshaling strips monotonic clocks and can alter location pointers).
- **Portability**: Import `_ "time/tzdata"` in `main` when deploying to `scratch` or minimal distroless containers that lack `/usr/share/zoneinfo` (~450 KB binary cost).
- **Performance**: In Go 1.23+, `time.After` and stopped `time.Timer` channels are garbage-collected even before firing, **unless** kept reachable; reusing a single `time.NewTimer` with `timer.Reset(d)` still eliminates per-iteration heap allocations in hot loops.
- **Operations**: Replace `time.Sleep(d)` with a `select` on `timer.C` and `ctx.Done()` in any long wait so `SIGTERM` shutdowns don't hang waiting for sleeps to finish.

## ⚠️ Edge Cases & Gotchas

- **`AddDate` Month-End Overflow**: `Jan 31` + `AddDate(0, 1, 0)` becomes `March 2` (leap year) or `March 3` (non-leap year), **not** `Feb 28/29`. Clamp to the target month's last day explicitly.
- **Silent Layout Mismatches**: Writing `"2006-02-01"` swaps month (`01`) and day (`02`) with zero compile warnings; test date layouts with a day > 12 (like the 15th) so swapped tokens fail immediately.
- **Ambiguous Zone Abbreviations**: `"CST"` means US Central, China Standard, or Cuba Standard Time, and fixed abbreviations carry zero DST rules. Always pass full IANA names like `"America/Chicago"`.
- **JSON Round-Trip Strips Monotonic Clock**: Serializing `t := time.Now()` to JSON and unmarshaling into `t2` drops the monotonic reading, causing `reflect.DeepEqual(t, t2)` and `t == t2` to return `false`. Strip monotonic clocks with `t = t.Round(0)` or assert with `t.Equal(t2)`.

## 🔍 Spot the Bug

Why does this test fail intermittently or always, even though `got` represents the exact same timestamp?

::code-wrapper{language="go"}
```go
orig := time.Now()
raw, _ := json.Marshal(orig)
var got time.Time
_ = json.Unmarshal(raw, &got)
fmt.Println(orig == got, orig.Equal(got))
```
::

<details>
<summary>Answer</summary>

It prints:

::code-wrapper{language="shell"}
```shell
false true
```
::

`time.Now()` attaches a monotonic clock reading (`m=+0.000...`) and uses `time.Local`. Marshaling to RFC 3339 text and unmarshaling back into `got` drops the monotonic clock reading (and parses the offset into a fixed/UTC location). Because `==` compares the monotonic field and `*time.Location` pointer in addition to the wall clock, `orig == got` evaluates to `false`, whereas `orig.Equal(got)` compares the underlying instant and returns `true`.

</details>

## 📚 What's Next

→ [25 — Testing & Benchmarking](/go/25-testing-and-benchmarking) — table-driven subtests, `b.Loop` benchmarks, fuzzing, `httptest`, and deterministic concurrency tests.
