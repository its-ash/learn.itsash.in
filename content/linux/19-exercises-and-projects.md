---
title: "19 — Exercises & Projects"
description: "8 projects from a hardened web server to a capstone cluster."
section: "Practice"
tags: ["exercises", "projects"]
---

# 19 — Exercises & Projects

Reading about kernel `/proc` files, `systemd` units, LVM snapshots, and firewall rules builds recognition; wiring them together on a live VM builds production instinct. Each lab below breaks a real SRE deliverable into small, composable building blocks—paired with a verification runbook so you prove *why* it works rather than hoping it works. Spin up a disposable Ubuntu or Rocky Linux VM, type every snippet deliberately, and break things on purpose to test your recovery reflexes.

**Practice goal** · Combine shell pipelines, user auditing, host hardening, `systemd` timers, LVM/RAID, and containers into production-grade Linux services.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
uptime && nproc
```
::

<details>
<summary>Check your reasoning</summary>

Pairing `uptime` with `nproc` scales the 1-, 5-, and 15-minute load averages against your actual vCPU count (`load 4.0` on `4` cores = full capacity; on `16` cores = 75% headroom). Remember that Linux load includes `D`-state tasks blocked on disk I/O, so always verify with `vmstat 1` before blaming CPU!

</details>

---

## Lab 1 — Zero-Dependency Host Inventory

Build modular one-liners that inspect OS identity, CPU/RAM capacity, real disk mounts, and listening sockets without third-party agents (Chapters 02–06, 10).

First, query kernel identity and available memory straight from `/etc/os-release` and `free`:

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail
source /etc/os-release
printf "Host: %s | OS: %s | Kernel: %s (%s)\n" "$(hostname)" "$PRETTY_NAME" "$(uname -r)" "$(uname -m)"
printf "CPUs: %s | %s\n" "$(nproc)" "$(awk '/MemTotal|MemAvailable/ {printf "%s %s kB  ", $1, $2}' /proc/meminfo)"
```
::

Next, report real block filesystems, top memory-consuming processes, and active TCP listeners (run with `sudo` so `ss -p` reveals process owners):

::code-wrapper{language="bash"}
```bash
df -hT -x tmpfs -x devtmpfs -x squashfs
ps -eo pid,user,%cpu,%mem,comm --sort=-%mem | head -n 6
sudo ss -tlnp
```
::

- **Verify**: Confirm `set -euo pipefail` exits cleanly (`echo $?` is `0`) and `ss -tlnp` displays `users:(("sshd",...))`.

---

## Lab 2 — Nginx Access Log Triage Pipeline

Turn raw `/var/log/nginx/access.log` text streams into instant traffic and error telemetry during an incident (Chapters 05, 12).

Extract top client IPs and top requested endpoints (`sort` *before* `uniq -c`, because `uniq` only collapses adjacent identical lines!):

::code-wrapper{language="bash"}
```bash
LOG="${1:-/var/log/nginx/access.log}"
awk '{print $1}' "$LOG" | sort | uniq -c | sort -rn | head -10
awk -F'"' '{print $2}' "$LOG" | awk '{print $2}' | sort | uniq -c | sort -rn | head -10
```
::

Aggregate HTTP `4xx`/`5xx` error rates and total response megabytes in a single linear `awk` pass (no temp files or extra pipes needed):

::code-wrapper{language="bash"}
```bash
awk '
  $9 ~ /^4/ { c4++ }
  $9 ~ /^5/ { c5++ }
  { bytes += $10; total++ }
  END { printf "Reqs: %d | 4xx: %d | 5xx: %d | Sent: %.2f MB\n", total, c4, c5, bytes/1048576 }
' "$LOG"
```
::

- **Verify**: Test against an empty file (`total: 0`, zero division avoided) and cross-check `5xx` counts with `grep -c`.

---

## Lab 3 — User, Shell & Privilege Audit

Detect rogue human accounts, interactive shells on system accounts, and unlocked `/etc/shadow` hashes (Chapters 04, 07, 14).

List human accounts (`UID >= 1000`), unexpected login shells, and `sudo`/`wheel` members:

::code-wrapper{language="bash"}
```bash
awk -F: '$3 >= 1000 && $3 < 65534 {printf "%-14s UID=%-5s %s\n", $1, $3, $7}' /etc/passwd
awk -F: '$3 < 1000 && $7 !~ /(nologin|false|sync|shutdown|halt)$/ {print "System shell:", $1, $7}' /etc/passwd
getent group sudo wheel 2>/dev/null || true
```
::

