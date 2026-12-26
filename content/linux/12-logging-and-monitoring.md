---
title: "12 — Logging & Monitoring"
description: "journald persistence, `logrotate`, `sar`, `atop`, `dmesg`."
section: "Advanced"
tags: ["logging", "monitoring"]
---

# 12 — Logging & Monitoring

During a 3 AM outage, two kinds of telemetry separate root-cause clarity from blind rebooting: **structured event logs** (`systemd-journald`, kernel ring buffer, `/var/log`) telling you *what threw an error*, and **historical resource counters** (`vmstat`, `iostat`, `sar`, `atop`) telling you *which hardware resource saturated before the crash*. Pros configure persistent journals, size caps, safe log rotation, and historical collection *before* an incident ever happens — because telemetry enabled after a reboot cannot reconstruct the past.

**Practice goal** · Query previous-boot logs and verify whether `journald` actually persists across reboots.

## Quick prediction

A production VM mysteriously rebooted overnight. You SSH in and run this command to see what crashed right before the reboot — what surprise might await you?

::code-wrapper{language="bash"}
```bash
journalctl -b -1 -p err -n 20
```
::

<details>
<summary>Check your reasoning</summary>

`-b -1` queries the **previous boot**. However, if `/var/log/journal` does not exist and `Storage=auto` is left at its default on minimal cloud/distro images, `journald` stores logs purely in volatile RAM (`/run/log/journal`) — returning `Specifying boot ID or boot offset has no effect, no persistent journal was found` and wiping all pre-crash evidence!

</details>

## `journald` & `journalctl` Forensics

`systemd-journald` indexes every log line with tamper-evident binary metadata (`_PID`, `_UID`, `_SYSTEMD_UNIT`, `_BOOT_ID`, syslog priority `0..7`), letting you slice gigabytes of logs in milliseconds without slow text regexes:

::code-wrapper{language="bash"}
```bash
journalctl -u nginx -f                           # live stream for one unit
journalctl -b -p err..emerg                      # current boot, error (3) through emerg (0)
journalctl -u myapp --since "20 min ago" -o json # structured JSON for jq / log shippers
journalctl -k --since "1 hour ago"               # kernel messages only (persistent dmesg!)
```
::

### ❌ Naive vs ✅ Pro: Persistent & Bounded Journals

Left unconfigured, a host either **loses logs on reboot** (volatile `/run/log/journal`) or **fills the root disk** over months of chatter. Fix both explicitly with a drop-in config:

::code-wrapper{language="ini"}
```ini
# /etc/systemd/journald.conf.d/99-production.conf
[Journal]
Storage=persistent
SystemMaxUse=1G
SystemKeepFree=2G
MaxRetentionSec=14day
```
::

Apply immediately and reclaim excess disk space on the spot if `/var/log/journal` is already bloated:

::code-wrapper{language="bash"}
```bash
sudo systemctl restart systemd-journald
sudo journalctl --disk-usage
sudo journalctl --vacuum-size=500M
```
::

## Traditional `/var/log`, Distro Differences & Binary Login Logs

Many apps (`nginx`, `postgresql`) and `rsyslog` write plain files under `/var/log`, while Linux tracks login sessions in binary accounting files:

| Purpose | Debian / Ubuntu Path | RHEL / Rocky Path | Portable Query Tool |
|---|---|---|---|
| General system log | `/var/log/syslog` | `/var/log/messages` | `journalctl` |
| Auth / `sudo` / SSH | `/var/log/auth.log` | `/var/log/secure` | `journalctl -u ssh -t sudo` |
| Successful logins & reboots | `/var/log/wtmp` (binary) | `/var/log/wtmp` (binary) | `last -a -n 15` / `last reboot` |
| Failed brute-force logins | `/var/log/btmp` (binary) | `/var/log/btmp` (binary) | `sudo lastb -a -n 15` |

Never `cat` `/var/log/wtmp` or `btmp` (they corrupt your terminal with raw binary structs) — always read them via `last` and `lastb`.

## `logrotate` — Preventing Disk Full Without Losing Lines

`logrotate` runs daily via `logrotate.timer` to rotate, compress, and prune plain-text log files under `/etc/logrotate.d/*`.

### ❌ Naive vs ✅ Pro: `copytruncate` Drops Log Lines Under Load

When an app holds `/var/log/myapp/access.log` open, beginners reach for `copytruncate` — which copies the 2 GB file and then truncates the original in place. **Every log line written during the multi-second copy window is permanently wiped!**

::code-wrapper{language="bash"}
```bash
# /etc/logrotate.d/myapp — ✅ PRO: atomic rename + create + signal daemon to reopen fd
/var/log/myapp/*.log {
    daily
    rotate 14
    missingok
    notifempty
    compress
    delaycompress
    create 0640 appuser adm
    sharedscripts
    postrotate
        systemctl kill -s USR1 myapp.service >/dev/null 2>&1 || true
    endscript
}
```
::

Always dry-run new rules (`-d`) before forcing a real rotation:

::code-wrapper{language="bash"}
```bash
sudo logrotate -d /etc/logrotate.d/myapp
```
::

## Kernel Ring Buffer (`dmesg`)

