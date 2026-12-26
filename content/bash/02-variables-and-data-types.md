---
title: "02 — Variable Internals, Quoting Mechanics & Expansion Order"
description: "Expansion pipeline order (brace → tilde → param → arith → cmd → process → split → glob), word-splitting internals, IFS semantics, `declare` attributes, `${!var}` indirect expansion."
section: "Foundations"
tags: ["variables", "data", "types"]
---

# 02 — Variable Internals, Quoting Mechanics & Expansion Order

In most programming languages, a variable holds a typed reference in memory, and passing `file` to a function never splits it into multiple arguments. In Bash, almost every variable is stored as a raw string, and leaving `$file` unquoted tells the shell parser to slice its value apart on whitespace and expand wildcard characters against the filesystem. Mastering Bash's strict 9-step expansion pipeline and quoting rules eliminates 80% of real-world shell bugs overnight.

**Practice goal** · Distinguish unset vs empty variables, prevent word-splitting and glob injection with proper quoting, and transform strings in-process using parameter expansion.

## Quick prediction

What does this one-liner print, and why?

::code-wrapper{language="bash"}
```bash
label=''; printf '[%s]\n' "${label-default}"
```
::

<details>
<summary>Check your reasoning</summary>

It prints `[]` (empty brackets). Without a colon, `${label-default}` only substitutes `default` when `label` is **completely unset**. Because `label=''` is set to the empty string, its empty value passes right through. Use `${label:-default}` (with `:`) to fall back on both unset **and** empty values.

</details>

## Variable Assignment: Why Spaces Around `=` Fail

Bash is a command launcher first: it splits every line on whitespace to find a command name followed by arguments. Writing `name = "Alice"` parses `name` as a program to execute with two arguments (`"="` and `"Alice"`).

::code-wrapper{language="bash"}
```bash
# ❌ Parsed as: run command `name` with args `=` and `Alice`
name = "Alice"

# ✅ Single assignment token — no spaces around `=`
name="Alice"
count=5          # Stored internally as string "5"
```
::

Prefixing a command with `VAR=val` exports that variable **only into that single command's environment** without polluting your current shell:

::code-wrapper{language="bash"}
```bash
TZ=UTC date              # Runs `date` with TZ=UTC in its child environment
printf '%s\n' "${TZ:-}"  # Still unset/unchanged in the current shell!
```
::

## The 9-Step Expansion Pipeline

Every time Bash reads a command line, it runs expansions in a fixed, non-negotiable sequence before executing anything:

1. **Brace expansion**: `{a,b}` → `a b`
2. **Tilde expansion**: `~` → `/Users/alice`
3. **Parameter expansion**: `$var` / `${var}`
4. **Arithmetic expansion**: `$((1 + 2))` → `3`
5. **Command substitution**: `$(cmd)`
6. **Process substitution**: `<(cmd)` → `/dev/fd/63`
7. **Word splitting**: Splits **unquoted** results of steps 3–5 using `$IFS` (space, tab, newline)
8. **Pathname expansion (globbing)**: Expands **unquoted** `*`, `?`, `[...]` against files on disk
9. **Quote removal**: Strips outer quote characters before passing `argv` to the program

Because brace expansion (step 1) runs **before** variable expansion (step 3), ranges like `{1..$n}` do not expand numerically:

::code-wrapper{language="bash"}
```bash
n=3
printf '%s\n' {1..$n}        # ❌ Prints literal "{1..3}" (braces ran before $n!)
for ((i = 1; i <= n; i++)); do printf '%d\n' "$i"; done  # ✅ Clean arithmetic loop
```
::

## Quoting: Stopping Steps 7 & 8 Dead in Their Tracks

Leaving an expansion unquoted invites both **word splitting** (step 7) and **globbing** (step 8). Look at what happens when a filename contains spaces or wildcards:

- **Single quotes `'...'`**: Freeze everything literally—zero expansions occur.
- **Double quotes `"..."`**: Allow `$var`, `$(cmd)`, and `$((...))` (steps 3–5), **suppress** word splitting and globbing (steps 7–8).
- **ANSI-C quotes `$'...'`**: Interpret escape sequences like `$'\n'`, `$'\t'`, and `$'\x1b'`.

::code-wrapper{language="bash"}
```bash
file="quarterly report *.txt"

# ❌ Naive: splits into 3 args AND expands `*.txt` to every .txt file in the folder!
rm $file

# ✅ Pro: passed as 1 exact filename argument to rm; `--` stops leading-dash flag bugs
rm -- "$file"
```
::

