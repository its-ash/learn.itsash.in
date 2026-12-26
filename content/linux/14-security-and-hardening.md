---
title: "14 — Security & Hardening"
description: "UFW/firewalld, SELinux/AppArmor, fail2ban, auditd, capabilities."
section: "Advanced"
tags: ["security", "hardening"]
---

# 14 — Security & Hardening

A stock Linux install gives you a clean room with unlocked windows: services listen on public interfaces, password logins invite automated brute-force scanners, and any compromised root daemon owns the entire machine. Production hardening builds **defense in depth**—layering packet filters, key-only SSH, kernel Mandatory Access Control (SELinux/AppArmor), and fine-grained capabilities so a breach in one service cannot cascade into host takeover. Under the hood, a pro pictures security not as one magic firewall, but as stripping privileges at every boundary between the network socket and the kernel syscall table.

**Practice goal** · Predict file and directory permissions under the same mask and apply layered host hardening without locking yourself out.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
(umask 027 && touch secret.txt && mkdir secret_dir && ls -ld secret.txt secret_dir)
```
::

<details>
<summary>Check your reasoning</summary>

`umask 027` strips write from group (`2`) and all permissions from others (`7`). Regular files start from base `0666` (never executable by default), yielding `0640` (`-rw-r-----`), while directories start from `0777`, yielding `0750` (`drwxr-x---`). Running inside `(...)` isolates the mask change to a subshell.

</details>

## The Defense-in-Depth Stack

No single control stops an attacker. Production servers layer six independent defenses:

| Layer | Mechanism | What It Stops |
|---|---|---|
| **Attack surface** | Remove unused packages & close ports | Exploits against idle daemons |
| **Network boundary** | `ufw` / `firewalld` / `nftables` | Unauthorized port scans & lateral traffic |
| **Authentication** | Key-only SSH + `fail2ban` | Credential stuffing & brute-force floods |
| **Privilege split** | Linux capabilities (`setcap`) | Full root takeover from a port-binding binary |
| **Kernel MAC** | SELinux / AppArmor | Compromised root daemon reading `/etc/shadow` |
| **Audit & integrity** | `auditd` + AIDE + remote logs | Silent binary tampering & log wiping |

## Firewalling (`ufw` and `firewalld`)

A host firewall drops unsolicited inbound packets inside kernel `netfilter` hooks before user-space daemons ever see them.

**❌ Naive**: Enabling the firewall before allowing SSH immediately drops or blocks new SSH sessions.

::code-wrapper{language="bash"}
```bash
sudo ufw default deny incoming
sudo ufw enable   # Danger: port 22 is not allowed yet!
```
::

**✅ Pro**: Explicitly allow and rate-limit SSH *before* enabling default-deny rules, and scope database ports to private subnets.

::code-wrapper{language="bash"}
```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw limit 22/tcp                                  # rate-limit SSH brute force
sudo ufw allow 80,443/tcp                              # public HTTP/HTTPS
sudo ufw allow from 10.0.0.0/24 to any port 5432       # private subnet to Postgres
sudo ufw --force enable && sudo ufw status verbose
```
::

On RHEL, Rocky, and Fedora systems, `firewalld` manages runtime and `--permanent` rules separately—forgetting `--reload` leaves permanent rules inactive, while omitting `--permanent` loses rules on reboot:

::code-wrapper{language="bash"}
```bash
sudo firewall-cmd --zone=public --add-service=http --add-service=https --permanent
sudo firewall-cmd --reload
sudo firewall-cmd --list-all
```
::

## SSH Hardening & `fail2ban`

Password authentication over public SSH invites round-the-clock botnet dictionary attacks. Keep your current SSH terminal open as a lifeline, verify Ed25519 key login from a **second** terminal, and drop a clean config fragment into `/etc/ssh/sshd_config.d/`:

::code-wrapper{language="ini"}
```ini
# /etc/ssh/sshd_config.d/99-hardening.conf
PermitRootLogin no
PasswordAuthentication no
PubkeyAuthentication yes
MaxAuthTries 3
ClientAliveInterval 300
X11Forwarding no
```
::

Always validate syntax with `sshd -t` before reloading so a typo never kills the daemon on next boot:

::code-wrapper{language="bash"}
```bash
sudo sshd -t && sudo systemctl reload sshd
```
::

Pair SSH with `fail2ban` to watch auth logs and dynamically ban repeat offenders at the firewall. Always write overrides in `jail.local`—package updates overwrite `jail.conf`:

::code-wrapper{language="ini"}
```ini
# /etc/fail2ban/jail.local
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5
banaction = ufw

