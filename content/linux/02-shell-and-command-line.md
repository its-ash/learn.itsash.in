---
title: "02 — The Shell & Command Line"
description: "Redirection order, pipeline concurrency, exit codes, job control."
section: "Foundations"
tags: ["shell", "command", "line"]
---

# 02 — The Shell & Command Line

The shell (`bash` on most Linux servers) is not just a window where you type program names — it is a live programming engine that parses quotes, expands variables and globs, wires up file descriptors (`0`, `1`, `2`), and spawns concurrent pipelines *before* your target command ever sees a single argument. Most catastrophic Linux bugs happen because someone misunderstood what the shell expanded or redirected before invoking the binary. A pro always pictures the exact argument array and file-descriptor table the shell hands to the kernel.

**Practice goal** · Control quoting, left-to-right descriptor redirection, and pipeline exit codes without silent failures.

## Quick prediction

What exact two lines does this command print, and why?

::code-wrapper{language="bash"}
```bash
printf '<%s>\n' "$HOME" '$HOME'
```
::

<details>
<summary>Check your reasoning</summary>

It prints your expanded home directory on line 1 (e.g. `</home/alice>`) and literal `<$HOME>` on line 2. **Double quotes** allow variable (`$VAR`) and command (`$(cmd)`) expansion while preventing word splitting and globbing; **single quotes** preserve every character literally until the closing `'`.

</details>

## Words, Options, and the `--` End-of-Options Guard

Before running a command, the shell splits unquoted input on whitespace (`$IFS`), expands globs (`*.log`), and passes the resulting array of strings to the program. By POSIX convention, arguments starting with `-` are parsed as flags — which creates a trap when a filename itself begins with `-`.

❌ **Naive**: `rm` thinks `-weird.txt` is a set of `-w -e -i ...` flags and errors out:

::code-wrapper{language="bash"}
```bash
rm -weird.txt
```
::

✅ **Pro**: Pass `--` to tell the command "option parsing is finished; everything after `--` is a positional filename":

::code-wrapper{language="bash"}
```bash
rm -- -weird.txt
grep -- '-v' app.log    # Search for literal "-v" instead of inverting grep!
```
::

## File Descriptors & Redirection Order

Every Linux process starts with three numbered open streams inherited from the shell:

| FD | Name | Default Target | Purpose |
|---|---|---|---|
| `0` | `stdin` | Terminal keyboard / pipe | Input stream |
| `1` | `stdout` | Terminal screen | Normal data output |
| `2` | `stderr` | Terminal screen | Diagnostics and error messages |

Common redirections wire those numbered descriptors to files:

::code-wrapper{language="bash"}
```bash
cmd > out.log            # FD 1 (stdout) → overwrite out.log
cmd >> out.log           # FD 1 (stdout) → append to out.log
cmd 2> err.log           # FD 2 (stderr) → overwrite err.log
cmd > all.log 2>&1       # FD 1 AND FD 2 → all.log (POSIX portable)
cmd &> all.log           # Bash shorthand for > all.log 2>&1
```
::

### ❌ Naive vs ✅ Pro: Left-to-Right Redirection Order

The shell evaluates redirections strictly **left to right**, and `2>&1` means *"point FD 2 at whatever FD 1 points to right now."*

❌ **Naive**: `2>&1` points `stderr` at the terminal *first*, and only afterwards does `>/dev/null` silence `stdout` — so errors still spam your screen!

::code-wrapper{language="bash"}
```bash
tar -czf /tmp/etc.tgz /etc 2>&1 > /dev/null
```
::

✅ **Pro**: Point `stdout` at `/dev/null` first, then clone that target onto `stderr` with `2>&1`:

::code-wrapper{language="bash"}
```bash
tar -czf /tmp/etc.tgz /etc > /dev/null 2>&1
```
::

### Writing to Root-Owned Files (`sudo tee`)

Redirection (`>`) is opened by **your current non-root shell** *before* `sudo` runs.

❌ **Naive**: Fails with `Permission denied` because your unprivileged shell tries to open `/etc/app.conf`:

::code-wrapper{language="bash"}
```bash
sudo echo "port=8080" > /etc/app.conf
```
::

✅ **Pro**: Pipe into `sudo tee`, which opens the file as `root`:

::code-wrapper{language="bash"}
```bash
printf 'port=8080\n' | sudo tee /etc/app.conf > /dev/null
```
::

### Here-Documents (`<<EOF` vs `<<'EOF'`)

Unquoted `<<EOF` expands `$VARS` and `$(cmds)` inside the block; single-quoted `<<'EOF'` writes every `$` literally (essential when generating scripts or nginx configs containing `$uri`):

::code-wrapper{language="bash"}
```bash
cat <<'EOF' > /tmp/nginx-snippet.conf
location /health { return 200 "$hostname ok\n"; }
EOF
```
::

## Concurrent Pipelines & The Hidden Exit-Code Trap

A pipe (`cmd1 | cmd2`) connects `cmd1`'s `stdout` to `cmd2`'s `stdin` via an in-memory kernel buffer, starting **both processes simultaneously**. By default, Bash sets `$?` to the exit code of the **last command only**, silently hiding crashes earlier in the pipe!

❌ **Naive**: `mysqldump` fails with wrong credentials, `gzip` compresses 0 bytes and exits `0`, and your backup script reports success:

::code-wrapper{language="bash"}
```bash
mysqldump prod_db | gzip > backup.sql.gz
echo "Exit status: $?"   # Prints 0 even when mysqldump failed!
```
::

✅ **Pro**: Enable `pipefail` so the pipeline returns the rightmost non-zero exit code (or inspect `${PIPESTATUS[@]}`):

