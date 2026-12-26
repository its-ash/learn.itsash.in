---
title: "06 — Text Processing Pipelines: grep, sed, awk & Log Analysis Internals"
description: "`grep` BRE/ERE/PCRE modes, `sed -i` GNU vs BSD breakage, `awk` as a mini language (BEGIN/END, associative arrays), pipeline composition for log analysis, `LC_ALL=C` determinism."
section: "Intermediate"
tags: ["text", "processing"]
---

# 06 — Text Processing Pipelines: grep, sed, awk & Log Analysis Internals

Unix text processing turns gigabytes of unstructured logs and CSV dumps into instant answers without writing a 100-line Python script. Instead of loading entire files into RAM, `grep`, `sed`, `awk`, `sort`, and `tr` form **streaming kernel pipe stages** — each process reads a small buffer from `stdin`, transforms records on the fly, and pushes bytes downstream across CPU cores in parallel. A pro knows exactly which tool owns each job (`grep` filters lines, `sed` rewrites streams, `awk` computes across columns) and avoids cross-platform GNU-vs-BSD traps before they break production.

**Practice goal** · Slice, aggregate, and deduplicate structured text streams deterministically across Linux and macOS.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
printf 'a:b:c\n' | cut -d: -f2-
```
::

<details>
<summary>Check your reasoning</summary>

Prints `b:c`. The `-d:` flag sets the delimiter to `:`, and `-f2-` (with a trailing dash) selects field 2 **through the end of the line**.

</details>

## `grep`: Regex Modes & Essential Flags

`grep` supports three regex engines. Default Basic Regular Expressions (`BRE`) force awkward backslashes (`\|`, `\+`), while Perl-Compatible Regex (`-P`) is missing on macOS BSD `grep`. Default to **`grep -E` (Extended Regex)** for portable, clean patterns, or **`grep -F` (Fixed strings)** when searching literal text at maximum speed.

| Mode | Flag | Unescaped Metacharacters | Portability |
| :--- | :--- | :--- | :--- |
| **Fixed String** | `grep -F` | None (100% literal byte match — fastest) | POSIX (Everywhere) |
| **Basic (BRE)** | `grep` | `. * ^ $ [ ]` (`\+ \? \| \(\)` need `\`) | POSIX (Everywhere) |
| **Extended (ERE)** | `grep -E` | `. * + ? ^ $ [ ] | ( ) {m,n}` | POSIX (Everywhere — **Default choice**) |
| **Perl (PCRE)** | `grep -P` | ERE + `\d \w \s` + lookarounds `(?=...)` | GNU Linux only (Fails on macOS BSD) |

Combine `-E` with surgical output flags depending on whether you need lines, counts, filenames, or extracted tokens:

::code-wrapper{language="bash"}
```bash
grep -En 'ERROR|FATAL' app.log              # line numbers + ERE alternation
grep -Fv 'HEALTHCHECK' app.log              # invert match (-v) using fast literal mode (-F)
grep -oE '[0-9]{1,3}(\.[0-9]{1,3}){3}' app.log  # -o: print ONLY the matched IP tokens
grep -rl --exclude-dir=.git 'TODO' src/     # -l: print matching filenames only
```
::

### Anti-Pattern: `grep` Under `set -e`

`grep` exits with `0` when at least one line matches, **`1` when zero lines match**, and `2` on actual I/O or syntax errors. Under `set -e` / `pipefail`, an innocent "0 matches found" kills your entire script!

**❌ Naive — aborts the script when the log is clean:**

::code-wrapper{language="bash"}
```bash
set -euo pipefail
errors=$(grep -E 'ERROR' app.log)   # 0 errors → exit 1 → script crashes!
```
::

**✅ Pro — guard intentional zero-match lookups or test with `-q`:**

::code-wrapper{language="bash"}
```bash
set -euo pipefail
errors=$(grep -E 'ERROR' app.log || [[ $? -eq 1 ]])  # allow exit 1, still fail on exit 2!
if grep -qF 'READY' app.log; then echo "Booted"; fi  # -q exits early on first match
```
::

## `sed`: Stream Rewriting & The `-i` Portability Trap

`sed` reads one line at a time into its pattern space, applies commands, and prints the result. Use `-n` to quiet default printing, and swap `/` for **`|`** or **`#`** whenever substituting file paths or URLs so you never fall into "leaning toothpick syndrome" (`\/var\/log`):

