---
title: "09 — Array Internals, Associative Maps & Data Structure Patterns"
description: "Indexed vs associative internals, `[@]` vs `[*]` word semantics, sparse arrays, `mapfile -d ''` for null-delimited I/O, nameref array passing, CSV processing."
section: "Intermediate"
tags: ["arrays"]
---

# 09 — Array Internals, Associative Maps & Data Structure Patterns

Arrays are the single most important weapon for writing safe Bash: whenever you build dynamic CLI flags or file lists inside a plain string (`cmd="curl -H 'Auth: Bearer x'"`), word-splitting and quote-stripping eventually break or introduce command injection. Under the hood, Bash indexed arrays are **sparse integer-keyed lists** (not contiguous C blocks!) and Bash 4+ associative arrays (`declare -A`) are **hash tables** — letting you preserve exact argument boundaries (`"${args[@]}"`) and build $O(1)$ lookup maps in memory without spawning external tools.

**Practice goal** · Build dynamic command arguments, sparse lists, and key-value maps safely without losing whitespace or dropping empty elements.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
ids=([5]=42); echo "${#ids[@]} : ${ids[0]:-empty}"
```
::

<details>
<summary>Check your reasoning</summary>

Prints `1 : empty`. Bash indexed arrays are **sparse**: assigning index `5` allocates only that single element (`${#ids[@]}` counts *assigned* elements, not `max_index + 1`), leaving indices `0`–`4` completely unset.

</details>

## Indexed Arrays & Sparse Indices

Create indexed arrays with `arr=(...)`, append new items with **`arr+=(...)`** (parentheses are mandatory!), and inspect values, length, or active indices:

::code-wrapper{language="bash"}
```bash
hosts=("web-01" "web 02" "db-01")
hosts+=("cache-01")               # append element(s)

printf 'count=%d last=%s\n' "${#hosts[@]}" "${hosts[-1]}"  # count=4 last=cache-01 (Bash 4.3+)
unset 'hosts[1]'                  # deletes "web 02" — leaves a GAP at index 1!
printf 'keys: %s\n' "${!hosts[*]}"  # keys: 0 2 3 (NOT 0 1 2!)
```
::

Because `unset 'arr[i]'` leaves a hole in the indices, looping from `0` to `${#arr[@]} - 1` skips the last element and reads an empty slot! Iterate over values (`"${arr[@]}"`), iterate over actual keys (`"${!arr[@]}"`), or compact/reindex the array with `arr=("${arr[@]}")`.

## `"${arr[@]}"` vs `"${arr[*]}"`: The Golden Rule

How you expand an array determines whether spaces inside elements survive or shatter:

| Expression | Resulting Words (`arr=("a" "b c")`) | When to Use |
| :--- | :--- | :--- |
| **`"${arr[@]}"`** | **`2` words**: `"a"`, `"b c"` | **99% of the time** — iterating, passing args, copying arrays |
| **`"${arr[*]}"`** | **`1` word**: `"a b c"` (joined by 1st char of `IFS`) | Joining an array into a single delimited string |
| `${arr[@]}` / `${arr[*]}` | **`3` words**: `"a"`, `"b"`, `"c"` (+ globbing!) | **Never** — shatters spaces and expands `*` wildcards |
| `"$arr"` | **`1` word**: `"a"` (shorthand for `"${arr[0]}"`!) | **Never** — silently ignores elements `1..N`! |

Use an indexed array whenever constructing optional CLI flags conditionally:

**❌ Naive — storing flags in a string breaks quoted arguments:**

::code-wrapper{language="bash"}
```bash
flags="--header 'X-Env: staging prod'"
curl $flags https://example.com   # splits 'staging and prod' into bogus URLs!
```
::

**✅ Pro — store flags as discrete array elements and expand `"${flags[@]}"`:**

::code-wrapper{language="bash"}
```bash
flags=(--silent --show-error)
[[ -n ${ENV_NAME:-} ]] && flags+=(--header "X-Env: $ENV_NAME")
curl "${flags[@]}" https://example.com   # every token arrives intact!
```
::

## Associative Arrays (`declare -A`, Bash 4+)

Associative arrays map arbitrary string keys to string values in $O(1)$ hash-table time. You **must** declare them explicitly with `declare -A` (or `local -A` inside a function); otherwise Bash treats string subscripts as arithmetic expressions evaluating to `0` (`map[host]` overwrites `map[0]`!)!

::code-wrapper{language="bash"}
```bash
declare -A port_of=([http]=80 [https]=443 [postgres]=5432)
port_of[redis]=6379

if [[ -v port_of[https] ]]; then   # -v (Bash 4.2+) checks key existence, even if value is ""
    printf 'HTTPS runs on %s\n' "${port_of[https]}"
fi
```
::

Hash table key order (`"${!port_of[@]}"`) is **unordered**. A classic pro pattern uses an associative array as a `seen` set to deduplicate an indexed array in $O(N)$ while preserving original order:

::code-wrapper{language="bash"}
```bash
dedup() {
    local -n _items=$1
    local -A seen=()
    local out=() item
    for item in "${_items[@]}"; do
        [[ -v seen[$item] ]] || { seen[$item]=1; out+=("$item"); }
    done
    _items=("${out[@]}")
}
```
::

## Bulk Loading (`mapfile`), Splitting & Slicing

Avoid manual `while read` loops when loading whole streams into an array. **`mapfile`** (alias `readarray`, Bash 4+) slurps lines directly in C, and `mapfile -d ''` (Bash 4.4+) safely reads null-delimited filenames from `find -print0`:

::code-wrapper{language="bash"}
```bash
mapfile -t lines < config.txt                             # -t strips trailing \n
mapfile -d '' -t scripts < <(find . -name '*.sh' -print0) # 100% safe for ANY filename!
```
::

To split a delimited string into an array without spawning `tr` or `awk`, scope `IFS` to `read -ra` (`-a` populates an array). Be careful: `<<<` appends a trailing newline, so add `\n` to `IFS` or use `-d ''` if the last field shouldn't swallow anything unexpected:

::code-wrapper{language="bash"}
```bash
IFS=',' read -ra tags <<< "api,auth,edge"
printf 'first=%s count=%d\n' "${tags[0]}" "${#tags[@]}"   # first=api count=3
```
::

To join an array with a single-character delimiter, temporarily override `IFS` inside a subshell or local function with `"${arr[*]}"`, and slice ranges with `${arr[@]:offset:length}`:

::code-wrapper{language="bash"}
```bash
join_char() { local IFS=$1; shift; printf '%s\n' "$*"; }
nums=(10 20 30 40 50)
join_char ',' "${nums[@]:1:3}"     # 20,30,40 (3 items starting at index 1)
printf '%s\n' "${nums[@]: -2}"     # 40 50 (SPACE before -2 is mandatory!)
```
::

## Structured Key-Value Config Parser

Combine `IFS='=' read`, parameter expansion trimming, and an associative nameref to parse `.ini`/`.env`-style key-value files cleanly in pure Bash:

::code-wrapper{language="bash"}
```bash
load_kv() {
    local file=$1 key val
    local -n _cfg=$2
    while IFS='=' read -r key val || [[ -n $key ]]; do
        [[ $key =~ ^[[:space:]]*(#|$) ]] && continue
        _cfg["${key//[[:space:]]/}"]="${val#"${val%%[![:space:]]*}"}"
    done < "$file"
}
```
::

## 💡 Tips & Tricks

- **Safety**: Quote subscripts inside `unset` (`unset 'map[$key]'` or `unset "arr[$i]"`)! Without quotes, `unset arr[1]` triggers shell globbing if your current directory happens to contain a file named `arr1`!
- **Portability**: macOS still ships `/bin/bash` **3.2** (from 2007, GPLv2), which lacks `declare -A`, `mapfile`, `local -n`, and negative indices `arr[-1]`. Always use `#!/usr/bin/env bash` with Homebrew Bash 5+, or stick to indexed arrays (`${arr[@]: -1}`) if targeting stock macOS `/bin/bash`.
- **Idiom**: Copy an array cleanly while dropping unset gaps: `copy=("${orig[@]}")`. To preserve sparse indices during a copy, loop over `"${!orig[@]}"` instead.

## ⚠️ Edge Cases & Gotchas

- **Trap (`arr+="c"` vs `arr+=("c")`)**: Forgetting parentheses in `arr+="c"` **concatenates `"c"` onto element `0`** (`arr[0]="${arr[0]}c"`) instead of appending a new array element! Always write `arr+=("c")`.
- **Trap (`${arr[@]:-2}` vs `${arr[@]: -2}`)**: Without a space after `:`, `${arr[@]:-2}` means *"if `arr` is empty/unset, return default string `2`"*. To slice the last 2 elements, write **`${arr[@]: -2}`** (with a space) or `${arr[@]:0-2}`.
- **Trap (Subshell pipeline loss)**: `cat list.txt | mapfile -t items` runs `mapfile` inside a pipeline **subshell**, leaving `items` completely empty on the next line! Use file redirection (`< list.txt`) or process substitution (`< <(cmd)`).
- **Gotcha (Empty associative key crash)**: In Bash, `map[""]="val"` throws **`bad array subscript`** — associative arrays cannot store an empty string `""` as a key! Validate `[[ -n $key ]]` before indexing `map["$key"]`.
- **Gotcha (Empty array under `set -u` on Bash < 4.4)**: On older Bash (including macOS `/bin/bash` 3.2), expanding an empty array `"${empty[@]}"` under `set -u` crashes with `unbound variable`. Guard legacy scripts with `${empty[@]+"${empty[@]}"}`.

## 🔍 Spot the Bug

What does this snippet actually print, and why are there two bugs hiding in three lines?

::code-wrapper{language="bash"}
```bash
flags=("--retry" "3")
flags+="--silent"
printf '[%s]\n' "$flags"
```
::

<details>
<summary>Answer</summary>

It prints **`[--retry--silent]`** (a single mangled string, and `"3"` disappears)!
1. **Bug 1**: `flags+="--silent"` (missing parentheses) performs string concatenation on `flags[0]`, turning `"--retry"` into `"--retry--silent"`. It must be `flags+=("--silent")`.
2. **Bug 2**: `"$flags"` without `[@]` is shorthand for `"${flags[0]}"` — silently ignoring every element after index `0`! It must be `"${flags[@]}"`.

**Fix**:

::code-wrapper{language="bash"}
```bash
flags=("--retry" "3")
flags+=("--silent")
printf '[%s]\n' "${flags[@]}"
```
::

</details>
