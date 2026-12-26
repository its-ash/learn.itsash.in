---
title: "10 — String Manipulation Internals: Parameter Expansion & Regex Engine"
description: "Parameter expansion operator table, `#`/`##`/`%`/`%%` shortest/longest semantics, `BASH_REMATCH` capture groups, `printf -v` (no subprocess), regex ERE vs PCRE."
section: "Advanced"
tags: ["string", "manipulation"]
---

# 10 — String Manipulation Internals: Parameter Expansion & Regex Engine

Every time you pipe a single variable into `sed`, `awk`, `tr`, or `basename`, the kernel forks a brand-new OS process just to touch a few bytes in memory. A pro handles string slicing, prefix/suffix trimming, case conversion, and regex capture directly inside the Bash process using **parameter expansion** (`${var...}`) and the built-in ERE regex engine (`[[ =~ ]]`) — making tight loops 40× faster with zero subprocess overhead.

**Practice goal** · Remove only the last extension from a dotted path.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
path=logs/api.old.gz; echo "${path%.*}"
```
::

<details>
<summary>Check your reasoning</summary>

Prints `logs/api.old`. A single `%` strips the **shortest** matching suffix from the right (`.gz`). Doubling it (`${path%%.*}`) strips the **longest** matching suffix from the right (`.old.gz`), leaving `logs/api`.

</details>

## Parameter Expansion: The In-Process Operator Table

All parameter expansions run inside the current shell process with zero `fork`/`exec` cost. Notice that pattern operators inside `${...}` use **glob syntax** (`*`, `?`, `[...]`), not regular expressions.

| Expression | Operation | Result on `str="Hello World"` |
|---|---|---|
| `${#str}` | String length | `11` |
| `${str:6:5}` | Substring (`offset:length`) | `World` |
| `${str: -5}` | Last 5 chars (**space** before `-` required!) | `World` |
| `${str/l/L}` | Replace **first** glob match | `HeLlo World` |
| `${str//l/L}` | Replace **all** glob matches | `HeLLo WorLd` |
| `${str/#Hello/Hi}` | Replace anchored at **start** (`#`) | `Hi World` |
| `${str/%World/Bash}` | Replace anchored at **end** (`%`) | `Hello Bash` |
| `${str^^}` / `${str,,}` | Uppercase all / lowercase all (Bash 4+) | `HELLO WORLD` / `hello world` |
| `${var:-def}` | Fallback if unset or empty | `def` (does not assign) |
| `${var:=def}` | Assign and return fallback if unset/empty | `def` (mutates `var`) |
| `${var:?err}` | Abort with `err` on stderr if unset/empty | Exits nonzero |

### Substrings & Negative Offsets

When slicing from the end of a string, `${str:-5}` is parsed as the default-value operator (`:-`). Separate the colon and minus sign with a space or wrap the negative offset in parentheses:

::code-wrapper{language="bash"}
```bash
str="hello world"
echo "${str:0:5}"      # hello
echo "${str: -5}"      # world — space prevents :- default expansion
echo "${str:(-5)}"     # world — arithmetic grouping works without a space
```
::

### Case Conversion (Bash 4+)

`^` uppercases and `,` lowercases; a single symbol changes only the first character, while doubling changes every character:

::code-wrapper{language="bash"}
```bash
name="hELLO wORLD"
norm="${name,,}"       # hello world
echo "${norm^}"        # Hello world
```
::

## Prefix & Suffix Trimming: `#`, `##`, `%`, `%%`

On a US keyboard, `#` sits to the **left** of `%` — remember **`#` trims from the left (prefix)** and **`%` trims from the right (suffix)**. One symbol is non-greedy (shortest match); two symbols are greedy (longest match).

| Expression | Side | Greediness | Result on `/usr/local/api.tar.gz` |
|---|---|---|---|
| `${p#*/}` | Left (prefix) | Shortest | `usr/local/api.tar.gz` |
| `${p##*/}` | Left (prefix) | Longest (`basename`) | `api.tar.gz` |
| `${p%/*}` | Right (suffix) | Shortest (`dirname`) | `/usr/local` |
| `${p%.*}` | Right (suffix) | Shortest (drop last ext) | `/usr/local/api.tar` |
| `${p%%.*}` | Right (suffix) | Longest (drop all exts) | `/usr/local/api` |
| `${p##*.}` | Left (prefix) | Longest (get last ext) | `gz` |

Compare forking external utilities against pure parameter expansion:

::code-wrapper{language="bash"}
```bash
path="/var/log/nginx/access.log.gz"

# ❌ Naive: forks two external processes
dir=$(dirname "$path"); base=$(basename "$path" .gz)

# ✅ Pro: zero subprocesses, runs in-memory
dir="${path%/*}"
base="${path##*/}"; base="${base%.gz}"
```
::

Watch the edge case when a path has **no slash** (e.g., `file.txt`): `${p%/*}` finds no match and leaves `file.txt` unchanged, whereas `dirname file.txt` outputs `.`. Normalize first (`[[ $p == */* ]] && dir="${p%/*}" || dir="."`) when paths may be bare filenames.

## Anti-Pattern: Forking `sed` or `tr` for Single Strings

In a 100,000-line loop, `$(echo "$s" | sed ...)` spawns 100,000 subshells and `sed` binaries (~12 seconds) instead of mutating RAM directly (~0.3 seconds).

::code-wrapper{language="bash"}
```bash
# ❌ Naive: forks subshell + sed for a simple global replace
clean=$(echo "$raw" | sed 's/foo/bar/g')

# ✅ Pro: in-process glob replacement (40x faster)
clean="${raw//foo/bar}"
```
::

Reserve `sed` and `awk` for **streams and files**; use `${var...}` and `[[ =~ ]]` for individual variables in memory.

### Pure-Bash Whitespace Trimming

Without `extglob`, a nested expansion strips all leading and trailing whitespace in-process by finding the non-whitespace core and deleting everything before or after it:

::code-wrapper{language="bash"}
```bash
trim() {
    local s=$1
    s="${s#"${s%%[![:space:]]*}"}"   # strip leading whitespace
    s="${s%"${s##*[![:space:]]}"}"   # strip trailing whitespace
    printf '%s' "$s"
}
```
::

## Regex Engine: `[[ =~ ]]` and `BASH_REMATCH`

Inside `[[ ... ]]`, the `=~` operator compiles a **POSIX Extended Regular Expression (ERE)** via the system's `regcomp(3)` C library. Unlike Perl/PCRE, ERE does **not** support `\d`, `\w`, `\s`, `(?:...)`, or lookarounds — use POSIX character classes (`[0-9]` or `[[:digit:]]`, `[[:space:]]`, `[[:alnum:]_]`) instead.

Always store complex regexes in a variable and reference it **unquoted** on the right-hand side. Quoting the right-hand side of `=~` disables regex evaluation and forces a literal string match!

::code-wrapper{language="bash"}
```bash
ts="2026-04-19T08:30:00Z"
re='^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}:[0-9]{2}:[0-9]{2})Z$'

# ❌ Bug: [[ $ts =~ "$re" ]] treats ^, [, { as literal characters!
# ✅ Pro: unquoted $re compiles as ERE and populates BASH_REMATCH
if [[ $ts =~ $re ]]; then
    printf 'Date: %s-%s-%s Time: %s\n' \
        "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"
fi
```
::

`BASH_REMATCH[0]` holds the entire match, and `BASH_REMATCH[1..N]` hold parenthesized capture groups. Copy captures into local variables immediately — the very next `[[ =~ ]]` test overwrites `BASH_REMATCH` globally.

### Production Pattern: Structured Endpoint Parser

Combine an ERE variable with a `local -n` nameref associative array to parse structured strings cleanly without subshells:

::code-wrapper{language="bash"}
```bash
parse_dsn() {
    local dsn=$1
    local -n out=$2
    local re='^([a-z]+)://([^:/]+)(:([0-9]+))?(/.*)?$'
    [[ $dsn =~ $re ]] || return 1
    out=([scheme]="${BASH_REMATCH[1]}" [host]="${BASH_REMATCH[2]}"
         [port]="${BASH_REMATCH[4]:-5432}" [path]="${BASH_REMATCH[5]:-/}")
}
```
::

::code-wrapper{language="bash"}
```bash
declare -A db
parse_dsn "postgres://db.internal:6432/prod" db
printf '%s -> %s:%s%s\n' "${db[scheme]}" "${db[host]}" "${db[port]}" "${db[path]}"
```
::

## `printf` & Zero-Subprocess Formatting (`printf -v`)

Unlike `echo` (which mangles `-n`, `-e`, and backslashes inconsistently across shells), `printf` obeys strict C-style format specifiers and **reuses its format string** across every remaining argument:

::code-wrapper{language="bash"}
```bash
items=("api-1" "api-2" "db-1")
printf '  - %s\n' "${items[@]}"   # prints all elements without a for-loop
```
::

Pass `-v varname` to write formatted text directly into a variable without forking `$(printf ...)`:

::code-wrapper{language="bash"}
```bash
# ❌ Naive: forks a subshell just to zero-pad an integer
id=$(printf '%05d' 42)

# ✅ Pro: writes directly into $id in the current shell
printf -v id '%05d' 42
```
::

Never pass untrusted input as the format string (`printf "$user_input"`); if the string contains `%s` or `%x`, `printf` interprets them as format directives. Always supply a constant format string first: `printf '%s\n' "$user_input"`.

## String vs Numeric Comparison Semantics

Inside `[[ ... ]]`, `<` and `>` compare strings **lexicographically** (byte/locale order), while `==` and `!=` treat an **unquoted** right-hand side as a glob pattern:

::code-wrapper{language="bash"}
```bash
# ❌ Bug: lexicographic comparison ("1" comes before "9" in ASCII!)
[[ "10" < "9" ]] && echo "wat: 10 < 9 is true!"

# ✅ Pro: use (( )) for integer comparisons
(( 10 < 9 )) || echo "10 is not less than 9"
```
::

Quote the right-hand side of `==` when checking literal equality against a variable that might contain `*`, `?`, or `[`:

::code-wrapper{language="bash"}
```bash
needle="*.txt"
[[ "notes.txt" == $needle ]]   # true — unquoted RHS acts as a glob!
[[ "notes.txt" == "$needle" ]] # false — quoted RHS forces literal match
```
::

## 💡 Tips & Tricks

- **Performance**: Use `printf -v out '%s' ...` inside hot loops instead of `out=$(printf ...)` to eliminate thousands of `fork()` system calls.
- **Idiom**: Split delimited strings into variables in one shot without external commands using `IFS`:
::code-wrapper{language="bash"}
```bash
IFS='.-' read -r major minor patch tag <<< "2.14.3-rc1"
```
::
- **Safety**: Use `printf '%q' "$untrusted"` when generating shell-escaped arguments for remote SSH commands; `%q` escapes spaces, quotes, `$`, and backticks automatically.
- **Idiom**: Enable `shopt -s extglob` to unlock regex-like quantifiers (`+(pattern)`, `*(pattern)`, `!(pattern)`) inside `${var//.../}` replacements, such as collapsing runs of spaces: `${s//+([[:space:]])/ }`.

## ⚠️ Edge Cases & Gotchas

- **Syntax Trap**: `${var:-5}` means "default to `5` if `var` is unset or empty," **not** "last 5 characters." Always write `${var: -5}` or `${var:(-5)}` for negative substring offsets.
- **Silent Failure**: Quoting a regex variable in `[[ $s =~ "$re" ]]` silently turns regex metacharacters into literal characters. Keep `$re` unquoted on the right of `=~`.
- **Portability**: macOS ships `/bin/bash` v3.2 (GPLv2 freeze), where `${var^^}`, `${var,,}`, and negative `${var:0:-2}` lengths throw `bad substitution`. Target `/usr/bin/env bash` with Bash 4+/5+ or fall back to `tr` when targeting stock macOS `/bin/bash`.
- **State Clobber**: `BASH_REMATCH` is a single global array. Calling a helper function that uses `[[ =~ ]]` overwrites the caller's capture groups immediately.
- **Locale Sorting**: `[[ "B" < "a" ]]` depends on `LC_COLLATE` (dictionary order vs ASCII byte order). Set `LC_ALL=C` (or `shopt -s globasciiranges`) when deterministic ASCII ordering is required.

## 🧠 Quick Quiz

What do these four lines print?

::code-wrapper{language="bash"}
```bash
file="backup.2026.tar.zst"
printf '1: %s\n' "${file%%.*}"
printf '2: %s\n' "${file%.*}"
printf '3: %s\n' "${file##*.}"
printf '4: %s\n' "${file#*.}"
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="shell"}
```shell
1: backup
2: backup.2026.tar
3: zst
4: 2026.tar.zst
```
::

- `${file%%.*}` strips the **longest** suffix starting with `.` (`.2026.tar.zst` → `backup`).
- `${file%.*}` strips the **shortest** suffix starting with `.` (`.zst` → `backup.2026.tar`).
- `${file##*.}` strips the **longest** prefix ending with `.` (`backup.2026.tar.` → `zst`).
- `${file#*.}` strips the **shortest** prefix ending with `.` (`backup.` → `2026.tar.zst`).

</details>