Flag dangerous empty-password accounts (`$2 == ""`) separately from locked accounts (`!` or `*`) in `/etc/shadow`:

::code-wrapper{language="bash"}
```bash
sudo awk -F: '$2 == "" {print "CRITICAL empty password:", $1}' /etc/shadow
sudo awk -F: '$2 ~ /^(!|\*)/ {print "Locked:", $1}' /etc/shadow | head -5
```
::

- **Verify**: Cross-check every member of `sudo`/`wheel` with `sudo -l -U <username>`.

---

## Lab 4 — Hardened TLS Web Server

Combine packet filtering, drop-in SSH hardening, `fail2ban`, and security-header TLS Nginx (Chapters 10, 11, 14).

**Step 1 — Firewall & Key-Only SSH** (verify key login in a *second* terminal before reloading `sshd`!):

::code-wrapper{language="bash"}
```bash
sudo apt update && sudo apt install -y nginx ufw fail2ban
sudo ufw limit 22/tcp && sudo ufw allow 80,443/tcp && sudo ufw --force enable
printf "PermitRootLogin no\nPasswordAuthentication no\n" | sudo tee /etc/ssh/sshd_config.d/99-lockdown.conf
sudo sshd -t && sudo systemctl reload ssh
sudo systemctl enable --now fail2ban
```
::

**Step 2 — TLS Site Config with Security Headers** (`/etc/nginx/conf.d/hardened.conf`):

::code-wrapper{language="bash"}
```bash
sudo openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout /etc/ssl/private/lab.key -out /etc/ssl/certs/lab.crt -subj "/CN=localhost"
```
::

::code-wrapper{language="ini"}
```ini
# /etc/nginx/conf.d/hardened.conf
server { listen 80; return 301 https://$host$request_uri; }
server {
    listen 443 ssl;
    ssl_certificate     /etc/ssl/certs/lab.crt;
    ssl_certificate_key /etc/ssl/private/lab.key;
    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options "nosniff" always;
    root /var/www/html;
}
```
::

- **Verify**: `sudo nginx -t && sudo systemctl reload nginx`, then run `curl -kI https://localhost` and confirm `Strict-Transport-Security` appears.

---

## Lab 5 — Atomic Backups with `systemd` Timers

Replace silent cron jobs with journald-logged, low-priority `systemd` timers that verify archive integrity before pruning old backups (Chapters 09, 11, 15).

Create `/usr/local/sbin/backup-home.sh` (`chmod 0750`):

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail
SRC="${1:-/home}" DST="${2:-/var/backups/home}"
mkdir -p "$DST"
ARCH="$DST/home_$(date +%Y%m%d_%H%M%S).tar.gz"
tar -czf "$ARCH" -C "$(dirname "$SRC")" "$(basename "$SRC")"
gzip -t "$ARCH"   # abort before pruning if archive is corrupt!
ls -1t "$DST"/home_*.tar.gz | tail -n +8 | xargs -r rm -f
```
::

Pair an idle-priority `oneshot` service with a `Persistent=true` daily timer:

::code-wrapper{language="ini"}
```ini
# /etc/systemd/system/backup-home.service
[Unit]
Description=Verified Home Backup
[Service]
Type=oneshot
Nice=19
IOSchedulingClass=idle
ExecStart=/usr/local/sbin/backup-home.sh /home /var/backups/home
```
::

::code-wrapper{language="ini"}
```ini
# /etc/systemd/system/backup-home.timer
[Unit]
Description=Run backup-home daily at 02:00
[Timer]
OnCalendar=*-*-* 02:00:00
Persistent=true
[Install]
WantedBy=timers.target
```
::

- **Verify**: `sudo systemctl daemon-reload && sudo systemctl enable --now backup-home.timer`, trigger a manual test run with `sudo systemctl start backup-home.service`, and inspect `journalctl -u backup-home.service`.

---

## Lab 6 — Lightweight `/proc` Threshold Monitor

Read `/proc/loadavg` and `/proc/meminfo` directly (zero `top`/`ps` fork overhead) and emit structured `syslog` warnings to `journald` (Chapters 06, 12, 15).

Save `/usr/local/sbin/host-check.sh` (`chmod 0755`) and pass variables safely to `awk -v` (never interpolate raw bash variables inside AWK code strings!):

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail
LOAD=$(awk '{print $1}' /proc/loadavg)
awk -v l="$LOAD" -v c="$(nproc)" 'BEGIN { if ((l/c)*100 > 80) exit 1 }' \
  || logger -t host-check -p user.warn "High load ratio: $LOAD"
awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END { if ((1-a/t)*100 > 90) exit 1 }' /proc/meminfo \
  || logger -t host-check -p user.warn "Available RAM below 10%"
for svc in ssh nginx; do
  systemctl is-active --quiet "$svc" || logger -t host-check -p user.err "Service down: $svc"
done
```
::