Inside `[ ]` (the classic POSIX `test` command), unquoted empty variables vanish completely and break parser arity, whereas Bash's `[[ ]]` keyword parses its own expressions safely without word splitting:

::code-wrapper{language="bash"}
```bash
role=""
[ $role = "admin" ]      # ❌ Syntax error! Expands to `[ = "admin" ]`
[ "$role" = "admin" ]    # ✅ Safe in POSIX `[ ]`: `[ "" = "admin" ]`
[[ $role == "admin" ]]   # ✅ Best in Bash: `[[ ]]` disables word splitting & globbing
```
::

## Typing & Attributes with `declare`

While variables store text by default, `declare` (or `local` inside functions) attaches metadata attributes that enforce immutability, environment export, or by-name references:

| Flag | Purpose | Key Caveat |
|---|---|---|
| `readonly` / `declare -r` | Immutable constant | Cannot be `unset` for the lifetime of the shell |
| `export` / `declare -x` | Inherited by child processes | One-way downward copy; child changes never flow back to parent |
| `declare -A` | Associative key-value map (Bash 4+) | Without `-A`, `map[foo]=1` silently creates an indexed array at index `0`! |
| `declare -n` | Nameref alias to another variable (Bash 4.3+) | Avoid naming the nameref the same as the caller's variable |
| `declare -i` | Auto-evaluates assignments as integer math | Non-numeric strings like `x="abc"` silently evaluate to `0` (or `$abc`!) |

::code-wrapper{language="bash"}
```bash
readonly MAX_RETRIES=3
export APP_ENV="production"

declare -A ports=([api]=8080 [db]=5432)
printf 'API runs on %s\n' "${ports[api]}"
```
::

## In-Process Parameter Expansion (Zero Subprocesses)

Beginners fork `sed`, `awk`, `tr`, `basename`, or `dirname` for tiny string edits. Pros use built-in parameter expansion—it runs directly inside the shell process with zero `fork`/`exec` overhead:

| Expression | Result on `path="/var/log/app.tar.gz"` | Mnemonic |
|---|---|---|
| `${#path}` | `19` (character length) | `#` = number of chars |
| `${path#*/}` | `var/log/app.tar.gz` (shortest prefix) | `#` is left of `$` on keyboard (strip left) |
| `${path##*/}` | `app.tar.gz` (longest prefix — pure `basename`) | `##` = greedy strip left |
| `${path%.*}` | `/var/log/app.tar` (shortest suffix) | `%` is right of `$` on keyboard (strip right) |
| `${path%%.*}` | `/var/log/app` (longest suffix) | `%%` = greedy strip right |
| `${path/log/tmp}` | `/var/tmp/app.tar.gz` (replace first; `//` for all) | Glob pattern replacement |
| `${path^^}` / `${path,,}` | Uppercase all / lowercase all (Bash 4+) | `^` points up, `,` points down |

::code-wrapper{language="bash"}
```bash
path="/var/log/nginx/access.log.1"
dir="${path%/*}"          # "/var/log/nginx" (instant dirname)
base="${path##*/}"        # "access.log.1"   (instant basename)
printf 'dir=%s file=%s\n' "$dir" "$base"
```
::

Notice the subtle trap when slicing from the end of a string: `${str: -4}` **requires a space** (or parentheses) before `-4` so Bash doesn't confuse `:-` with default-value expansion!

::code-wrapper{language="bash"}
```bash
token="sk_live_9876"
printf '%s\n' "${token:-4}"    # ❌ Prints "sk_live_9876" (treated as default fallback!)
printf '%s\n' "${token: -4}"   # ✅ Prints "9876" (last 4 characters)
```
::

## `"$@"` vs `"$*"` and Special Variables

When forwarding arguments to another command or function, `"$@"` and `"$*"` behave completely differently once quoted:

- **`"$@"` (99% of cases)**: Expands each positional parameter as its own **separate, intact argument** (`"$1" "$2" ...`), preserving spaces inside arguments.
- **`"$*"` (Joining only)**: Joins all positional parameters into **one single string** separated by the first character of `$IFS`.

::code-wrapper{language="bash"}
```bash
count_args() { printf 'received %d args\n' "$#"; }

set -- "alpha" "beta gamma"
count_args "$@"   # received 2 args: ["alpha", "beta gamma"]
count_args "$*"   # received 1 args: ["alpha beta gamma"]
count_args $@     # ❌ received 3 args: ["alpha", "beta", "gamma"] (split!)
```
::