[sshd]
enabled = true
maxretry = 3
bantime = 6h
```
::

::code-wrapper{language="bash"}
```bash
sudo systemctl enable --now fail2ban
sudo fail2ban-client status sshd
sudo fail2ban-client set sshd unbanip 203.0.113.42
```
::

## Mandatory Access Control: SELinux & AppArmor

Standard Unix permissions are **Discretionary (DAC)**: if `nginx` runs as root (or owns a file), nothing stops a remote code execution bug from reading `/etc/shadow` or spawning shells. **Mandatory Access Control (MAC)** enforces kernel-level confinement policies even against UID `0`.

| System | Distro Family | Policy Mechanism | Modes |
|---|---|---|---|
| **SELinux** | RHEL / Fedora / Rocky | Extended inode security labels (`user:role:type:level`) | `enforcing`, `permissive`, `disabled` |
| **AppArmor** | Ubuntu / Debian / SUSE | File-path profiles in `/etc/apparmor.d/` | `enforce`, `complain`, `unconfined` |

**❌ Naive**: Turning off SELinux permanently (`SELINUX=disabled`) the moment a web server throws `Permission denied`.

**✅ Pro**: Switch temporarily to `permissive` (or check `ausearch`) to inspect AVC denials, then restore file labels with `restorecon`.

::code-wrapper{language="bash"}
```bash
getenforce                               # Enforcing / Permissive
sudo ausearch -m AVC -ts recent          # inspect exact SELinux denial
sudo restorecon -Rv /var/www/html/       # fix mislabeled web files
```
::

On Ubuntu/Debian, inspect loaded AppArmor profiles and toggle `complain` mode (log without blocking) when debugging a confined daemon:

::code-wrapper{language="bash"}
```bash
sudo aa-status
sudo aa-complain /etc/apparmor.d/usr.sbin.nginx
sudo aa-enforce /etc/apparmor.d/usr.sbin.nginx
```
::

## Linux Capabilities

Historically, binding port `80` or sending raw `ping` packets required UID `0` (full root) or a dangerous `setuid` root binary (`chmod u+s`). Kernel **capabilities** slice root's omnipotence into ~40 discrete privileges.

**❌ Naive**: `sudo chmod u+s /usr/local/bin/myapp` — any vulnerability in `myapp` gives the attacker complete root control.

**✅ Pro**: Grant only `cap_net_bind_service` on the binary so an unprivileged service user can bind low ports (`<1024`) with zero other root powers.

::code-wrapper{language="bash"}
```bash
sudo setcap 'cap_net_bind_service=+ep' /usr/local/bin/myapp
getcap /usr/local/bin/myapp
grep CapEff /proc/$$/status | awk '{print $2}' | xargs -I{} capsh --decode={}
```
::

## Kernel Auditing (`auditd`), File Integrity & `sysctl`

`auditd` hooks right into the kernel syscall exit path to record who touched sensitive files or ran `execve`, even if they try to hide shell history:

::code-wrapper{language="bash"}
```bash
sudo auditctl -w /etc/passwd -p wa -k identity_changes
sudo auditctl -w /etc/sudoers -p wa -k sudo_changes
sudo ausearch -k identity_changes -i
sudo aureport --auth --failed
```
::

For offline tamper detection across binaries and configs, initialize an **AIDE** cryptographic hash database right after provisioning and check it daily:

::code-wrapper{language="bash"}
```bash
sudo aideinit && sudo cp /var/lib/aide/aide.db.new /var/lib/aide/aide.db
sudo aide --check
```
::

Harden the kernel IP stack against SYN floods, spoofed source packets, and rogue ICMP redirects via `/etc/sysctl.d/`, then apply with `sudo sysctl --system`:

::code-wrapper{language="ini"}
```ini
# /etc/sysctl.d/99-network-hardening.conf
net.ipv4.ip_forward = 0
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.all.rp_filter = 1
net.ipv4.tcp_syncookies = 1
```
::

Keep vulnerability patches automatic and bound daemon file/process limits in `systemd` unit overrides so a runaway worker cannot fork-bomb the host:

::code-wrapper{language="bash"}
```bash
# Ubuntu automatic security patches (RHEL uses dnf-automatic.timer)
sudo apt install -y unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades
```
::

::code-wrapper{language="ini"}
```ini
# /etc/systemd/system/myapp.service.d/limits.conf
[Service]
LimitNOFILE=65536
LimitNPROC=4096
```
::

## 💡 Tips & Tricks

- **Safety**: Always edit sudoers with `sudo visudo` or `sudo visudo -f /etc/sudoers.d/ops` (mode `0440`) — `visudo` refuses to save syntax errors that would instantly brick `sudo` across the box.
- **Idiom**: Prefer drop-in config directories (`/etc/ssh/sshd_config.d/*.conf`, `/etc/sysctl.d/*.conf`, `/etc/sudoers.d/*`) over editing vendor main files so OS upgrades merge cleanly without interactive conflict prompts.
- **Safety**: Replace `setuid` root binaries with file capabilities (`setcap cap_net_bind_service=+ep`) or `systemd` `AmbientCapabilities=` so compromised services stay trapped under a non-root UID.
- **Debug**: When a daemon fails with `Permission denied` despite `0755` Unix permissions on RHEL/Rocky, run `sudo ausearch -m AVC -ts recent` immediately — moved files keep their old directory's SELinux context (`mv` preserves labels; `cp` inherits target directory labels).
- **Operations**: Ship `journald` and `auditd` logs off-host in real time — local logs on a root-compromised machine are untrustworthy because an attacker can truncate `/var/log`.

## ⚠️ Edge Cases & Gotchas

- **Lockout**: Running `sudo ufw enable` before `sudo ufw allow 22/tcp` (or custom SSH port) cuts off remote administration; always whitelist SSH first.
- **SSH Key Trap**: Setting `PasswordAuthentication no` before testing `ssh -i ~/.ssh/id_ed25519 user@host` from a second terminal locks you out if `~/.ssh` is `0777` (`sshd` silently rejects keys when `~/.ssh` is group/world-writable!).
- **Capabilities Reset on Overwrite**: File capabilities (`setcap`) are stored in extended inode attributes (`security.capability`); overwriting or recompiling the binary clears them, requiring `setcap` in your deploy step or `AmbientCapabilities=` in `systemd`.
- **Docker Bypasses UFW**: Docker manipulates `iptables`/`nftables` `nat` and `FORWARD` chains directly, exposing `-p 5432:5432` to the public internet even when `ufw` denies port `5432`! Bind local-only container ports to `127.0.0.1:5432:5432`.
- **`NOPASSWD: ALL` Privilege Escalation**: Granting passwordless sudo to all binaries turns any stolen developer shell or leaked CI token into instant root; scope `NOPASSWD` strictly to exact command paths without wildcards.

## 🔍 Spot the Bug

A web engineer moves a freshly uploaded static bundle from `/tmp/build/` into `/var/www/html/` on a Rocky Linux (SELinux `Enforcing`) server, fixes Unix ownership, and still gets `403 Forbidden` from Nginx:

::code-wrapper{language="bash"}
```bash
mv /tmp/build/index.html /var/www/html/index.html
sudo chown nginx:nginx /var/www/html/index.html
sudo chmod 0644 /var/www/html/index.html
```
::

Why does Nginx return `403 Forbidden` when Unix ownership and `0644` permissions are completely valid, and what one-liner fixes it?

<details>
<summary>Answer</summary>

`mv` preserves the source file's SELinux context from `/tmp` (`user_tmp_t`), which SELinux forbids `httpd_t` (Nginx) from reading—even when Unix owner and `0644` mode allow it! Had the engineer used `cp`, the new file would have inherited `/var/www/html`'s `httpd_sys_content_t` label automatically.

Fix the SELinux label on `/var/www/html` using `restorecon`:

::code-wrapper{language="bash"}
```bash
ls -Z /var/www/html/index.html          # reveals wrong user_tmp_t label
sudo restorecon -Rv /var/www/html/      # restores httpd_sys_content_t
```
::

</details>
