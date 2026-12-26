---
title: "08 — Package Management"
description: "`apt`/`dnf`/`pacman`/`apk`, dependency resolution, partial upgrades."
section: "Intermediate"
tags: ["package", "management"]
---

# 08 — Package Management

A Linux package manager is a transactional dependency solver + filesystem manifest database: every binary in `/usr/bin`, shared library in `/usr/lib`, and default config in `/etc` is tracked by cryptographic checksum and version constraint. Understanding the split between low-level archive installers (`dpkg`, `rpm`) and high-level repository solvers (`apt`, `dnf`, `pacman`, `apk`) keeps your servers reproducible, patched, and immune to shared-library breakage.

**Practice goal** · Inspect installed vs candidate repository versions without modifying the system.

## Quick prediction

You run this on Ubuntu before running `apt update` on a freshly booted VM. What can happen, and why?

::code-wrapper{language="bash"}
```bash
apt-cache policy nginx
```
::

<details>
<summary>Check your reasoning</summary>

`apt-cache policy` reads **only the local cached index** in `/var/lib/apt/lists/`. On a fresh VM or container image where `apt update` hasn't run (or lists were cleaned to shrink image size), `Candidate:` may show `(none)` or an outdated security-vulnerable version even though upstream mirrors have newer builds.

</details>

## Low-Level Installers vs High-Level Solvers

Linux distros separate **local package unpacking/database tracking** from **remote repository fetching and dependency resolution**:

| Ecosystem | Low-Level Tool (Local File/DB) | High-Level Solver (Repos + Deps) | Format |
|---|---|---|---|
| Debian / Ubuntu | `dpkg` | `apt` | `.deb` |
| RHEL / Fedora / Rocky | `rpm` | `dnf` | `.rpm` |
| Arch Linux | `pacman` (unified) | `pacman` (unified) | `.pkg.tar.zst` |
| Alpine (Containers) | `apk` (unified) | `apk` (unified) | `.apk` |

Use the high-level solver (`apt`, `dnf`) for installs and upgrades; reach for `dpkg` or `rpm` when auditing file ownership, verifying checksums against disk tampering, or recovering an interrupted transaction.

## Debian & Ubuntu (`apt` + `dpkg`)

Refresh repository metadata, apply upgrades, and prune orphaned dependencies cleanly:

::code-wrapper{language="bash"}
```bash
sudo apt update
sudo apt full-upgrade -y
sudo apt autoremove --purge -y
```
::

### ❌ Naive vs ✅ Pro: `apt upgrade` vs `apt full-upgrade` & Local `.deb` Files

Two subtle `apt`/`dpkg` habits trip up newcomers on Debian and Ubuntu:

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: dpkg -i does NOT fetch missing dependencies, leaving broken state
sudo dpkg -i ./agent_2.4_amd64.deb

# ✅ PRO: pass ./ path to apt so it resolves remote dependencies + installs local .deb
sudo apt install ./agent_2.4_amd64.deb
```
::

Similarly, plain `apt upgrade` refuses to add or remove packages — if a new Linux kernel ABI package (`linux-image-6.8.0-45-generic`) is required, `apt upgrade` holds the kernel back indefinitely, whereas `apt full-upgrade` transitions cleanly.

Audit file ownership, inspect package contents, or repair an interrupted `dpkg` state:

::code-wrapper{language="bash"}
```bash
dpkg -S /usr/bin/ss              # which installed package owns this binary? (iproute2)
dpkg -L iproute2                 # list every file installed by iproute2
sudo dpkg --configure -a         # finish interrupted unpack/postinst scripts
```
::

Pin a critical service version temporarily during a migration window:

::code-wrapper{language="bash"}
```bash
sudo apt-mark hold postgresql-16
apt-mark showhold
sudo apt-mark unhold postgresql-16
```
::

## RHEL, Fedora & Rocky (`dnf` + `rpm`)

`dnf` refreshes stale metadata automatically and logs every transaction so you can inspect or undo mistakes:

::code-wrapper{language="bash"}
```bash
sudo dnf upgrade -y
dnf provides /usr/sbin/ss        # search EVEN uninstalled repo packages for a binary!
dnf history list | head -5       # transaction audit log (can rollback via dnf history undo)
```
::

Use `rpm` for fast local database queries and cryptographic integrity checks:

::code-wrapper{language="bash"}
```bash
rpm -qf /etc/ssh/sshd_config     # owning package (openssh-server)
rpm -V openssh-server            # verify size (S), mode (M), digest (5) vs manifest!
```
::

If `rpm -V` prints `S.5....T.  c /etc/ssh/sshd_config`, the `c` denotes a config file whose size (`S`), hash (`5`), and timestamp (`T`) changed since install — expected for `/etc`, alarming if seen on `/usr/sbin/sshd`!

## Arch Linux (`pacman`) & The Partial-Upgrade Trap

Rolling-release distributions build every package in the repository against the **current unified snapshot** of shared libraries (`glibc`, `openssl`, `icu`).

### ❌ Naive vs ✅ Pro: Never Run `pacman -Sy <pkg>`

Syncing the package index (`-Sy`) without upgrading existing libraries (`-u`) creates a **partial upgrade** that breaks shared library symbols across the OS:

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: refreshes index, installs new package built against newer libc/libssl → crash!
sudo pacman -Sy nginx

# ✅ PRO: always sync, upgrade the whole system, and install atomically (-Syu)
sudo pacman -Syu nginx
sudo pacman -Rns nginx           # remove package + unused deps (-s) + backup configs (-n)
```
::