::code-wrapper{language="bash"}
```bash
sed 's|/var/www/old|/srv/www/new|g' nginx.conf   # clean path replacement with | delimiter
sed -n '10,20p' app.log                          # print only lines 10 through 20
sed '/^[[:space:]]*$/d; /^[[:space:]]*#/d' app.conf  # strip blank and comment lines
```
::

### Anti-Pattern: `sed -i` Breaks Between Linux and macOS

GNU `sed` (Linux) treats the backup extension after `-i` as optional, whereas BSD `sed` (macOS) **requires** an explicit argument after `-i`:

**❌ Naive — works on Ubuntu, corrupts or errors on macOS:**

::code-wrapper{language="bash"}
```bash
sed -i 's/foo/bar/g' config.env
# macOS BSD sed interprets 's/foo/bar/g' as the backup suffix and 'config.env' as the command!
```
::

**✅ Pro — write to a temp file and atomically `mv` (100% POSIX & crash-safe):**

::code-wrapper{language="bash"}
```bash
tmp=$(mktemp "${file}.XXXXXX")
sed 's/foo/bar/g' "$file" > "$tmp" && mv "$tmp" "$file"
```
::

**Why**: Atomic temp-file replacement avoids GNU/BSD `-i` flag mismatches, preserves readers from seeing half-written files, and prevents `sed -i` from breaking symlinks or directory permissions if interrupted.

## `awk`: Column Math & Stateful Aggregation

Whenever you chain `grep | cut | sed` together, a single `awk` process can usually do it faster in one pass. `awk` splits every line into `$1`, `$2`, ... `$NF` (number of fields) using `-F` as the separator, while `NR` tracks the total line number (`FNR` per file):

::code-wrapper{language="bash"}
```bash
# Skip CSV header (NR > 1), filter status >= 500, format columns:
awk -F',' 'NR > 1 && $3 >= 500 { printf "%-20s status=%d\n", $2, $3 }' requests.csv
```
::

Because `awk` has built-in **associative arrays**, it excels at single-pass `GROUP BY` sums, averages, and histograms without sorting first:

::code-wrapper{language="bash"}
```bash
# Sum bytes ($10) per client IP ($1) in an NGINX access log:
awk '{ bytes[$1] += $10 }
     END { for (ip in bytes) printf "%12d %s\n", bytes[ip], ip }' access.log \
  | sort -rn | head -n 5
```
::

## `sort`, `uniq`, and `tr` Internals

`uniq` **does not remember past lines** — it only compares adjacent lines! Calling `uniq` on unsorted input silently leaves non-adjacent duplicates behind.

**❌ Naive — leaves duplicates scattered across the file:**

::code-wrapper{language="bash"}
```bash
uniq ips.txt > unique_ips.txt
```
::

**✅ Pro — `LC_ALL=C sort` for frequency counts, or `awk` to preserve original order:**

::code-wrapper{language="bash"}
```bash
LC_ALL=C sort ips.txt | uniq -c | sort -rn | head -n 10   # fastest frequency leaderboard
awk '!seen[$0]++' ips.txt > unique_ordered_ips.txt        # deduplicate WITHOUT reordering!
```
::

**Why**: In `awk '!seen[$0]++'`, the post-increment `seen[$0]++` evaluates to `0` the first time a line appears (`!0` is true → `awk` prints the line) and `1+` on every repeat (`!1` is false → skipped), giving $O(N)$ order-preserving deduplication. Setting `LC_ALL=C` forces `sort` into raw byte comparisons, avoiding locale surprises and running up to 5–10× faster on UTF-8 files.

For single-character transliteration, squeezing repeats, or stripping character sets, `tr` operates purely on **character sets** (never multi-character words):

