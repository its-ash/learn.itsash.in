---
title: "11 — systemd & Services"
description: "Units, drop-ins, `daemon-reload`, timers, resource limits, `journalctl`."
section: "Intermediate"
tags: ["systemd", "services"]
---

# 11 — systemd & Services

As PID 1, `systemd` isn't a shell-script runner — it is a declarative dependency graph and cgroup supervisor that isolates every daemon in its own kernel control group (`cgroup v2`), captures its `stdout`/`stderr`, enforces CPU/RAM ceilings, and restarts crashed processes automatically. Pros never run production apps in `tmux` or `nohup &`, and they customize vendor services cleanly via drop-in overrides without touching package-owned files.

**Practice goal** · Distinguish boot-time enablement (`is-enabled`) from live runtime state (`is-active`).

## Quick prediction

A deployment health check runs only this command and exits `0` ("healthy"), even though `sshd` crashed ten minutes ago. Why?

::code-wrapper{language="bash"}
```bash
systemctl is-enabled ssh.service
```
::

<details>
<summary>Check your reasoning</summary>

`is-enabled` only checks whether a boot symlink exists in `/etc/systemd/system/*.wants/` — it does **not** check if the process is alive right now! Always check `systemctl is-active --quiet ssh.service` for live runtime health.

</details>

## Managing Service Lifecycle (`systemctl`)

Operate services without unnecessary downtime and inspect effective merged configuration before restarting:

::code-wrapper{language="bash"}
```bash
sudo systemctl enable --now nginx        # enable at boot AND start immediately
sudo systemctl reload-or-restart nginx   # zero-downtime reload if supported, else restart
systemctl list-units --state=failed      # instant triage: every crashed unit on the host
systemctl cat nginx                      # print base unit + all active drop-in overrides!
```
::

| Action | What PID 1 Actually Does |
|---|---|
| `disable` | Removes boot symlinks, **does not stop** currently running process (add `--now` to stop too) |
| `stop` | Sends `SIGTERM` to unit cgroup, waits `TimeoutStopSec=`, then `SIGKILL`s stragglers |
| `mask` | Symlinks unit in `/etc/systemd/system/` to `/dev/null` — blocks manual, dependency, and socket starts! |

## Writing a Production Unit File

Place custom units in `/etc/systemd/system/` (admin-owned, overrides `/usr/lib/systemd/system/`). Run your app in the **foreground** (`Type=simple` or `Type=exec`), under an unprivileged user, with cgroup resource caps and basic filesystem sandboxing:

::code-wrapper{language="ini"}
```ini
[Unit]
Description=Order API Service
After=network-online.target
Wants=network-online.target

[Service]
Type=exec
User=appuser
WorkingDirectory=/opt/myapp
EnvironmentFile=/etc/myapp/myapp.env
ExecStart=/usr/bin/node /opt/myapp/server.js
Restart=on-failure
RestartSec=3s
MemoryMax=512M
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
```
::

Load the new file into PID 1's memory cache and start it:

::code-wrapper{language="bash"}
```bash
sudo systemd-analyze verify /etc/systemd/system/myapp.service
sudo systemctl daemon-reload && sudo systemctl enable --now myapp.service
```
::

### Ordering (`After=`) vs Dependency (`Wants=` / `Requires=`)

`systemd` decouples **whether** two units start together from **which starts first**:
- **`After=postgresql.service`**: Pure ordering — *if* both start in the same transaction, wait for Postgres first. By itself, starting `myapp` will **not** start Postgres!
- **`Wants=postgresql.service`**: Soft dependency (recommended) — starting `myapp` pulls in Postgres, and `myapp` survives if Postgres restarts independently.
- **`Requires=postgresql.service`**: Hard coupling — if Postgres is restarted or stops, `systemd` **stops `myapp` too**! Pair `Wants=` + `After=` unless hard teardown is truly desired.

| `Type=` | When `systemd` Considers the Service "Started" |
|---|---|
| `simple` (default) | Immediately upon `fork()` — even before `execve()` checks if the binary path exists! |
| `exec` (recommended) | After `execve()` succeeds on `ExecStart=` (catches missing binaries/bad permissions immediately) |
| `notify` | When daemon explicitly signals readiness via `sd_notify("READY=1")` |
| `oneshot` | After `ExecStart=` exits `0` (used for setup tasks and `.timer`-triggered jobs) |

## Drop-In Overrides & The `daemon-reload` Trap

Never edit `/usr/lib/systemd/system/nginx.service` — `apt` or `dnf` will overwrite your changes on the next security update! Run `sudo systemctl edit <unit>`, which creates `/etc/systemd/system/<unit>.service.d/override.conf` and reloads `systemd` automatically on save.

### ❌ Naive vs ✅ Pro: Overriding `ExecStart=` in a Drop-In

Additive directives (`ExecStart=`, `Environment=`) **append** to the base unit's list rather than replacing it. Because non-`oneshot` services allow only **one** `ExecStart=`, adding a second line without clearing first breaks the unit:

::code-wrapper{language="ini"}
```ini
# ❌ NAIVE: appends a second ExecStart → "Service has more than one ExecStart= setting"!
[Service]
ExecStart=/usr/sbin/nginx -g 'daemon off;' -c /etc/nginx/custom.conf
```
::

::code-wrapper{language="ini"}
```ini
# ✅ PRO: an empty ExecStart= resets the list FIRST, then sets the replacement command
[Service]
ExecStart=
ExecStart=/usr/sbin/nginx -g 'daemon off;' -c /etc/nginx/custom.conf
```
::

If you create or edit `.service` or `override.conf` files directly with `vim`/`tee`/Ansible instead of `systemctl edit`, PID 1 keeps running its **cached in-memory definition** until you run `sudo systemctl daemon-reload`!

## `systemd` Timers — Production `cron` Replacement

Timers pair a schedule unit (`backup.timer`) with a `Type=oneshot` execution unit (`backup.service`), giving every scheduled job automatic `journalctl` capture, cgroup memory limits, overlap prevention (won't double-spawn if the previous run is still active!), and manual testing via `sudo systemctl start backup.service`:

::code-wrapper{language="ini"}
```ini
# /etc/systemd/system/backup.timer
[Unit]
Description=Nightly Database Backup Timer

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true
RandomizedDelaySec=5m

[Install]
WantedBy=timers.target
```
::

Test `OnCalendar` expressions before deploying and enable **the `.timer` unit** (not `.service`!):

::code-wrapper{language="bash"}
```bash
systemd-analyze calendar "*-*-* 02:30:00"
sudo systemctl daemon-reload && sudo systemctl enable --now backup.timer
systemctl list-timers --all
```
::

## 💡 Tips & Tricks

- **Idiom**: Prefer `After=network-online.target` + `Wants=network-online.target` over `After=network.target` if your daemon crashes when binding a specific interface IP at boot (`network.target` only means the network stack initialized, not that an IP lease is up!).
- **Safety**: Add `MemoryHigh=400M` (throttles reclaim smoothly) alongside `MemoryMax=512M` (hard cgroup OOM boundary) so one leaky service gets contained before invoking the host-wide OOM killer.
- **Safety**: Harden daemons with zero code changes using built-in sandboxing directives (`ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `NoNewPrivileges=true`) and score posture via `systemd-analyze security myapp.service`.
- **Debug**: Run `systemd-analyze blame` and `systemd-analyze critical-chain` to pinpoint the exact unit stalling server boot time.

## ⚠️ Edge Cases & Gotchas

- **No shell features in `ExecStart=`!**: `systemd` does **not** execute `ExecStart=` through `/bin/sh` — pipes (`|`), redirects (`>`), `&&`, and `$VAR` shell expansion inside `~` or globs (`*.conf`) are passed as literal string arguments to the binary! Wrap deliberate shell pipelines explicitly in `/bin/bash -c '...'` or use `StandardOutput=append:/path`.
- **Start-limit crash loops (`start-limit-hit`)**: Even with `Restart=always`, if a service crashes more than `StartLimitBurst=5` times within `StartLimitIntervalSec=10s`, `systemd` gives up permanently! Set `RestartSec=3s` so transient DB reconnect retries don't burn all 5 attempts in 50 milliseconds, and clear a tripped limit with `sudo systemctl reset-failed myapp`.
- **Orphan child processes killed on stop**: By default (`KillMode=control-group`), stopping a service kills **every child process** inside its cgroup — so never spawn background updaters or detached workers from inside a service expecting them to outlive a restart!
- **Relative binary paths rejected**: `ExecStart=node server.js` fails validation — `ExecStart=` requires an **absolute executable path** (`/usr/bin/node`).
- **`systemctl --user` dies on SSH logout**: User-level units terminate when the user's last login session closes unless you enable lingering: `sudo loginctl enable-linger alice`.

## 🔍 Spot the Bug

A developer writes a service unit that starts cleanly when run in bash, yet fails immediately under `systemd` with unexpected arguments passed to `python3`:

::code-wrapper{language="ini"}
```ini
[Service]
Type=exec
WorkingDirectory=/opt/worker
ExecStart=/usr/bin/python3 worker.py --threads 4 >> /var/log/worker.log 2>&1
```
::

Why did `python3` receive literal `">>"`, `"/var/log/worker.log"`, and `"2>&1"` in `sys.argv` instead of writing a log file?

<details>
<summary>Answer</summary>

`systemd` executes `ExecStart=` directly via `execve()` **without invoking a shell**, so shell redirection operators (`>>`, `2>&1`, `|`, `&&`) are treated as plain command-line arguments to `/usr/bin/python3`!

Remove the shell redirects — `systemd` already captures `stdout` and `stderr` into `journald` (`journalctl -u worker -f`), or use `StandardOutput=` / `StandardError=` if a flat file is strictly required:

::code-wrapper{language="ini"}
```ini
[Service]
Type=exec
WorkingDirectory=/opt/worker
ExecStart=/usr/bin/python3 worker.py --threads 4
```
::

</details>
