---
title: "08 — Process Management, Signal Handling & Parallel Execution"
description: "`$!`/`wait` mechanics, `wait -n` job pools, signal dispatch table, `trap` for graceful shutdown, `timeout` enforcement, `xargs -P` parallelism, `nohup`/`disown`/`setsid`."
section: "Intermediate"
tags: ["processes", "signals"]
---

# 08 — Process Management, Signal Handling & Parallel Execution

Bash's true superpower is orchestrating concurrent OS processes — fanning out parallel builds, enforcing hard execution timeouts, supervising child workers, and forwarding shutdown signals cleanly inside containers. Under the hood, every `&`, `$(...)`, and pipeline spawns real kernel processes via `fork()`, tracked in the parent shell's job table until reaped by `wait`. A pro never fires background tasks blindly; they track every child PID (`$!`), bound concurrency with `wait -n` or `xargs -P`, and respect the `SIGTERM`-before-`SIGKILL` contract so workers never leave corrupted state behind.

**Practice goal** · Run bounded parallel worker pools, capture every individual child's exit code, and forward signals cleanly during shutdown.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
(exit 42) & pid=$!; wait "$pid"; echo "$?"
```
::

<details>
<summary>Check your reasoning</summary>

Prints `42`. Launching a background job with `&` sets `$?` to `0` immediately (meaning the fork succeeded), while `$!` stores the child's PID. Calling `wait "$pid"` blocks until that specific child finishes and returns **the child's actual exit status (`42`)**.

</details>

## Background Jobs, `$!`, and The Bare `wait` Trap

Appending `&` runs a command asynchronously in the background and immediately sets **`$!`** to its PID. Capture `$!` on the very next statement before another background job overwrites it.

A classic production bug is running several background jobs followed by a bare **`wait`** (with no arguments): **bare `wait` always exits `0`**, silently hiding every crashed background worker!

**❌ Naive — bare `wait` returns `0` even if every worker failed:**

::code-wrapper{language="bash"}
```bash
./migrate_shard_1.sh &
./migrate_shard_2.sh &
wait
echo "Exit code: $?"   # ALWAYS prints 0! Failed migrations go completely unnoticed!
```
::

**✅ Pro — collect every PID in an array and `wait` on each individually:**

::code-wrapper{language="bash"}
```bash
pids=()
for shard in 1 2 3; do
    ./migrate_shard.sh "$shard" &
    pids+=("$!")
done

failed=0
for pid in "${pids[@]}"; do
    wait "$pid" || ((failed++))
done
(( failed == 0 )) || { printf '%d shards failed!\n' "$failed" >&2; exit 1; }
```
::

### Bounded Worker Pools with `wait -n` (Bash 4.3+)

Spawning 1,000 `curl` jobs in a `for` loop with `&` fork-bombs your machine. Use **`wait -n`** (wait for *any single* background job to finish and return its exit status) to maintain a fixed-size concurrency pool:

::code-wrapper{language="bash"}
```bash
max_jobs=4 running=0
for url in "${urls[@]}"; do
    curl -fsSLO "$url" &
    (( ++running >= max_jobs )) && { wait -n || exit 1; ((running--)); }
done
while (( running-- > 0 )); do wait -n || exit 1; done
```
::

## Signals: The Kernel Dispatch Model

Signals are asynchronous software interrupts delivered to a process by the kernel, terminal driver, or `kill`. Know the crucial difference between polite termination and uncatchable execution stops:

| Signal | Num | Default Action | Trappable? | Operational Meaning |
| :--- | :---: | :--- | :---: | :--- |
| **`SIGHUP`** | `1` | Terminate | Yes | Controlling terminal closed; daemon convention for "reload config" |
| **`SIGINT`** | `2` | Terminate | Yes | Interactive interrupt (`Ctrl-C` from terminal) |
| **`SIGTERM`** | `15` | Terminate | Yes | **Default `kill $pid`** — polite shutdown request (flush & clean up!) |
| **`SIGKILL`** | `9` | Terminate | **NO** | Immediate kernel teardown — skips all `trap` handlers, leaves locks/tempfiles! |
| **`SIGSTOP`** | `19` | Pause | **NO** | Freeze process scheduling (`SIGCONT` / `18` resumes; `Ctrl-Z` sends catchable `SIGTSTP`) |
| *(Probe)* | `0` | None | N/A | `kill -0 "$pid"` sends **no signal** — exits `0` if process is alive and permitted! |

## Graceful Wrapper Pattern: Forwarding `SIGTERM`

Inside Docker/Kubernetes or systemd, `PID 1` receives `SIGTERM` on stop and gets a ~10s grace period before `SIGKILL`. Notice an unobvious Bash behavior: **while Bash is blocked in the foreground running a child command, it defers running `trap` handlers until that foreground command finishes!**

To make a wrapper script react *immediately* to `SIGTERM` and forward it to a long-running child server, run the child in the background (`&`) and `wait "$child_pid"`:

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail
server_pid=""

shutdown() {
    if [[ -n $server_pid ]] && kill -0 "$server_pid" 2>/dev/null; then
        kill -TERM "$server_pid" 2>/dev/null || true
        wait "$server_pid" 2>/dev/null || true
    fi
}
trap shutdown INT TERM EXIT

./my_server --port 8080 &
server_pid=$!
wait "$server_pid"   # interruptible immediately when INT or TERM arrives!
```
::

## `xargs -P` & `timeout`: Safe Parallelism & Deadlines