- **Verify**: Trigger `/usr/local/sbin/host-check.sh` via a 1-minute `OnUnitActiveSec=60s` `systemd` timer, stop `nginx` briefly, and watch `journalctl -t host-check -f` fire the alert.

---

## Lab 7 — Resilient RAID 1 + LVM Snapshot Stack

Using two spare loop devices or scratch VM disks (`/dev/sdb`, `/dev/sdc`), layer `mdadm` RAID 1 mirroring beneath LVM logical volumes so you get both disk-failure survival and instant copy-on-write backups (Chapter 09).

**Step 1 — Build RAID 1 + LVM + `ext4`** (lab VM scratch disks only!):

::code-wrapper{language="bash"}
```bash
sudo mdadm --create /dev/md0 --level=1 --raid-devices=2 /dev/sdb /dev/sdc
sudo pvcreate /dev/md0 && sudo vgcreate vg_data /dev/md0
sudo lvcreate -L 10G -n lv_app vg_data && sudo mkfs.ext4 /dev/vg_data/lv_app
sudo mkdir -p /srv/data && sudo mount /dev/vg_data/lv_app /srv/data
```
::

**Step 2 — Point-in-Time Snapshot Backup & Degraded Disk Drill**:

::code-wrapper{language="bash"}
```bash
sudo lvcreate -L 1G -s -n lv_app_snap /dev/vg_data/lv_app
sudo mkdir -p /mnt/snap && sudo mount -o ro /dev/vg_data/lv_app_snap /mnt/snap
sudo tar -czf /tmp/srv-data.tgz -C /mnt/snap .
sudo umount /mnt/snap && sudo lvremove -f /dev/vg_data/lv_app_snap
# Drill: fault one mirror leg and verify /srv/data stays online:
sudo mdadm --fail /dev/md0 /dev/sdb && cat /proc/mdstat
```
::

- **Verify**: Persist RAID metadata (`sudo mdadm --detail --scan | sudo tee -a /etc/mdadm/mdadm.conf && sudo update-initramfs -u`) and mount by `UUID=` with `nofail` in `/etc/fstab`.

---

## Lab 8 — Multi-Container Compose Stack

Wire an isolated backend network, persistent database volume, healthcheck gating, and memory limits in Compose (Chapter 17).

