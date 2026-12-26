---
title: "03 — Arithmetic Engine, Test Conditionals & Expansion Pipelines"
description: "`((...))` exit status quirk, `[[]]` vs `[]` mechanics, `BASH_REMATCH` capture groups, process substitution fds, glob mechanics (`nullglob`/`failglob`/`extglob`)."
section: "Foundations"
tags: ["operators", "expansions"]
---

# 03 — Arithmetic Engine, Test Conditionals & Expansion Pipelines

Because Bash treats every token as text by default, writing `if [ 10 > 2 ]` doesn't compare numbers—it compares strings or creates an empty file named `2` via output redirection! To write reliable shell logic, you need to know which bracket syntax activates which internal engine: `((...))` for C-style integer math, `[[ ... ]]` for parser-aware string/file/regex tests, and `<(...)` for wiring live command streams as virtual files.

**Practice goal** · Pick the exact operator for integer math, glob/regex matching, file inspection, and process substitution without triggering `set -e` traps or subprocess overhead.

## Quick prediction

What does this print when run inside a completely empty directory?

::code-wrapper{language="bash"}
```bash
printf '%s\n' {08..10}.log
```
::

<details>
<summary>Check your reasoning</summary>

It prints three lines: `08.log`, `09.log`, and `10.log`. Brace expansion (`{08..10}`) is pure string generation that runs **first** in the parser—before Bash ever touches the filesystem. Unlike `*.log` (a glob), brace expansion never cares whether files exist on disk.

</details>

## Integer Arithmetic: `((...))` vs `$((...))`

Bash has a built-in 64-bit integer evaluator (for floating-point math, shell scripts delegate to `awk` or `bc`). Never spawn `/usr/bin/expr`—built-in arithmetic is ~40x faster and doesn't require escaping `*`:

- **`(( expr ))` (Arithmetic Command)**: Evaluates `expr` and sets an **exit status** (`0` if the result is non-zero/true, `1` if the result is `0`/false). Prints nothing.
- **`$(( expr ))` (Arithmetic Expansion)**: Evaluates `expr` and **substitutes the resulting number** inline as a string.

::code-wrapper{language="bash"}
```bash
count=10
(( count += 5 ))                        # Mutates count to 15 in-process (no $ needed)
printf 'double=%d\n' "$(( count * 2 ))" # Substitutes "30"
printf 'bin=%d\n' "$(( 2#1010 ))"       # Base#value syntax: binary 1010 -> 10 (0b is invalid!)
(( count > 12 )) && printf 'over 12\n'  # Exit status 0 (true) -> runs rhs
```
::

### The `(( 0 ))` + `set -e` Trap

Because `(( expr ))` follows C truthiness, **an expression whose value equals `0` returns exit status `1` (false)**! Under `set -e`, incrementing from `0` with postfix `(( i++ ))` kills your entire script on the very first step because `i++` evaluates to the *old* value (`0`):

::code-wrapper{language="bash"}
```bash
set -e
i=0
(( i++ ))           # ❌ Expression value is old i (0) -> returns exit code 1 -> SCRIPT DIES!

# ✅ Three safe alternatives under set -e:
(( ++i ))           # Prefix increment: evaluates to 1 (non-zero -> exit 0)
(( i += 1 )) || true
i=$(( i + 1 ))      # Plain variable assignment always exits 0 for pure math
```
::

## Conditionals Compared: `[ ]` vs `[[ ]]` vs `(( ))`

| Feature | `[ ... ]` (POSIX `test` command) | `[[ ... ]]` (Bash keyword) | `(( ... ))` (Bash math) |
|---|---|---|---|
| **Parser status** | Regular builtin command (`[` with `]` as last arg) | First-class shell grammar keyword | First-class arithmetic keyword |
| **Unquoted `$var`** | Splits on `$IFS` & expands globs (breaks if empty!) | **Safe**: no word splitting or pathname globbing | Evaluates variable name as integer |
| **`>` and `<`** | Redirects stdout/stdin to files unless escaped `\>`! | Lexicographical string sort order | Numeric greater-than / less-than |
| **Boolean `&&` / `\|\|`** | Syntax error inside `[ ]` (splits into two commands) | Native short-circuit `&&` and `\|\|` inside brackets | Native C-style `&&`, `\|\|`, `!` |
| **Pattern / Regex** | None (literal `=` / `!=` only) | Glob matching (`== *.txt`) & ERE regex (`=~`) | N/A |