## Alpine Linux (`apk`) — Minimal Containers & `musl`

Alpine powers tiny container images (`~7 MB`) because `apk --no-cache` avoids storing repository indexes on disk, and the OS links against **`musl` libc** instead of GNU `glibc`:

::code-wrapper{language="bash"}
```bash
apk add --no-cache curl ca-certificates
apk info --who-owns /usr/bin/curl
```
::

### ❌ Naive vs ✅ Pro: The `glibc` Binary Trap on Alpine

Pre-compiled Linux binaries (many proprietary CLIs, Python wheels, or Node native addons) dynamically link against `ld-linux-x86-64.so.2` (`glibc`). Running them on Alpine fails with a misleading error:

::code-wrapper{language="bash"}
```bash
# Misleading error when dynamic linker ld-linux-x86-64.so.2 is missing, NOT ./mytool!
./mytool
# sh: ./mytool: not found

# ✅ PRO: inspect interpreter with readelf/ldd; use debian:bookworm-slim or install gcompat
apk add --no-cache gcompat
```
::

## Sandboxed & Universal Formats

| Format | Sandboxed? | Dependencies | Best Fit | Watch Out For |
|---|---|---|---|---|
| Native (`apt`/`dnf`) | No (use systemd hardening) | Shared system libs | Servers, core CLI/daemons | Tied to distro release cadence |
| Flatpak | Yes (Bubblewrap + Portals) | Bundled runtimes | Desktop GUI apps | Zero server utility |
| Snap | Yes (AppArmor + SquashFS) | Bundled loop mounts | Desktop / Canonical tooling | Forced background auto-updates, `/dev/loop*` clutter |
| AppImage | No | Single self-mounted file | Portable single-file GUIs | No auto-updates, requires FUSE |

## 💡 Tips & Tricks

- **Idiom**: Inside Dockerfiles, always chain `apt-get update && apt-get install -y --no-install-recommends <pkg> && rm -rf /var/lib/apt/lists/*` in a **single `RUN` layer** so Docker layer caching never pairs a stale index with a later `install`.
- **Safety**: Set `DEBIAN_FRONTEND=noninteractive` and `-o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold"` in automated scripts so `apt` never hangs waiting on a prompt about modified `/etc` config files.
- **Debug**: Run `debsums -s` (Debian/Ubuntu) or `rpm -Va` (RHEL) during incident response to immediately spot binaries in `/usr/bin` modified outside the package manager.
- **Performance**: Use `apt-file search <filename>` (Debian) or `dnf provides */<filename>` (RHEL) to find which package ships a missing header (`.h`) or library (`.so`) without guessing package names.

## ⚠️ Edge Cases & Gotchas

- **Upgrading libraries doesn't restart running processes**: After patching OpenSSL or `glibc`, existing daemons still hold the old vulnerable `.so` mapped in RAM (`lsof | grep DEL`). Run `needrestart` (Ubuntu/Debian) or `dnf needs-restarting -r` (RHEL) to see which services or kernel updates require a restart.
- **`apt remove` vs `apt purge`**: `remove` leaves `/etc` config files and database directories behind; `purge` deletes package config files too (never purge a database package unless you intend to wipe its `/etc` configs!).
- **Uninstalling a package may not stop or kill unmanaged children**: Stop critical services cleanly (`sudo systemctl stop myapp`) before removing them so orphan workers don't stay alive in memory.
- **Stale holds cause dependency deadlocks**: Leaving `apt-mark hold` on a shared library for months eventually blocks security upgrades across dependent packages. Document an expiration ticket for every hold.
- **Mixing third-party PPAs/repos with distro packages**: Adding overlapping repositories (e.g., distro `docker.io` alongside upstream `docker-ce`) triggers file-conflict errors in `dpkg`. Purge the distro package completely before enabling upstream repos.

## 🔍 Spot the Bug

This production `Dockerfile` worked two months ago, but today adding `jq` to the second `RUN` line fails with `404 Not Found` from `security.ubuntu.com`:

::code-wrapper{language="dockerfile"}
```dockerfile
FROM ubuntu:24.04
RUN apt-get update
RUN apt-get install -y curl jq
```
::

Why did splitting `apt-get update` and `apt-get install` across two `RUN` lines break the build?

<details>
<summary>Answer</summary>

Docker caches `RUN apt-get update` independently because that line's text never changed! Two months later, editing the second line reuses the **two-month-old cached `/var/lib/apt/lists/` layer**, which points to superseded `.deb` versions that Ubuntu's mirrors have already pruned after publishing security updates.

Always combine `update`, `install`, and cache cleanup in **one atomic `RUN` instruction**:

::code-wrapper{language="dockerfile"}
```dockerfile
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl jq \
 && rm -rf /var/lib/apt/lists/*
```
::

</details>
