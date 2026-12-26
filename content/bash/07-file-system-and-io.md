---
title: "07 — File System, Redirection Internals & Safe I/O Patterns"
description: "File descriptor mechanics (fd 0-9), redirection order semantics, `find -print0` + `read -d ''`, `mktemp` race-free patterns, `flock` locking, atomic writes (temp + `mv`)."
section: "Intermediate"
tags: ["file", "system", "io"]
---

# 07 — File System, Redirection Internals & Safe I/O Patterns

Every I/O bug in shell automation — leaked stderr, corrupted config files, symlink privilege escalation, or deployment scripts exploding on filenames with spaces — comes down to how the Unix kernel manages **file descriptors** and **directory entries**. Under the hood, a pro does not picture `>` or `2>&1` as magic text routing; they picture an indexed pointer table (`fd 0`, `fd 1`, `fd 2`, ...) mutated strictly left-to-right before `execve()`, paired with atomic filesystem syscalls (`O_EXCL` via `mktemp` and `rename()` via `mv`).

**Practice goal** · Route arbitrary file descriptors accurately, process hostile filenames without word-splitting, and write crash-safe files atomically.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
printf '%s' final | wc -l
```
::

<details>
<summary>Check your reasoning</summary>

Prints `0`. `wc -l` counts **newline characters (`\n`)**, not logical records! Because `printf '%s' final` omits a trailing newline, `wc -l` sees zero `\n` bytes. Use `awk 'END {print NR}'` or ensure `read` loops guard against missing final newlines (`while IFS= read -r line || [[ -n $line ]]`).

</details>

## File Descriptors & Left-to-Right Redirection

Every Unix process starts with three open file descriptor slots in its kernel table: **`0` (stdin)**, **`1` (stdout)**, and **`2` (stderr)**. When Bash parses redirections, it copies **where the target FD currently points**, working strictly **left to right**.

**❌ Naive — `stderr` still leaks onto the terminal:**

::code-wrapper{language="bash"}
```bash
./deploy.sh 2>&1 > deploy.log
# 1. `2>&1` points fd 2 at fd 1's CURRENT target (the terminal)
# 2. `> deploy.log` points fd 1 at deploy.log (fd 2 stays on the terminal!)
```
::

**✅ Pro — redirect `stdout` first, then copy `fd 1` into `fd 2` (or use `&>`):**

::code-wrapper{language="bash"}
```bash
./deploy.sh > deploy.log 2>&1    # POSIX: fd 1 → deploy.log, then fd 2 → fd 1 (deploy.log)
./deploy.sh &> deploy.log        # Bash shorthand for > deploy.log 2>&1
```
::

You can also open custom descriptors (`3`–`9` or auto-allocated `{fd}`) with `exec` to keep persistent log streams open without re-opening files on every `echo`:

::code-wrapper{language="bash"}
```bash
exec {log_fd}>> /tmp/audit.log   # Bash 4.1+: kernel picks a free FD >= 10 into $log_fd
printf 'started pid=%d\n' "$$" >&"$log_fd"
exec {log_fd}>&-                 # close the FD cleanly when finished
```
::

Wait — what about pipes? **Bash sets up the `|` pipe before evaluating per-command redirections.** That is why `cmd 2>&1 >/dev/null | grep ERR` pipes *only* `stderr` into `grep`: `fd 1` first points to the pipe, `2>&1` points `stderr` to the pipe, and `>/dev/null` silences `stdout`!

## Heredocs (`<<`) and Herestrings (`<<<`)

Heredocs feed multi-line blocks directly to a command's `stdin`. Leave the delimiter unquoted (`<<EOF`) when you want `$VAR` and `$(cmd)` expanded, or **quote the delimiter (`<<'EOF'`)** when emitting literal scripts, SQL, or nginx configs containing `$`:

::code-wrapper{language="bash"}
```bash
cat <<'EOF' > /tmp/proxy.conf
location / {
    proxy_set_header Host $host;   # literal $host preserved because 'EOF' is quoted!
}
EOF
```
::

For single-line strings, a **herestring (`<<< "$var"`)** feeds `stdin` directly without forking an `echo "$var" | ...` pipeline subshell:

::code-wrapper{language="bash"}
```bash
IFS=':' read -r user _ uid _ <<< "root:x:0:0:System:/root:/bin/sh"
printf 'user=%s uid=%s\n' "$user" "$uid"
```
::

## `find` & Null-Delimited Filename Safety

On Unix/Linux, a legal filename can contain **any byte except `/` and the null byte `\0`** — meaning spaces, tabs, `*`, leading `-`, and even literal `\n` newlines are completely valid inside filenames!

**❌ Naive — splits on spaces, expands globs, and breaks on newlines:**

::code-wrapper{language="bash"}
```bash
for f in $(find . -name '*.log'); do
    gzip "$f"   # "app 2026.log" splits into "app" and "2026.log"!