::code-wrapper{language="bash"}
```bash
tr '[:upper:]' '[:lower:]' < raw.txt | tr -sc '[:alnum:]' '\n'  # tokenize words, 1 per line
printf 'phone: (555) 867-5309\n' | tr -dc '0-9\n'               # keep digits + newline: 5558675309
```
::

## Production Log Analysis One-Liners

Compose small, single-purpose filters when exploring live incidents:

::code-wrapper{language="bash"}
```bash
# 1. Traffic spike finder — top 5 busiest seconds in Common Log Format ($4 = [10/Oct/2026:14:32:01):
awk '{ print substr($4, 2) }' access.log | LC_ALL=C sort | uniq -c | sort -rn | head -n 5

# 2. Compare two unordered config dumps without creating temp files:
diff -u <(LC_ALL=C sort prod.env) <(LC_ALL=C sort staging.env)
```
::

## 💡 Tips & Tricks

- **Performance**: Avoid spawning `sed` or `tr` inside a Bash loop for single strings — native Bash parameter expansion (`${var^^}` uppercase, `${var//old/new}` replace, `${var#prefix}` strip) runs 100× faster in-process.
- **Idiom**: Sort semantic versions (`1.2.9` before `1.2.10`) or human byte sizes (`512M` before `2G`) accurately with `sort -V` (version sort) and `sort -h` (human numeric).
- **Operations**: Block on a streaming log file until a service prints its readiness banner, then continue automatically:
::code-wrapper{language="bash"}
```bash
timeout 30s grep -q -m1 'Listening on port' <(tail -n0 -f server.log)
```
::
- **Performance**: When sorting multi-gigabyte logs on Linux, give `sort` explicit memory and threads: `LC_ALL=C sort -S 50% --parallel=4 huge.log`.

## ⚠️ Edge Cases & Gotchas

- **Portability (POSIX character classes in `sed`)**: BSD `sed` on macOS does not understand `\s` or `\d` inside regexes (`\s` matches a literal `s`!). Always write `[[:space:]]` and `[[:digit:]]` (or `[0-9]`) in portable `sed` scripts.
- **Gotcha (`cut` and `awk` break on quoted CSVs)**: `"Smith, Jr.",42` splits on the comma *inside* the quotes, shifting every subsequent column! Use Python's `csv` module, `mlr` (Miller), or `duckdb` whenever CSV fields can contain quoted commas or newlines.
- **Gotcha (`uniq -c` leading spaces)**: `uniq -c` right-pads counts with leading whitespace (`"   42 10.0.0.1"`), which breaks `cut -d' ' -f1` (field 1 is empty!). Parse `uniq -c` output with `awk '{print $1, $2}'` instead of `cut`.
- **Trap (`tr` repeats the final replacement character)**: `echo "abc" | tr 'abc' '12'` outputs `122` because `tr` pads the second set by repeating its last character (`2`).
- **Gotcha (Locale collation)**: Under `en_US.UTF-8`, `[a-z]` in some tools can match uppercase letters (`aAbBcC...z`) due to dictionary collation order! Prefix regex-heavy scripts with `export LC_ALL=C` when matching ASCII bytes.

## 🔍 Spot the Bug

You want to filter `app.conf` in place to remove `DEBUG=true`. Why does `app.conf` end up **completely empty (0 bytes)**?

::code-wrapper{language="bash"}
```bash
grep -Fv 'DEBUG=true' app.conf > app.conf
```
::

<details>
<summary>Answer</summary>

The **shell** opens and truncates `> app.conf` to 0 bytes *before* it even forks and execs `grep`! By the time `grep` starts reading `app.conf`, the file has already been wiped blank.

**Fix**: Never redirect a pipeline back into the same file it reads from. Write to a `mktemp` sibling and atomically rename it (or pipe into `sponge app.conf` from `moreutils`):

::code-wrapper{language="bash"}
```bash
tmp=$(mktemp app.conf.XXXXXX)
grep -Fv 'DEBUG=true' app.conf > "$tmp" && mv "$tmp" app.conf
```
::

</details>
