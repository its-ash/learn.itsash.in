---
title: "05 — Text Processing & Pipelines"
description: "`grep`, `sed`, `awk`, `sort`/`uniq`, `xargs -0`, pipeline gotchas."
section: "Foundations"
tags: ["text", "processing"]
---

# 05 — Text Processing & Pipelines

When a production API melts down at 2 AM and your log shipper is lagging behind, a 15 GB raw access log on disk is your source of truth. Linux text utilities (`grep`, `sed`, `awk`, `sort`, `uniq`, `tr`, `xargs`) operate as **constant-memory stream processors** — data flows line-by-line through kernel pipe buffers across multiple CPU cores simultaneously without loading the whole file into RAM. A pro composes 4-stage pipelines from muscle memory to extract top offending IPs, latency percentiles, and error spikes in seconds.

**Practice goal** · Build fast, locale-consistent, null-safe text pipelines across logs and structured files.

## Quick prediction

What order does this pipeline output, and why?

::code-wrapper{language="bash"}
```bash
printf '10\n2\n1\n20\n' | sort
```
::

<details>
<summary>Check your reasoning</summary>

It outputs `1`, `10`, `2`, `20`! By default, `sort` compares lines **lexicographically** character-by-character (`'1'` comes before `'2'`), not as numbers. Pass `sort -n` for numeric values (`1`, `2`, `10`, `20`) or `sort -h` for human sizes (`512K`, `20M`, `4G`).

</details>

## Choosing the Right Stream Tool

Each classic Unix filter excels at one specific transformation:

| Tool | Sweet Spot | Memory Profile |
|---|---|---|
| `grep` | Fast line filtering & regex extraction (`-E`, `-o`, `-F`) | Streaming (`O(1)` RAM) |
| `sed` | Line-by-line regex substitution, range slicing, in-place edits | Streaming (`O(1)` RAM) |
| `awk` | Column/field math, associative-array aggregation, filtering (`$3 >= 500`) | Streaming (`O(unique keys)` RAM) |
| `sort` | Ordering lines (`-n` numeric, `-h` sizes, `-V` semver, `-k` columns) | Buffers full input (spills to `/tmp` on huge files) |
| `uniq` | Counting (`-c`) or collapsing **adjacent** duplicate lines | Streaming (`O(1)` RAM) |
| `tr` / `cut` | Single-character translation/deletion (`tr`) or fixed-delimiter slicing (`cut`) | Streaming (`O(1)` RAM) |

## `grep` — High-Speed Filtering & Extraction

Always pass `-E` (Extended Regex) so `+`, `?`, `|`, and `()` work cleanly without backslash noise, or `-F` (Fixed string) when searching literal text containing dots or brackets:

::code-wrapper{language="bash"}
```bash
grep -rnE 'ERROR|FATAL' /var/log/myapp/      # Recursive (-r), line numbers (-n), ERE (-E)
grep -F '10.0.4.12 [502]' access.log         # Literal string (dots/brackets aren't regex!)
grep -vE '^\s*(#|$)' /etc/ssh/sshd_config    # Strip comments and blank lines
grep -oE 'https?://[^" ]+' access.log        # Print ONLY the matched URLs, 1 per line
grep -C 2 'Out of memory' /var/log/syslog    # Show 2 lines of context before & after
```
::

### ❌ Naive vs ✅ Pro: `LC_ALL=C` Speedup on Multi-GB Logs

By default, `grep` and `sort` decode UTF-8 multibyte rules on every byte (`en_US.UTF-8`). On ASCII server logs, forcing the raw byte `C` locale skips Unicode collation and often runs **5×–15× faster**:

::code-wrapper{language="bash"}
```bash
LC_ALL=C grep -F ' 500 ' huge-access.log | wc -l
```
::

## `sed` — Stream Substitution & Safe In-Place Edits

Always use `-E` for modern regexes, and switch the delimiter from `/` to `|` whenever your paths contain slashes (`/usr/local` → `/opt/app`):

::code-wrapper{language="bash"}
```bash
sed -E 's|/usr/local/bin|/opt/app/bin|g' service.env   # Preview to stdout first!
sed -i.bak -E 's/^Port [0-9]+/Port 2222/' sshd_config  # Edit in-place + save .bak backup
sed -n '100,120p' huge.log                             # Print only lines 100 through 120
```
::

## `awk` — Column Logic & Single-Pass Aggregation

`awk` splits every line on runs of whitespace into `$1`, `$2`, ..., `$NF` (last column), with `$0` holding the whole line and `NR` holding the current line number. Because `awk` has built-in hash maps, it can often replace a 4-process `grep | cut | sort | uniq -c` chain in **one single pass** without sorting!

::code-wrapper{language="bash"}
```bash
# Filter rows where HTTP status ($9) >= 500 and sum response bytes ($10):
awk '$9 >= 500 { hits++; bytes += $10 }
     END { printf "5xx hits: %d (%.2f MB)\n", hits, bytes/1048576 }' access.log
```
::

Count top 10 client IPs in one streaming pass (no massive `sort` temp files needed until the tiny 10-line summary):

::code-wrapper{language="bash"}
```bash
awk '{ counts[$1]++ } END { for (ip in counts) print counts[ip], ip }' access.log \
  | sort -rn | head -n 10
```
::

Use `-F:` (or any delimiter) for structured system files, and `NR > 1` to preserve or skip CSV/table headers:

