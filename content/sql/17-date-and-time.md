---
title: "17 — Date & Time Handling"
description: "`DATE`/`TIMESTAMP`/`INTERVAL`, time zones, DST traps."
section: "Intermediate"
tags: ["date", "time"]
---

# 17 — Date & Time Handling

Dates and times look deceptively simple until Daylight Saving Time skips an hour, a server in UTC queries a business day in New York, or adding one month to January 31 lands on February 28. Under the hood, PostgreSQL stores `TIMESTAMPTZ` as a single unambiguous 64-bit integer counting microseconds since `2000-01-01 00:00:00 UTC` — it never stores a time-zone string inside the column, converting offsets only on input and display. A pro stores every real-world instant as `TIMESTAMPTZ`, filters timestamps with index-friendly half-open ranges (`>= start AND < end`), and converts to IANA time zones explicitly before bucketing business days.

**Practice goal** · Add one calendar month to January 31 across leap and non-leap years.

## Quick prediction

What two dates does PostgreSQL return here?

::code-wrapper{language="sql"}
```sql
SELECT (DATE '2024-01-31' + INTERVAL '1 month')::date AS leap_yr,
       (DATE '2025-01-31' + INTERVAL '1 month')::date AS common_yr;
```
::

<details>
<summary>Check your reasoning</summary>

`2024-02-29` and `2025-02-28`! Calendar `month` intervals clamp to the final valid day of the target month rather than adding a fixed 30 or 31 days.

</details>

## Choosing the Right Temporal Type

| Type | What It Represents | Storage & Behavior | When to Use |
|---|---|---|---|
| `TIMESTAMPTZ` | Exact **moment in time** (instant). | 8 bytes UTC; converts to session `TimeZone` on read. | **Default** (`created_at`, `paid_at`, logs). |
| `DATE` | Calendar day (`YYYY-MM-DD`). | 4 bytes, no time or zone. | Birthdays, invoice due dates, holidays. |
| `TIME` | Wall-clock time of day (`HH:MM:SS`). | 8 bytes, no date or zone. | Store opening hours (`09:00` local). |
| `TIMESTAMP` | Wall-clock date + time (**no zone**). | 8 bytes literal clock reading. | Floating local schedules, intermediate math. |
| `INTERVAL` | Duration / time span. | 16 bytes (`months`, `days`, `microseconds`). | Adding/subtracting durations, SLA windows. |
| `TIMETZ` | Time of day + fixed UTC offset. | 12 bytes; breaks across DST changes. | **Never** (PostgreSQL docs advise against it). |

**❌ Naive**: Using `TIMESTAMP` (without time zone) for event columns silently corrupts history whenever servers or clients sit in different time zones.

::code-wrapper{language="sql"}
```sql
-- ❌ Ambiguous: is '2026-03-15 14:30:00' UTC, New York, or Tokyo?
CREATE TABLE bad_events (occurred_at TIMESTAMP NOT NULL);

-- ✅ Unambiguous UTC instant under the hood, rendered cleanly in any zone:
CREATE TABLE events (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```
::

## `AT TIME ZONE`: The Type-Flipping Operator

`AT TIME ZONE` converts **between** absolute instants (`TIMESTAMPTZ`) and local wall-clock readings (`TIMESTAMP`). Always pass full **IANA zone names** (`'America/New_York'`, `'Asia/Kolkata'`), never static abbreviations like `'EST'` that ignore Daylight Saving Time!

| Input Expression | Return Type | Question Answered |
|---|---|---|
| `timestamptz_col AT TIME ZONE 'America/New_York'` | `TIMESTAMP` (no zone) | *"What did the wall clock in New York show at this exact UTC instant?"* |
| `timestamp_col AT TIME ZONE 'America/New_York'` | `TIMESTAMPTZ` (instant) | *"What UTC instant occurred when a New York wall clock read this time?"* |

::code-wrapper{language="sql"}
```sql
-- Instant → Tokyo wall clock (returns TIMESTAMP without time zone):
SELECT TIMESTAMPTZ '2026-03-15 19:30:00+00' AT TIME ZONE 'Asia/Tokyo';
-- → 2026-03-16 04:30:00

-- New York wall clock → UTC instant (returns TIMESTAMPTZ):
SELECT TIMESTAMP '2026-03-15 14:30:00' AT TIME ZONE 'America/New_York';
-- → 2026-03-15 18:30:00+00 (EDT is UTC-4 in mid-March!)
```
::