Keep these core special variables in working memory:
- **`$#`**: Count of positional arguments (`$1`, `$2`, ..., `${10}` — note braces required for `10+`).
- **`$?`**: Exit status (`0`–`255`) of the last foreground command.
- **`$$` vs `$BASHPID`**: `$$` is the PID of the top-level script (even inside subshells!); `$BASHPID` is the real PID of the current subshell.
- **`$!`**: PID of the most recently launched background process (`cmd &`).

## Dynamic Scoping: Global by Default, `local` on the Call Stack

Variables assigned inside a Bash function are **global by default** unless declared `local`. Furthermore, unlike Python or JavaScript's lexical scope, Bash uses **dynamic scoping**: a callee can read (and mutate!) its caller's `local` variables.

::code-wrapper{language="bash"}
```bash
helper() { printf 'helper sees caller token=%s\n' "$token"; }

run_job() {
    local token="job-42"
    helper                 # Prints "job-42" — dynamic scope walks the call stack!
}
run_job
printf 'global token=%s\n' "${token:-unset}"  # "unset" — did not leak globally
```
::

## 💡 Tips & Tricks

- **Performance**: Format strings directly into a variable using `printf -v` instead of `var=$(printf ...)` to avoid forking a subshell:

::code-wrapper{language="bash"}
```bash
printf -v padded_id 'REQ-%05d' 42   # padded_id="REQ-00042" (zero subprocesses)
```
::

- **Safety**: Never parse `ls` (`for f in $(ls *.txt)`)—it breaks on spaces and newlines. Iterate over globs directly (`for f in *.txt`) so each filename stays a single token.
- **Idiom**: Use indirect expansion `${!var_name}` instead of `eval` when looking up a dynamically named variable:

::code-wrapper{language="bash"}
```bash
target_var="HOME"
printf '%s\n' "${!target_var}"      # Safely prints value of $HOME without eval
```
::

- **Clarity**: When appending to an array, always wrap in parentheses `arr+=("item")`. Writing `arr+="item"` without parentheses appends `"item"` onto `arr[0]` as a string!

## ⚠️ Edge Cases & Gotchas

- **`local` Masks Command Substitution Exit Codes**: `local` is itself a builtin command whose own exit status (`0`) overwrites the exit status of `$(...)` on the same line, blinding `set -e`!

::code-wrapper{language="bash"}
```bash
set -e
load_cfg() {
    local data="$(false)"      # ❌ `local` returns 0 — set -e NEVER fires!
    local safe_data
    safe_data="$(false)"       # ✅ Separate declaration from assignment — aborts properly
}
```
::

- **`declare -i` Code Execution Hazard**: In arithmetic context (including `declare -i n`), Bash recursively evaluates variable names! If untrusted input sets `n='x[$(reboot)]'`, arithmetic evaluation executes the command substitution. Validate untrusted integers with `[[ $input =~ ^[0-9]+$ ]]` first.
- **Subshell Variable Amnesia**: Any variable modified inside `( ... )` or on the right side of a pipe `cmd | while read -r x; do count=$((count+1)); done` dies with the subshell. Feed loops via `< <(cmd)` instead.
- **Nameref Circular Collision**: If `fn() { local -n ref=$1; ... }` is called with `fn ref`, `ref` points to itself and triggers a circular name reference warning. Prefix nameref locals with an underscore (`local -n _out_ref=$1`).

## 🔍 Spot the Bug

A developer wrote this helper to delete temporary build files passed as arguments. What goes wrong when someone calls `clean_files "build output.tmp"`?

::code-wrapper{language="bash"}
```bash
clean_files() {
    local targets=$@
    for f in $targets; do
        rm -f -- "$f"
    done
}
```
::

<details>
<summary>Answer</summary>

There are two compounding word-splitting bugs:
1. `local targets=$@` collapses all arguments into a single flat string `"build output.tmp"`, losing argument boundaries immediately.
2. `for f in $targets` splits unquoted `$targets` on whitespace, running `rm -f -- "build"` and `rm -f -- "output.tmp"` (deleting a file or folder named `build`!).

**Fix**: Iterate directly over `"$@"` (or copy into an array `local targets=("$@")` and iterate over `"${targets[@]}"`):

::code-wrapper{language="bash"}
```bash
clean_files() {
    for f in "$@"; do
        rm -f -- "$f"
    done
}
```
::

</details>