::code-wrapper{language="bash"}
```bash
awk -F: '$3 >= 1000 && $7 ~ /sh$/ { printf "%-15s UID=%s\n", $1, $3 }' /etc/passwd
```
::

## `sort`, `uniq`, and Preserving Headers

The classic frequency-counter idiom in Linux is `sort | uniq -c | sort -rn`. Remember: **`uniq` only compares adjacent lines** — calling `uniq` on unsorted data leaves scattered duplicates behind!

Sort output with a header line intact (like `ps` or CSVs) by peeling off line 1 with an inline command group:

::code-wrapper{language="bash"}
```bash
ps aux | { IFS= read -r header; printf '%s\n' "$header"; sort -rn -k 4; } | head -n 6
```
::

Useful `sort` flags every SRE relies on:

::code-wrapper{language="bash"}
```bash
du -sh /var/* 2>/dev/null | sort -rh          # -h: human sizes (2G > 800M > 40K), -r: descending
git tag | sort -V                             # -V: version-aware (v1.10.0 > v1.2.0!)
LC_ALL=C sort -t, -k3,3n metrics.csv          # -t, CSV delimiter; sort purely by numeric col 3
```
::

## `tr` & Null-Safe `xargs -0`

`tr` translates or squeezes single characters (great for normalizing delimiters or converting NUL bytes from `/proc`):

::code-wrapper{language="bash"}
```bash
printf '%s\n' "$PATH" | tr ':' '\n'           # Print each PATH entry on its own line
tr -s ' ' < messy-spaces.txt                  # Squeeze repeated spaces into single spaces
```
::

### ❌ Naive vs ✅ Pro: Spaces in Filenames Break Plain `xargs`

By default, `xargs` splits stdin on **any whitespace and quotes** — so a file named `Q4 Report.log` splits into two broken arguments `Q4` and `Report.log` (or worse, `rm` deletes an unintended file!).

❌ **Naive**: Breaks on spaces, quotes, or newlines in filenames:

::code-wrapper{language="bash"}
```bash
find . -name '*.log' | xargs rm -f
```
::

✅ **Pro**: Pair `find -print0` with `xargs -0 -r` (`\0` NUL byte is the only byte forbidden inside a Linux filename; `-r` skips running the command if 0 files matched):

::code-wrapper{language="bash"}
```bash
find . -type f -name '*.log' -print0 | xargs -0 -r rm -f
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `awk '{ print $NF }'` to grab the last whitespace-separated field of each line regardless of whether lines have 4 columns or 12 columns.
- **Idiom**: Pass `-r` (`--no-run-if-empty` on GNU `xargs`) whenever piping into `xargs` — without `-r`, an empty match list still executes `rm` or `grep` once with zero arguments (causing `grep` to hang forever reading stdin!).
- **Performance**: Speed up multi-gigabyte sorts on multicore servers with `LC_ALL=C sort -S 2G --parallel=4 big.csv` (`-S` grants a 2 GB RAM sort buffer to avoid disk spills).
- **Portability**: Prefer `awk '{ print $2 }'` over `cut -d' ' -f2` on space-aligned CLI output (`ps`, `df`, `ls -l`). `cut -d' '` treats three consecutive spaces as three empty columns, whereas `awk` collapses runs of whitespace automatically.

## ⚠️ Edge Cases & Gotchas

- **Safety**: `sed -i` does not edit bytes in place — it writes a brand-new temporary file and atomically renames it over the original! That **changes the inode number**, breaks hard links, and breaks Docker single-file bind mounts (`Device or resource busy`). When a file must keep its inode, write via `sponge` or copy contents back in.
- **Portability**: macOS/BSD `sed -i` *requires* a backup extension argument (`sed -i '' 's/a/b/' file`), whereas GNU Linux `sed -i` treats a separate `''` as a filename! Portable scripts write to a temp file and `mv tmp file`.
- **Debug**: `awk '$1 > 10'` performs **string comparison** if `$1` ever came from an untyped string expression (`"9" > "10"` is true lexically!). Coerce numeric comparison explicitly with `$1 + 0 > 10`.
- **Operations**: `grep -r` in GNU grep skips directory symlinks, whereas `grep -R` follows all symlinks (and can get trapped in symlink cycles or scan `/proc` unexpectedly). Stick to lowercase `-r`.

## 🔍 Spot the Bug

An SRE runs this one-liner to find the top 5 most frequent HTTP status codes (`$9`) in a busy Nginx log, yet `200` and `404` show up multiple times with tiny counts:

::code-wrapper{language="bash"}
```bash
awk '{ print $9 }' /var/log/nginx/access.log | uniq -c | sort -rn | head -n 5
```
::

Why are the counts fragmented, and what are two clean ways to fix it?

<details>
<summary>Answer</summary>

`uniq -c` only collapses **consecutive identical lines**. Because raw log lines arrive interleaved (`200`, `404`, `200`, `200`, `502`, `404`), `uniq -c` emits a separate count every time the status code alternates!

**Fix 1 — Sort before `uniq -c`**:

::code-wrapper{language="bash"}
```bash
awk '{ print $9 }' /var/log/nginx/access.log | sort | uniq -c | sort -rn | head -n 5
```
::

**Fix 2 — Aggregate directly inside `awk` (faster on huge logs; avoids sorting millions of lines)**:

::code-wrapper{language="bash"}
```bash
awk '{ c[$9]++ } END { for (s in c) print c[s], s }' /var/log/nginx/access.log | sort -rn | head -n 5
```
::

</details>