done
```
::

**✅ Pro — use `find -exec ... +` for batches, or `-print0` + `read -r -d ''` in Bash:**

::code-wrapper{language="bash"}
```bash
# Option 1: Let find batch arguments directly like xargs (fastest, zero shell loop):
find . -type f -name '*.log' -mtime +7 -exec gzip {} +

# Option 2: Null-delimited loop when Bash logic needs variables per file:
while IFS= read -r -d '' file; do
    printf 'Archiving: %s\n' "$file"
done < <(find . -type f -name '*.log' -print0)
```
::

**Why**: `-exec cmd {} \;` forks one process *per file* (slow), whereas `-exec cmd {} +` packs thousands of paths into a single `execve` batch safely. When you need in-shell variables, `-print0` paired with `IFS= read -r -d ''` splits exclusively on `\0` bytes, making every legal Unix filename 100% immune to word-splitting.

### Useful `find` Filters at a Glance

| Filter | Example | Meaning |
| :--- | :--- | :--- |
| **Type & Name** | `-type f \( -name '*.sh' -o -name '*.py' \)` | Regular files matching `.sh` OR `.py` (parentheses must be escaped!) |
| **Time & Size** | `-mmin -60 -size +10M` | Modified within last 60 minutes AND larger than 10 MiB |
| **Prune Dirs** | `-name node_modules -prune -o -type f -print` | Skip descending into `node_modules` entirely (huge speedup) |
| **Safe Delete** | `-type f -name '*.tmp' -delete` | Unlinks directly without spawning `rm` (`-delete` must come **last**!) |

## Permissions, `umask`, and `chmod`

Unix permissions map three scopes (**Owner / Group / Other**) to three bits (**`r=4`, `w=2`, `x=1`**), plus three high-order mode bits (**`4000` setuid, `2000` setgid, `1000` sticky**). Remember that directories require the **execute (`x`) bit** to traverse/`cd` into them, while regular data files should not be executable.

**❌ Naive — `chmod -R 755` marks every text and config file executable:**

::code-wrapper{language="bash"}
```bash
chmod -R 755 ./build_output   # BAD: .json, .css, and .env files become executable!
```
::

**✅ Pro — use uppercase `X` (execute only on directories or already-executable files) and `umask`:**

::code-wrapper{language="bash"}
```bash
chmod -R u=rwX,go=rX ./build_output   # dirs get 755, plain files get 644 automatically!
umask 077                             # new secrets/files created by this script default to 600/700
```
::

## Race-Free Temp Files, Atomic Writes & Locking

Never hardcode predictable paths in `/tmp` like `/tmp/deploy.$$`! Because `/tmp` is world-writable (`1777`), a local attacker can pre-create a symlink `/tmp/deploy.1234 -> ~/.ssh/authorized_keys`, tricking your script into overwriting sensitive files. Always allocate temp paths atomically via **`mktemp`** (`O_CREAT | O_EXCL`):

::code-wrapper{language="bash"}
```bash
tmpfile=$(mktemp)
trap 'rm -f "$tmpfile"' EXIT
```
::

To update a live configuration or state file without risking half-written truncation on power loss or `SIGKILL`, create the temp file **in the same directory** (same filesystem mount) and atomically `mv` it over the target:

::code-wrapper{language="bash"}
```bash
write_atomic() {
    local target=$1 tmp
    tmp=$(mktemp "${target}.tmp.XXXXXX")
    cat > "$tmp" && mv -f "$tmp" "$target"   # POSIX rename() on same mount is atomic!
}
printf 'version=2.4.0\n' | write_atomic ./release.conf
```
::

To prevent two cron jobs from overlapping, acquire an exclusive lock using `flock` on Linux, or an atomic `mkdir` lock on portable POSIX/macOS systems:

::code-wrapper{language="bash"}
```bash
lockdir="${TMPDIR:-/tmp}/backup.lock"
mkdir "$lockdir" 2>/dev/null || { echo "Backup already running" >&2; exit 1; }
trap 'rmdir "$lockdir"' EXIT
```
::

## 💡 Tips & Tricks

- **Safety**: Guard every `rm -rf` variable expansion with `${var:?}` so an unset or empty variable aborts immediately instead of evaluating `rm -rf /` or `rm -rf ""`:
::code-wrapper{language="bash"}
```bash
rm -rf "${BUILD_DIR:?BUILD_DIR must be set}/"*
```
::
- **Operations**: When a server throws `"No space left on device"` even though `df -h` shows 40% free space, check **`df -i`** — millions of tiny cache files can exhaust filesystem **inodes** long before bytes run out!
- **Portability**: `stat` flags diverge wildly between Linux (`stat -c '%s' file`) and macOS (`stat -f '%z' file`). For portable byte size in pure POSIX, use `wc -c < "$file"`.
- **Idiom**: Read a file line-by-line without stripping leading/trailing whitespace, mangling backslashes, or dropping an unterminated final line:
::code-wrapper{language="bash"}
```bash
while IFS= read -r line || [[ -n $line ]]; do
    printf 'row: %s\n' "$line"