Create `compose.yaml` (note `127.0.0.1:8080:80` so host firewall rules aren't bypassed on public NICs):

::code-wrapper{language="yaml"}
```yaml
services:
  db:
    image: postgres:16-alpine
    environment: { POSTGRES_DB: app, POSTGRES_USER: app, POSTGRES_PASSWORD: secret }
    volumes: [pgdata:/var/lib/postgresql/data]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U app"], interval: 5s, retries: 5 }
    mem_limit: 512m
  web:
    image: nginx:1.27-alpine
    ports: ["127.0.0.1:8080:80"]
    depends_on: { db: { condition: service_healthy } }
    read_only: true
    tmpfs: [/var/cache/nginx, /var/run, /tmp]
    mem_limit: 128m
volumes:
  pgdata:
```
::

::code-wrapper{language="bash"}
```bash
docker compose up -d && docker compose ps
docker compose down      # preserves pgdata volume (avoid -v in prod!)
```
::

---

## Capstone — Production Server Readiness Checklist

Provision one clean VM end-to-end combining every discipline in this track, then audit your build against these 8 production gates:

| Gate | Requirement | Exact Verification Command |
|---|---|---|
| **1. Access** | Non-root sudo admin; key-only SSH; root SSH disabled | `sudo sshd -T \| grep -E "permitrootlogin\|passwordauthentication"` |
| **2. Network** | Firewall active (22 rate-limited, 80/443 open); `fail2ban` active | `sudo ufw status && sudo fail2ban-client status sshd` |
| **3. MAC** | SELinux `Enforcing` or AppArmor profiles enforced | `getenforce` or `sudo aa-status` |
| **4. Storage** | `/srv/data` on LVM by `UUID=` with `noatime,nofail` | `sudo findmnt --verify && findmnt /srv/data` |
| **5. Runtime** | Rootless Podman or hardened container bounded by cgroups | `systemctl --failed` (must return `0` failed units) |
| **6. Backups** | `systemd` timer enabled, `gzip -t` verified, 7-day retention | `systemctl list-timers --all \| grep backup` |
| **7. Tuning** | `vm.swappiness=10`, BBR enabled, journal capped at `500M` | `sysctl vm.swappiness net.ipv4.tcp_congestion_control` |
| **8. Recovery** | Documented tested runbook for backup restore & boot rescue | Drill restore into `/tmp/restore-test` and diff checksums |

## 💡 Tips & Tricks

- **Operations**: Every lab's verification command doubles as a 3 AM incident runbook — `systemctl --failed`, `curl -kI https://localhost`, and `ufw status` isolate daemon, TLS, and firewall faults in under 10 seconds.
- **Performance**: Reading `/proc/loadavg` and `/proc/meminfo` directly (Lab 6) avoids spawning `top`/`ps` subprocesses on every sample, keeping monitoring overhead near zero.
- **Safety**: Passing shell values into AWK via `awk -v var="$VAL"` (Lab 6) instead of double-quoted string interpolation prevents syntax injection when an input is empty or contains spaces.
- **Safety**: Testing `gzip -t "$ARCH"` *before* running the retention `rm` loop (Lab 5) guarantees a broken backup run never deletes your last 7 good backups!
- **Idiom**: Mounting LVM snapshots read-only (`-o ro`, Lab 7) gives `tar` a frozen point-in-time filesystem image while live services continue writing to the origin LV uninterrupted.

## ⚠️ Edge Cases & Gotchas

- **`ss -tlnp` Without `sudo` Hides Process Names**: Running `ss -tlnp` as an unprivileged user succeeds with exit code `0` but silently leaves the owning PID/process column blank!
- **SSH Lockout in Automation Scripts**: Never run Lab 4's `PasswordAuthentication no` script over a password-authenticated SSH session until you have verified an active Ed25519 key login in a second terminal.
- **`depends_on: service_healthy` Only Gates Start Order**: In Compose (Lab 8), `depends_on` waits for Postgres to accept connections at boot, *not* during mid-day Postgres restarts—your application code must still implement DB reconnect retries.
- **`docker compose down -v` Wipes Stateful Volumes**: Passing `-v` deletes `pgdata` permanently; reserve `-v` strictly for tearing down local test fixtures.
- **Destructive Block Commands (`mdadm` / `mkfs`)**: Always verify unused target block devices with `lsblk -f` before running `mdadm --create` or `mkfs` so you never overwrite an existing partition.

## 🔍 Spot the Bug

A teammate writes a quick script to sum the total disk bytes of `.log` files in `/var/log`, piping `find` into a `while read` loop, and cannot figure out why `$TOTAL` always prints `0` at the end:

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
TOTAL=0
find /var/log -name '*.log' -printf '%s\n' 2>/dev/null | while read -r size; do
  TOTAL=$(( TOTAL + size ))
done
echo "Total bytes: $TOTAL"   # Always prints 0!
```
::

Why is `$TOTAL` still `0` after the loop finishes, and how do you fix it cleanly with process substitution?

<details>
<summary>Answer</summary>

In Bash, every stage of a pipeline (`cmd1 | cmd2`) runs in its own **subshell**. The `while` loop increments `TOTAL` inside a child subshell, and when the loop exits, that child memory vanishes—leaving the parent shell's `TOTAL=0` untouched!

Keep the `while` loop in the current parent shell using **process substitution** (`< <(...)`):

::code-wrapper{language="bash"}
```bash
TOTAL=0
while read -r size; do
  TOTAL=$(( TOTAL + size ))
done < <(find /var/log -name '*.log' -printf '%s\n' 2>/dev/null)
echo "Total bytes: $TOTAL"
```
::

</details>