## Transaction Clocks vs Wall Clocks

Inside a transaction, `now()` (alias for `CURRENT_TIMESTAMP` and `transaction_timestamp()`) stays frozen at the transaction's start instant, whereas `clock_timestamp()` reads the live OS clock on every row evaluation:

::code-wrapper{language="sql"}
```sql
SELECT now()                 AS tx_start_frozen,
       statement_timestamp() AS current_stmt_start,
       clock_timestamp()     AS live_os_clock;
```
::

## Index-Friendly Half-Open Date Ranges

Two classic traps ruin date queries in production: wrapping an indexed column in `DATE(col)` or `EXTRACT(...)` (forcing a full sequential scan), and using `BETWEEN` on timestamps (missing everything after midnight on the final day!).

**❌ Naive**: Defeats the index on `ordered_on`, or drops 23 hours and 59 minutes of January 31st orders!

::code-wrapper{language="sql"}
```sql
-- Trap 1: Function on column → Seq Scan!
SELECT id FROM orders WHERE EXTRACT(YEAR FROM ordered_on) = 2026;
-- Trap 2: '2026-01-31' means 00:00:00.000000 → misses the entire day of Jan 31!
SELECT id FROM orders WHERE ordered_on BETWEEN '2026-01-01' AND '2026-01-31';
```
::

**✅ Pro**: Filter the raw column with a **half-open interval** `[start, next_period_start)`:

::code-wrapper{language="sql"}
```sql
-- Uses the B-tree index on ordered_on AND captures up to 23:59:59.999999!
SELECT id, amount FROM orders
WHERE ordered_on >= TIMESTAMPTZ '2026-01-01 00:00:00 America/New_York'
  AND ordered_on <  TIMESTAMPTZ '2026-02-01 00:00:00 America/New_York';
```
::

## Time Buckets, Extraction & Gap-Free Series

Use `date_trunc` to bucket timestamps (`hour`, `day`, `week`, `month`) and pair `generate_series` with `LEFT JOIN` so zero-sale days appear as `0` instead of vanishing from charts:

::code-wrapper{language="sql"}
```sql
SELECT d.day::date                AS report_day,
       count(o.id)                AS order_count,
       coalesce(sum(o.amount), 0) AS revenue
FROM generate_series(
  TIMESTAMPTZ '2026-01-01 00:00:00+00',
  TIMESTAMPTZ '2026-01-07 00:00:00+00',
  INTERVAL '1 day'
) AS d(day)
LEFT JOIN orders o
  ON o.ordered_on >= d.day AND o.ordered_on < d.day + INTERVAL '1 day'
GROUP BY d.day
ORDER BY d.day;
```
::

Notice the join condition (`o.ordered_on >= d.day AND o.ordered_on < d.day + INTERVAL '1 day'`): unlike `ON date_trunc('day', o.ordered_on) = d.day`, this half-open range join can seek an index on `orders(ordered_on)`!

## Daylight Saving Time & Interval Math

PostgreSQL stores `INTERVAL` as three independent buckets (`months`, `days`, `microseconds`) so DST transitions work cleanly when you choose the right unit:

- **`INTERVAL '1 day'` vs `INTERVAL '24 hours'`**: Adding `'1 day'` to a `TIMESTAMPTZ` in `'America/New_York'` keeps the same local wall-clock hour (`09:00` → `09:00` across a 23-hour spring-forward day!), whereas adding `'24 hours'` always advances exactly `86,400` UTC seconds (`09:00` → `10:00` local).
- **Spring-forward gap & fall-back fold**: On US spring-forward morning (`02:30` doesn't exist), PostgreSQL shifts unzoned local input forward into the next hour; on fall-back morning (`01:30` occurs twice), specify the explicit UTC offset (`-04` vs `-05`) or send UTC ISO-8601 from clients.

::code-wrapper{language="sql"}
```sql
-- Exact integer day difference between DATEs vs human interval via age():
SELECT DATE '2026-03-15' - DATE '2026-03-01' AS exact_days,          -- 14 (integer)
       EXTRACT(EPOCH FROM (now() - created_at)) AS elapsed_seconds   -- numeric seconds
FROM events LIMIT 1;
```
::

## 💡 Tips & Tricks

- **Idiom**: Default every timestamp column to `TIMESTAMPTZ` (`TIMESTAMP WITH TIME ZONE`) and run backend sessions with `TimeZone = 'UTC'`, converting to user IANA zones explicitly with `AT TIME ZONE`.
- **Performance**: Always express timestamp windows as half-open ranges (`col >= start AND col < end`) rather than `BETWEEN` or `DATE(col) = ...` so B-tree indexes work at full speed with zero microsecond gaps.
- **Idiom**: Pass the explicit IANA time zone as the third argument to `date_trunc` (PostgreSQL 12+): `date_trunc('day', ordered_on, 'America/New_York')` buckets directly in New York business days while returning a `TIMESTAMPTZ`!
- **Portability**: SQL dialects diverge sharply on interval syntax (`ts + INTERVAL '7 days'` in PostgreSQL vs `DATE_ADD(ts, INTERVAL 7 DAY)` in MySQL vs `datetime(ts, '+7 days')` in SQLite).
- **Debug**: Measure query or procedural block latency inside a transaction using `clock_timestamp() - statement_timestamp()`, never `now() - now()` (which is always `0`).

## ⚠️ Edge Cases & Gotchas

- **Double `AT TIME ZONE` Trap**: Chaining `ts AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'` on a `TIMESTAMPTZ` strips the zone to UTC wall time first, then **misinterprets** that UTC reading as if it were New York wall time — shifting timestamps in the wrong direction! Apply `AT TIME ZONE` **once** on `TIMESTAMPTZ`.
- **Static Abbreviations Ignore DST**: Writing `AT TIME ZONE 'EST'` pins UTC-5 year-round (wrong from March to November!). Always use full IANA region names like `'America/New_York'` from `pg_timezone_names`.
- **Session-Dependent `date_trunc(unit, timestamptz)`**: Calling 2-argument `date_trunc('day', ts)` truncates to midnight in the connection's *current `TimeZone` setting*, silently changing report numbers depending on which microservice queries the DB. Pass the 3rd zone argument or `AT TIME ZONE` explicitly.
- **Approximate `EXTRACT(EPOCH FROM interval)`**: Calling `EXTRACT(EPOCH FROM age(b, a))` converts variable calendar months using an artificial `30 days/month` average! Subtract timestamps directly (`EXTRACT(EPOCH FROM (b - a))`) for exact elapsed seconds.
- **Expression Index Immutability**: `CREATE INDEX ON orders ((ordered_on::date))` fails because casting `TIMESTAMPTZ` to `DATE` depends on session `TimeZone`; write `((ordered_on AT TIME ZONE 'UTC')::date)` so the expression is strictly `IMMUTABLE`.
- **`24:00:00` Midnight Rollover**: PostgreSQL accepts `'2026-03-15 24:00:00'`, which equals `'2026-03-16 00:00:00'` (start of the *next* calendar day), not the morning of March 15.

## 🔍 Spot the Bug

A finance report counts daily New York orders, yet every order placed between 7:00 PM and 11:59 PM New York time (`EST`, UTC-5) shows up on **tomorrow's** revenue line! Why?

::code-wrapper{language="sql"}
```sql
-- Database server runs with TimeZone = 'UTC'
SELECT date_trunc('day', ordered_on)::date AS ny_business_day,
       count(*) AS orders
FROM orders
GROUP BY 1
ORDER BY 1;
```
::

<details>
<summary>Answer</summary>

Two-argument `date_trunc('day', ordered_on)` truncates `TIMESTAMPTZ` in the **session's `TimeZone`** (`UTC`), and `::date` casts it in `UTC` too! An order placed at `2026-01-15 20:00:00-05` (`8:00 PM` in New York) is `2026-01-16 01:00:00+00` in UTC, so it lands in January 16.

Convert to `'America/New_York'` wall-clock time before truncating to `date`:

::code-wrapper{language="sql"}
```sql
SELECT (ordered_on AT TIME ZONE 'America/New_York')::date AS ny_business_day,
       count(*) AS orders
FROM orders
GROUP BY 1
ORDER BY 1;
```
::

</details>