done < data.txt
```
::

## ⚠️ Edge Cases & Gotchas

- **Catastrophic Trap (`find -delete` ordering)**: `find` evaluates predicates left-to-right as short-circuit `AND` expressions! Writing `find . -delete -name '*.tmp'` **deletes every single file in `.` first** before `-name '*.tmp'` is ever checked. Always put `-delete` at the very end, and test with `-print` first!
- **Gotcha (Cross-filesystem `mv` is NOT atomic)**: `tmp=$(mktemp)` creates a file in `/tmp` (often a `tmpfs` RAM disk). Moving `/tmp/foo` onto `/var/app/config` crosses mount boundaries, forcing `mv` to fall back to a non-atomic `copy + unlink`. Always pass `"${target}.tmp.XXXXXX"` to `mktemp` so both paths live on the target directory's filesystem!
- **Gotcha (`<<-EOF` strips Tabs ONLY)**: Indented heredocs (`<<-EOF`) only strip leading `\t` tab characters — if your editor converts tabs to spaces, the closing `EOF` won't match and Bash throws `warning: here-document delimited by end-of-file`.
- **Gotcha (Relative symlinks)**: `ln -s ../shared/app.env /srv/releases/v2/app.env` resolves `../shared/app.env` **relative to `/srv/releases/v2/`** (the link's parent directory), *not* relative to your current working directory! Use `ln -sr` (GNU) or absolute paths to avoid dangling links.

## 🔍 Spot the Bug

Why does this log-rotation check silently swallow errors to the terminal while writing nothing useful to `cron.log`?

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail

rotate_logs 2>&1 > /var/log/cron.log
```
::

<details>
<summary>Answer</summary>

Redirections execute **left to right**:
1. `2>&1` duplicates `fd 1`'s *current* destination (cron's stdout / terminal) into `fd 2` (stderr).
2. `> /var/log/cron.log` redirects `fd 1` (stdout) to `/var/log/cron.log`, leaving `fd 2` (stderr) pointing at the old stdout!

**Fix**: Redirect `stdout` to the file *first*, then point `stderr` to `fd 1` (or use Bash's `&>`):

::code-wrapper{language="bash"}
```bash
rotate_logs > /var/log/cron.log 2>&1
```
::

</details>