When fanning out an independent command over a file or URL stream, `find -print0 | xargs -0 -P` handles worker pooling and exit-code aggregation automatically without manual PID arrays:

::code-wrapper{language="bash"}
```bash
# Compress .log files across 4 CPU cores safely (-0 handles spaces/newlines, -r skips if empty):
find /var/log/app -name '*.log' -print0 | xargs -0 -r -P4 -n10 gzip
```
::

Never let network or stuck subprocesses hang an automation pipeline forever. Wrap external calls in **`timeout`**, using `-k` to escalate from `SIGTERM` to `SIGKILL` if the process ignores polite shutdown:

::code-wrapper{language="bash"}
```bash
# Send SIGTERM at 10s; if still hung 3s later, send SIGKILL:
if ! timeout -k 3s 10s curl -fsS https://api.example.com/health; then
    rc=$?
    (( rc == 124 )) && echo "Healthcheck timed out after 10s!" >&2
fi
```
::

## Detaching Processes & Process Inspection

Background jobs (`cmd &`) in an interactive session still belong to your terminal's session and receive `SIGHUP` when SSH disconnects. Choose the right detachment level:

- **One-off survival**: `nohup ./job.sh > /tmp/job.log 2>&1 < /dev/null & disown` ignores `SIGHUP`, detaches standard streams from the SSH pseudo-TTY (so SSH doesn't hang on exit!), and removes the job from the shell table.
- **New session (`setsid`)**: `setsid ./job.sh > /tmp/job.log 2>&1 < /dev/null &` detaches from the controlling terminal completely.
- **Production daemons**: Always prefer **`systemd`** (Linux) or **`launchd` / PM2** for real services so crashes auto-restart and logs rotate cleanly.

When inspecting or signalling processes by name, avoid `ps aux | grep foo` (which matches its own `grep` process!) — use **`pgrep`** and **`pkill`** instead:

::code-wrapper{language="bash"}
```bash
pgrep -af 'worker\.py'          # list PID + full command line (never matches pgrep itself!)
pkill -TERM -f 'worker\.py'     # politely terminate matching processes
```
::

## 💡 Tips & Tricks

- **Operations**: When a killed child hits a signal, Bash reports its exit status as **`128 + signal_number`** (`130` = `SIGINT`/Ctrl-C, `137` = `SIGKILL`/OOM killer, `143` = `SIGTERM`). Seeing `exit 137` in CI logs almost always means the container OOM-killed your process!
- **Idiom**: Poll until a process exits cleanly before escalating to `SIGKILL`:
::code-wrapper{language="bash"}
```bash
kill -TERM "$pid" 2>/dev/null || true
for _ in {1..10}; do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
kill -0 "$pid" 2>/dev/null && kill -KILL "$pid"
```
::
- **Performance**: Drive a persistent interactive tool (like `sqlite3` or `bc`) over bidirectional pipes without respawning it per query using Bash 4+ **`coproc`**:
::code-wrapper{language="bash"}
```bash
coproc CALC { bc -l; }
printf 'scale=4; 22/7\n' >&"${CALC[1]}"
read -r pi <&"${CALC[0]}"
```
::

## ⚠️ Edge Cases & Gotchas

- **Trap (`wait` cannot wait on grandchildren or sibling subshells)**: You can only `wait` on direct child processes forked by the *current* shell. `( ./job.sh & ); wait` returns immediately because the subshell exited and reparented `job.sh` to PID 1!
- **Portability (`xargs -r` on macOS)**: GNU `xargs` runs the command **once with empty arguments** even if `stdin` is completely empty unless you pass `-r` (`--no-run-if-empty`). BSD/macOS `xargs` defaults to not running on empty input (and modern macOS accepts `-r` as a no-op).
- **Gotcha (SSH hangs on `nohup cmd &`)**: OpenSSH waits for all processes holding the remote TTY's `stdin`/`stdout`/`stderr` FDs open before closing the connection. Redirect **all three** (`> out.log 2>&1 < /dev/null`) so `exit` disconnects immediately.
- **Gotcha (PID reuse races)**: After `wait "$pid"` reaps a child, the OS kernel is free to recycle that integer PID for an unrelated process. Never send `kill` signals to a PID after you have already `wait`ed on it!

## 🔍 Spot the Bug

Why does pressing `Ctrl-C` (or `docker stop` sending `SIGTERM`) wait a full **60 seconds** before running `cleanup`, instead of shutting down immediately?

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
trap 'echo "Shutting down now!"; exit 0' INT TERM

sleep 60   # simulating a blocking foreground worker
```
::

<details>
<summary>Answer</summary>

When Bash runs an external foreground command (`sleep 60`), **Bash suspends trap execution until the foreground process exits!** In non-interactive scripts (like Docker entrypoints receiving `SIGTERM` on PID 1), `sleep 60` does not automatically receive the `SIGTERM` sent to the Bash wrapper, so Bash sits blocked for the full 60 seconds before running the `TERM` trap.

**Fix**: Either replace the wrapper process completely with **`exec ./worker`** (so the worker *becomes* PID 1 and receives signals directly), or background the command and `wait "$!"` so Bash can interrupt `wait` immediately when a trapped signal arrives:

::code-wrapper{language="bash"}
```bash
sleep 60 &
child=$!
trap 'kill -TERM "$child" 2>/dev/null; exit 0' INT TERM
wait "$child"
```
::

</details>