Inside `[[ ... ]]`, leaving the **right-hand side** of `==` unquoted enables glob matching, while quoting the right-hand side forces an exact literal string comparison:

::code-wrapper{language="bash"}
```bash
file="report_2026.csv"
[[ $file == *.csv ]]    # ✅ Glob match (unquoted RHS): true!
[[ $file == "*.csv" ]]  # ✅ Literal match (quoted RHS): false (not literally named "*.csv")
```
::

## Regex Capture Groups with `[[ =~ ]]` and `BASH_REMATCH`

`[[ string =~ regex ]]` runs POSIX Extended Regular Expressions (ERE) in-process and populates the `BASH_REMATCH` array (`[0]` = full match, `[1..N]` = parenthesized capture groups). Store complex regexes in a variable and expand it **unquoted** on the right-hand side so special regex tokens aren't escaped into literals:

::code-wrapper{language="bash"}
```bash
tag="release-v2.14.3"
re='^release-v([0-9]+)\.([0-9]+)\.([0-9]+)$'

if [[ $tag =~ $re ]]; then
    printf 'major=%s minor=%s patch=%s\n' \
        "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"
fi
```
::

## Essential File Test Operators

File tests check filesystem metadata via `stat()`/`lstat()`. Remember that `-e` and `-f` **follow symlinks**, whereas `-L` inspects the symlink itself:

| Operator | True When... | Pro Caveat |
|---|---|---|
| `[[ -e $p ]]` | Path exists (any type) | Returns **false** on a dangling symlink whose target is missing! |
| `[[ -f $p ]]` | Regular file exists | Follows symlinks; excludes directories, sockets, and FIFOs |
| `[[ -d $p ]]` | Directory exists | Follows symlinks |
| `[[ -L $p ]]` | Path is a symbolic link | Returns **true** even if the symlink target is broken/missing |
| `[[ -s $p ]]` | File exists **and** size > 0 bytes | Handy quick check that an output artifact isn't empty |
| `[[ -r $p && -x $p ]]` | Readable and executable by effective user | Combine freely with `&&` inside `[[ ]]` |

::code-wrapper{language="bash"}
```bash
# Detect a broken (dangling) symlink: it IS a link (-L), yet target doesn't exist (! -e)
if [[ -L "$path" && ! -e "$path" ]]; then
    printf 'Broken symlink detected: %s\n' "$path" >&2
fi
```
::

## Command Substitution `$(...)` vs Process Substitution `<(...)`

- **`$(cmd)`** runs `cmd` in a subshell, buffers all of `stdout` into memory as a string, and **strips all trailing newlines**.
- **`<(cmd)`** starts `cmd` asynchronously connected to a kernel pipe and substitutes a virtual filename like `/dev/fd/63`—streaming output on the fly with **zero temp files** on disk!

::code-wrapper{language="bash"}
```bash
# Stream two sorted outputs directly into diff without creating /tmp files:
diff -u <(sort prod_hosts.txt) <(sort staging_hosts.txt)
```
::

You can also use output process substitution `>(cmd)` to split streams (for example, filtering errors while logging raw output):

::code-wrapper{language="bash"}
```bash
./run_job.sh > >(tee full.log) 2> >(grep --line-buffered "ERROR" > errors.log)
```
::

## Controlling Glob Behavior (`nullglob`, `failglob`, `globstar`, `extglob`)

By default, if `*.log` matches zero files on disk, Bash leaves the literal string `"*.log"` intact—causing `for f in *.log` to run once on a nonexistent file literally named `"*.log"`! Control globbing explicitly with `shopt`:

| Option (`shopt -s ...`) | Effect on Unmatched or Extended Globs |
|---|---|
| *(default)* | Unmatched `*.log` stays literal `"*.log"` |
| `nullglob` | Unmatched `*.log` vanishes cleanly to zero words (ideal before `for` loops) |
| `failglob` | Unmatched `*.log` prints an error and aborts the command immediately |
| `globstar` | Enables `**/*.py` recursive directory traversal (Bash 4+) |
| `extglob` | Enables `!(*.bak)` (negation), `@(a\|b)` (exact), `+(pat)` (1+) |
| `dotglob` | Includes hidden dotfiles (`.env`) in `*` matches |

::code-wrapper{language="bash"}
```bash
shopt -s nullglob extglob
logs=( *.log )                          # Safely empty array `()` if no .log files exist
cp -- !(*.tmp|*.bak) /backup/           # Copy everything EXCEPT .tmp and .bak files
```
::

## 💡 Tips & Tricks

- **Portability**: Force `LC_ALL=C` when using character ranges like `[a-z]`. Under `en_US.UTF-8` collation order (`aAbBcC...z`), `[a-z]` unexpectedly matches uppercase letters `'A'` through `'Y'`!

::code-wrapper{language="bash"}
```bash
LC_ALL=C
[[ "Admin.txt" == [a-z]* ]] && echo "matched" || echo "cleanly rejected uppercase"
```
::

- **Performance**: Inside array subscripts `${arr[i + 1]}`, Bash already evaluates arithmetic context—you never need `${arr[$((i + 1))]}`.
- **Idiom**: Use arithmetic ternary inside `$(( ... ))` for concise numeric clamping or defaults:

::code-wrapper{language="bash"}
```bash
timeout=$(( raw_timeout > 60 ? 60 : raw_timeout ))
```
::

- **Safety**: Remember that `$RANDOM` is only a 15-bit PRNG (`0`–`32767`). In Bash 5.1+, use `$SRANDOM` for 32-bit OS-entropy random integers, or read `/dev/urandom` for secrets.

## ⚠️ Edge Cases & Gotchas

- **Leading-Zero Octal Trap in `$((...))`**: Numbers starting with `0` (like `08` or `09` from `date +%m`) are parsed as **octal** (base 8), crashing with `value too great for base`! Force base-10 with `10#`:

::code-wrapper{language="bash"}
```bash
month="08"
# ❌ printf '%d\n' "$(( month + 1 ))"   -> bash: 08: value too great for base
printf '%d\n' "$(( 10#$month + 1 ))"    # ✅ Prints 9 safely
```
::

- **ERE vs PCRE in `[[ =~ ]]`**: Bash uses POSIX ERE, **not** PCRE. Shortcuts like `\d`, `\w`, `\s`, or non-greedy `.*?` do not work as expected (`\d` matches a literal `d`!). Use `[0-9]`, `[[:alnum:]_]`, and `[[:space:]]`.
- **`$(...)` Strips Trailing Blank Lines**: Because command substitution strips **all** trailing `\n` characters, `content=$(cat file)` silently alters files that end with deliberate blank lines.
- **Ephemeral `<(...)` File Descriptors**: A `/dev/fd/63` path generated by `<(cmd)` closes as soon as the surrounding command finishes, and it is a non-seekable pipe (programs requiring `lseek()` cannot rewind it).

## 🧠 Quick Quiz

Under `set -e`, what happens when this countdown script runs?

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail

remaining=1
(( remaining-- ))
printf 'after first: %d\n' "$remaining"
(( remaining-- ))
printf 'after second: %d\n' "$remaining"
```
::

<details>
<summary>Answer</summary>

It prints `after first: 0` and then **aborts immediately** with exit code `1` before printing `after second`!

Here is why:
1. First `(( remaining-- ))`: `remaining` starts at `1`. Postfix `--` evaluates to the **old value (`1`)** and decrements `remaining` to `0`. Because `1` is non-zero, `(( ... ))` exits `0` (success).
2. Second `(( remaining-- ))`: Postfix `--` evaluates to the **old value (`0`)** and decrements `remaining` to `-1`. Because the expression evaluated to `0`, `(( ... ))` returns exit status **`1`**—triggering `set -e`!

**Fix**: Use `remaining=$(( remaining - 1 ))` or `(( remaining -= 1 )) || true`.

</details>