Hardware errors, filesystem corruption, TCP SYN flood cookies, segfaults, and **OOM kills** appear in the kernel ring buffer even when userspace logging daemons freeze:

::code-wrapper{language="bash"}
```bash
sudo dmesg -T --level=err,crit,alert,emerg
sudo dmesg -T | grep -iE 'oom|killed process|i/o error|ext4-fs error|segfault'
```
::

> Watch out: `dmesg -T` human timestamps are calculated from current uptime and **drift slightly if the system suspended or adjusted NTP** — cross-check exact wall-clock incident timestamps with `journalctl -k`.

## The 60-Second Live Triage (`vmstat` & `iostat`)

When a server feels sluggish, run `vmstat 1 5` and `iostat -xz 1 3` — **always ignore sample #1**, which averages statistics since boot, and read samples #2 onward!

::code-wrapper{language="bash"}
```bash
vmstat 1 5                       # skip line 1! Watch r (run queue), b (blocked I/O), si/so (swap), wa (I/O wait)
iostat -xz 1 3                   # skip report 1! Watch r_await/w_await (ms latency) & %util
```
::

| Metric Column | Healthy Baseline | Bottleneck Signature |
|---|---|---|
| `vmstat` `si` / `so` | `0` / `0` | Non-zero sustained `si`/`so` = active memory thrashing to swap! |
| `vmstat` `wa` | `< 5%` | High `wa` (`> 20%`) + `b > 0` = CPUs stalled waiting on storage I/O |
| `iostat` `r_await` / `w_await` | `< 2 ms` (NVMe), `< 10 ms` (SSD) | `> 25 ms` on SSD/NVMe = saturated disk queue or throttled cloud EBS IOPS |

## Historical Black-Box Recorders (`sar` & `atop`)

`top` only shows *right now*. To answer *"what saturated at 03:14 AM before the alert cleared?"*, install and **explicitly enable** `sysstat` (`sar`) or `atop` during base server provisioning:

::code-wrapper{language="bash"}
```bash
# On Debian/Ubuntu, installing sysstat leaves collection DISABLED unless enabled!
sudo sed -i 's/ENABLED="false"/ENABLED="true"/' /etc/default/sysstat
sudo systemctl enable --now sysstat

# Query today's CPU (-u), RAM (-r), or Disk (-d) between 03:00 and 03:30:
sar -u -s 03:00:00 -e 03:30:00
```
::

## 💡 Tips & Tricks

- **Idiom**: Emit structured logs straight to `stdout`/`stderr` from your services instead of managing app-level file paths and custom rotation — `journald` captures, timestamps, rate-limits, and forwards them automatically.
- **Idiom**: Inject deployment markers into system logs from deploy scripts via `logger -t deploy "Released v2.4.1 (commit a81f3c)"` so `journalctl` correlates error spikes with exact release timestamps.
- **Debug**: Filter noisy `journalctl` output by executable binary (`journalctl /usr/sbin/sshd`) or exact PID (`journalctl _PID=4182`).
- **Operations**: When forwarding `rsyslog` to a central collector over untrusted networks, use TLS (`gtls` driver) or an encrypted WireGuard mesh — classic TCP/UDP port 514 syslog transmits log payloads in cleartext.

## ⚠️ Edge Cases & Gotchas

- **First line of `vmstat` / `iostat` is a lie for live incidents**: Sample 1 reports the cumulative average **since the machine booted** months ago, hiding a 100% spike happening right now! Always run `vmstat 1 5` and read lines 2–5.
- **`journald` rate-limiting drops bursts (`Suppressed N messages`)**: By default (`RateLimitIntervalSec=30s`, `RateLimitBurst=10000`), a chatty debug loop causes `journald` to drop subsequent lines from that service for 30 seconds — hiding the stack trace that follows! Fix the log spam or tune `LogRateLimitBurst=` per unit.
- **`iostat %util=100%` misleads on NVMe & RAID**: `%util` only measures whether *at least one* I/O request was in flight; modern NVMe drives serve 64+ parallel queues simultaneously! Judge NVMe saturation by latency (`r_await`/`w_await`) and queue depth (`aqu-sz`), not `%util` alone.
- **`delaycompress` required with `postrotate` reload**: In `logrotate`, always pair `compress` with `delaycompress` so `gzip` doesn't compress `.log.1` while worker threads are still finishing writes right after receiving `USR1`/`HUP`.

## 🔍 Spot the Bug

During a latency spike, an engineer runs `vmstat` once, sees `0` swap activity and `96%` idle CPU, and declares the host completely healthy:

::code-wrapper{language="bash"}
```bash
vmstat
# procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
#  r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st
#  1  0 524288 184320  41200 612400    0    0    12    18  240  410  3  1 96  0  0
```
::

Why can this single `vmstat` output completely miss a 100% CPU or swap meltdown happening right now?

<details>
<summary>Answer</summary>

Running `vmstat` with no interval (or reading line 1 of `vmstat 1`) prints **boot-to-present averages**! If the server was idle for 90 days and hit 100% CPU + heavy swapping 2 minutes ago, the 90-day average still rounds to `96% id` and `0 si/so`.

Always sample over live 1-second intervals and **discard the first row**:

::code-wrapper{language="bash"}
```bash
vmstat 1 4
```
::

</details>