::code-wrapper{language="bash"}
```bash
set -o pipefail
mysqldump prod_db | gzip > backup.sql.gz || echo "Backup failed!" >&2
```
::

## Variables, Environment Inheritance, and `PATH`

A plain assignment `FOO=bar` stays local to the current shell process. Child processes (scripts or binaries you invoke) only inherit variables marked with `export`:

::code-wrapper{language="bash"}
```bash
API_PORT=9000                  # Shell-local only
export API_PORT                # Exported to child processes
API_HOST=127.0.0.1 ./server    # Exported ONLY for this single command invocation
```
::

When you type a command name without a slash (like `ls`), Bash resolves it in strict order: **aliases → shell functions → shell builtins → hashed `$PATH` cache → `$PATH` directories left-to-right**. Use `type -a` to reveal all matches and shadows:

::code-wrapper{language="bash"}
```bash
type -a ls python3   # Shows alias, function, builtin, and every binary on $PATH
hash -r              # Clear Bash's cached binary paths after moving an executable
```
::

## Exit Codes, `$?`, and Background Job Waits

Every process exits with an integer from `0` (success) to `255` (`126` = not executable, `127` = command not found, `128 + N` = killed by signal `N`, so `137` means killed by `SIGKILL` / OOM killer!).

Launch concurrent work with `&`, capture child PIDs via `$!`, and collect individual exit statuses with `wait`:

::code-wrapper{language="bash"}
```bash
task_a & pid_a=$!
task_b & pid_b=$!
wait "$pid_a" || echo "task_a failed ($?)" >&2
wait "$pid_b" || echo "task_b failed ($?)" >&2
```
::

## Essential File Discovery & Streaming Archives

Use `find ... -exec ... +` to pass batches of matched files directly as arguments without breaking on spaces or newlines in filenames:

::code-wrapper{language="bash"}
```bash
find /var/log -type f -name '*.log' -mtime -1 -exec grep -H 'ERROR' {} +
```
::

Stream compressed `tar` archives directly across SSH pipes so you never need double the disk space for a temporary `.tar.gz` file:

::code-wrapper{language="bash"}
```bash
tar -czf - /etc 2>/dev/null | ssh backup-host 'cat > /backups/etc-$(date +%F).tgz'
```
::

## 💡 Tips & Tricks

- **Idiom**: Always watch rotating logs with `tail -F /var/log/app.log` (capital `-F`), not `tail -f`. Lowercase `-f` follows the open file descriptor and goes silent when `logrotate` renames the file; `-F` tracks the filename and reopens the new log automatically.
- **Safety**: Start every Bash automation script with `set -euo pipefail` so unhandled command errors (`-e`), misspelled/unset variables (`-u`), and broken pipeline stages (`pipefail`) halt execution immediately.
- **Performance**: Prefer `find ... -exec cmd {} +` over `-exec cmd {} \;`. Ending with `+` packs thousands of paths into a handful of process invocations (like `xargs`), whereas `\;` spawns a brand-new process per file.
- **Idiom**: Prefer `$(...)` over legacy backticks `` `...` `` for command substitution — `$(...)` nests cleanly without backslash-escaping headaches.
- **Debug**: Trace exact variable and glob expansion on a misbehaving command by running `(set -x; your_command_here)` in a subshell so `-x` turns off automatically afterward.

## ⚠️ Edge Cases & Gotchas

- **Safety**: Never put `.` (the current working directory) inside `$PATH`. If `.` is first in `$PATH` and you `cd /tmp` and run `ls`, an attacker's `/tmp/ls` trojan executes with your privileges.
- **Safety**: `rm -rf $BUILD_DIR/*` becomes `rm -rf /*` if `BUILD_DIR` is unset! Always quote expansions and guard destructive paths with `${BUILD_DIR:?BUILD_DIR is required}/*`, which aborts immediately if unset or empty.
- **Debug**: `$?` is overwritten by *every* command — including `echo` or `[`. If you need to log and check an exit code, save it immediately: `run_job; rc=$?`.
- **Idiom**: `*` does not match dotfiles (like `.env`), while `.*` on older shells can match `..` (parent directory!). Match hidden files safely in Bash with `shopt -s dotglob` or `.[^.]*`.
- **Operations**: Pipelines run in **subshells** — `cat list.txt | while read -r x; do count=$((count+1)); done` leaves `$count` unchanged in the parent shell! Redirect into the loop instead: `while read -r x; do ...; done < list.txt`.

## 🔍 Spot the Bug

An engineer writes a deployment helper to check if a service failed to start, log the error code, and exit with that same code:

::code-wrapper{language="bash"}
```bash
systemctl start myapp
if [ $? -ne 0 ]; then
  echo "ERROR: myapp failed with exit code $?" >&2
  exit $?
fi
```
::

When `systemctl start myapp` fails with exit code `5`, what does the script actually print and what exit code does it return?

<details>
<summary>Answer</summary>

It prints `ERROR: myapp failed with exit code 0` and exits with **`0` (success)**!

`$?` always holds the exit status of the **most recently executed command**:
1. `[ $? -ne 0 ]` evaluates `5 -ne 0` (true), so `[` itself succeeds with exit code `0` — overwriting `$?`!
2. `echo ... $?` prints `0`, and `echo` also exits `0`.
3. `exit $?` exits `0`, hiding the outage from CI/CD.

**Fix**: Capture `$?` into a variable immediately on failure:

::code-wrapper{language="bash"}
```bash
systemctl start myapp || {
  rc=$?
  printf 'ERROR: myapp failed with exit code %d\n' "$rc" >&2
  exit "$rc"
}
```
::

</details>
