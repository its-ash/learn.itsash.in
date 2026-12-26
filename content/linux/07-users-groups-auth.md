---
title: "07 — Users, Groups & Authentication"
description: "UID/GID model, PAM, `sudo`, SSH keys, NSS, `-aG` footgun."
section: "Intermediate"
tags: ["users", "groups", "auth"]
---

# 07 — Users, Groups & Authentication

Linux never checks usernames when enforcing security — the kernel only compares integer User IDs (UIDs) and Group IDs (GIDs) stamped onto every running process against those stored on every file inode. Mastering how user databases, PAM, `sudo`, and SSH map human identities to kernel credentials prevents accidental lockouts, privilege escalation holes, and baffling "permission denied" failures in production.

**Practice goal** · Compare a running shell's live group credentials against the account database on disk.

## Quick prediction

You just added yourself to the `docker` group in another terminal. What happens when you run this in your current shell, and why?

::code-wrapper{language="bash"}
```bash
id -Gn
```
::

<details>
<summary>Check your reasoning</summary>

`id -Gn` prints the groups attached to the **current process** in kernel memory, so `docker` will not appear yet. Group credentials are inherited at login time via `setgroups()`, meaning existing shells keep their old group list until you open a new login session (or run `newgrp docker`).

</details>

## Users, UIDs, and Process Credentials

Human usernames (`root`, `alice`, `www-data`) exist purely for user-space tools like `ls` and `ps`, which translate numbers via `/etc/passwd` or NSS. Inside the kernel, `UID 0` is always the superuser regardless of the account's username.

| UID Range | Typical Purpose | Login Allowed? |
|---|---|---|
| `0` | Superuser (`root`) — bypasses standard permission checks | Restricted (`PermitRootLogin no`) |
| `1–999` | System & daemon accounts (`www-data`, `sshd`, `postgres`) | No (`/usr/sbin/nologin`) |
| `1000–60000` | Regular human users | Yes (`/bin/bash`, `/bin/zsh`) |

Every process actually carries three UIDs in its kernel `cred` struct:
- **Real UID (`ruid`)**: Who launched the process.
- **Effective UID (`euid`)**: What the kernel checks for file and socket permissions (temporarily elevated by setuid binaries like `sudo` or `passwd`).
- **Saved UID (`suid`)**: Records the previous `euid` so a privileged binary can drop and re-acquire privileges safely.

::code-wrapper{language="bash"}
```bash
id                # live process credentials: uid, gid, supplementary groups
id alice          # database lookup: what alice WOULD get on next login
whoami            # effective username (matches euid)
```
::

## `/etc/passwd` and `/etc/shadow`

`/etc/passwd` is world-readable because every tool (`ls -l`, `ps`) needs to map UIDs to names. Each colon-separated row follows `username:password:UID:GID:GECOS:home:shell`:

::code-wrapper{language="bash"}
```bash
grep -E '^(root|sshd|alice):' /etc/passwd
# root:x:0:0:root:/root:/bin/bash
# sshd:x:108:65534::/run/sshd:/usr/sbin/nologin
# alice:x:1000:1000:Alice Smith:/home/alice:/bin/bash
```
::

The `x` in field 2 means the password hash lives in `/etc/shadow`, which is readable only by `root` (`0600` or `0640` `root:shadow`):

::code-wrapper{language="bash"}
```bash
sudo grep -E '^(alice|sshd):' /etc/shadow
# alice:$y$j9T$F8...$9k...:19840:0:99999:7:::
# sshd:*:19500:0:99999:7:::
```
::

Hash prefixes reveal the algorithm: `$y$` is modern **yescrypt** (Debian/Ubuntu/Fedora default), `$6$` is SHA-512, and `$2b$` is bcrypt. A leading `!` or `*` makes password authentication mathematically impossible (locked account), though **SSH public keys still work** unless PAM or `sshd` blocks the user!

## Creating Users & Service Accounts

Production daemons should run under dedicated, unprivileged system accounts with no home directory and a non-interactive shell:

::code-wrapper{language="bash"}
```bash
# Dedicated daemon account: UID < 1000 (-r), no home (-M), login blocked (-s)
sudo useradd -r -M -s /usr/sbin/nologin -c "App Daemon" appuser

# Human engineer account: create home (-m), bash shell, supplementary groups (-G)
sudo useradd -m -s /bin/bash -G sudo,developers alice
```
::

### ❌ Naive vs ✅ Pro: The `usermod -aG` Footgun

The most common self-inflicted outage in Linux administration is omitting `-a` (append) when adding a user to a group:

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: -G alone OVERWRITES the user's entire supplementary group list!
sudo usermod -G docker alice     # Alice just lost sudo, developers, adm!

# ✅ PRO: -aG appends to existing supplementary groups
sudo usermod -aG docker alice
# Even safer alternative on Debian/RedHat that cannot wipe existing groups:
sudo gpasswd -a alice docker
```
::

Without `-a`, `usermod -G` replaces every supplementary group with *only* `docker`, silently stripping `sudo` access on the user's next login.

## `sudo` — Delegating Privilege Safely

`sudo` is a setuid-root binary (`-rwsr-xr-x`) that consults `/etc/sudoers` and `/etc/sudoers.d/*`, logs the invocation, and executes a single command as `root` (or another user via `-u`).

::code-wrapper{language="bash"}
```bash
sudo -l                          # inspect exact privileges granted to you
sudo -u appuser psql mydb        # run command as service account, not root
sudo -i                          # clean root login shell (prefer over sudo su -)
```
::

**Never edit `/etc/sudoers` with a plain editor** — a single typo invalidates the file and locks everyone out of `sudo`. Always use `visudo`, which validates grammar in a temp file before atomic replacement:

::code-wrapper{language="bash"}
```bash
sudo visudo -f /etc/sudoers.d/deploy
```
::

Grant the narrowest possible command path with explicit arguments rather than `ALL`:

::code-wrapper{language="bash"}
```bash
# Inside /etc/sudoers.d/deploy (visudo sets mode 0440 automatically)
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart myapp.service
```
::

### ❌ Naive vs ✅ Pro: Why `sudo echo >` Fails

Shell redirections (`>`, `>>`) are opened by **your unprivileged shell** *before* `sudo` even starts:

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: your shell opens /etc/sysctl.d/99-app.conf as UID 1000 → Permission denied
sudo echo "vm.swappiness=10" > /etc/sysctl.d/99-app.conf

# ✅ PRO: pipe into sudo tee so the root process opens the file
echo "vm.swappiness=10" | sudo tee /etc/sysctl.d/99-app.conf > /dev/null
```
::

## SSH Key Authentication & Hardening

Modern production servers disable password logins completely and rely on **Ed25519** public-key cryptography:

::code-wrapper{language="bash"}
```bash
ssh-keygen -t ed25519 -C "alice@prod-laptop"
ssh-copy-id -i ~/.ssh/id_ed25519.pub alice@203.0.113.10
```
::

`sshd` enforces strict ownership and modes on `~/.ssh` — if another user could write to your `authorized_keys`, they could inject their own key. Fix permissions explicitly when provisioning manually:

::code-wrapper{language="bash"}
```bash
chmod 700 ~/.ssh
chmod 600 ~/.ssh/authorized_keys ~/.ssh/id_ed25519
chmod 644 ~/.ssh/id_ed25519.pub
```
::

Harden `/etc/ssh/sshd_config.d/99-hardening.conf`, then **validate syntax with `sshd -t` before reloading** while keeping an existing SSH session open as a lifeline:

::code-wrapper{language="bash"}
```bash
# /etc/ssh/sshd_config.d/99-hardening.conf
PermitRootLogin no
PasswordAuthentication no
PubkeyAuthentication yes
MaxAuthTries 3
```
::

::code-wrapper{language="bash"}
```bash
sudo sshd -t && sudo systemctl reload ssh
```
::

## PAM & NSS — How Lookups and Auth Plug Together

Two modular switchboards sit underneath `login`, `sshd`, `sudo`, and `id`:
1. **NSS (`/etc/nsswitch.conf`)**: Decides *where* identity records come from (local `/etc/passwd` files, systemd dynamic users, LDAP/SSSD, DNS).
2. **PAM (`/etc/pam.d/*`)**: Decides *how* authentication (`auth`), account expiry (`account`), session limits (`session`), and password policies (`password`) are verified.

Always query users and groups through NSS with `getent` rather than grepping `/etc/passwd`, so remote LDAP/SSSD accounts show up too:

::code-wrapper{language="bash"}
```bash
grep -E '^(passwd|group):' /etc/nsswitch.conf
getent passwd alice              # queries files + systemd + LDAP/SSSD
getent group sudo
```
::

## 💡 Tips & Tricks

- **Safety**: Use `sudo gpasswd -a user group` or `sudo usermod -aG group user` — `gpasswd -a` can *never* accidentally wipe existing groups if you mistype a flag.
- **Safety**: Keep an active root/SSH terminal open whenever editing `sshd_config`, `/etc/pam.d/*`, or `/etc/sudoers.d/*`, and test login in a **second** terminal before closing the first.
- **Idiom**: Prefer drop-in files in `/etc/sudoers.d/` (via `sudo visudo -f /etc/sudoers.d/name`) and `/etc/ssh/sshd_config.d/` so OS package upgrades never trigger interactive merge conflicts.
- **Idiom**: Use Ed25519 keys (`ssh-keygen -t ed25519`) over legacy RSA; keys are 68 characters long, resist side-channel attacks, and verify faster.
- **Debug**: When SSH silently falls back to asking for a password, check `journalctl -u ssh -n 30` on the server — 90% of the time `~/.ssh` or `authorized_keys` is group-writable (`0775`/`0664`).

## ⚠️ Edge Cases & Gotchas

- **Locked passwords do NOT block SSH keys**: `passwd -l bob` puts `!` in `/etc/shadow`, disabling password auth, but Bob's `~/.ssh/authorized_keys` still grants entry! To revoke all access immediately, expire the account too: `sudo usermod -L -e 1 bob` and kill active sessions (`sudo loginctl terminate-user bob`).
- **Group changes require a fresh login**: Adding a running user to `docker` updates `/etc/group`, not already-spawned processes. Log out and back in (or run `newgrp docker` in a single shell).
- **`su bob` vs `su - bob`**: Omitting `-` preserves the caller's `$HOME`, `$PATH`, and environment variables, causing subtle permission errors on dotfiles. Always use `su - bob` (or `sudo -iu bob`).
- **`/etc/sudoers.d/` ignores filenames containing a dot**: `sudo` deliberately skips files with `.` (like `alice.conf` or `app.bak`) to avoid package-manager backup files! Name drop-ins without extensions (`/etc/sudoers.d/alice`).
- **Orphaned UIDs after `userdel`**: Deleting user `1005` leaves files owned by raw integer `1005`. If the next `useradd` reuses UID `1005`, the new user inherits ownership of those old files! Audit with `find / -nouser -o -nogroup 2>/dev/null`.

## 🔍 Spot the Bug

An engineer creates a `sudoers` drop-in so the `ci` user can restart `nginx` without a password, verifies syntax with `visudo`, yet `sudo systemctl restart nginx` still prompts `ci` for a password:

::code-wrapper{language="bash"}
```bash
sudo visudo -f /etc/sudoers.d/ci-deploy.conf
# ci ALL=(root) NOPASSWD: /usr/bin/systemctl restart nginx
```
::

Why did `sudo` completely ignore this valid rule?

<details>
<summary>Answer</summary>

The filename `ci-deploy.conf` contains a period (`.`). By design, `#includedir /etc/sudoers.d` **silently skips any filename containing `.` or ending in `~`** so `.bak`, `.dpkg-old`, and `.rpmsave` files aren't accidentally evaluated as root policy.

Rename the drop-in without a dot extension:

::code-wrapper{language="bash"}
```bash
sudo mv /etc/sudoers.d/ci-deploy.conf /etc/sudoers.d/ci-deploy
sudo visudo -cf /etc/sudoers.d/ci-deploy
```
::

Also verify `sudo -l -U ci` — if a *later* rule in `/etc/sudoers` or `/etc/sudoers.d/` matches `ci` without `NOPASSWD`, **the last matching rule wins** in `sudoers` evaluation!

</details>
