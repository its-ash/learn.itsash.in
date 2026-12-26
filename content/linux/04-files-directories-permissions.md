---
title: "04 — Files, Directories & Permissions"
description: "Special bits, ACLs, capabilities, `umask`, setgid directories."
section: "Foundations"
tags: ["files", "directories", "permissions"]
---

# 04 — Files, Directories & Permissions

Every "Permission denied" error in Linux boils down to a deterministic kernel check comparing your process's effective UID, GIDs, and capabilities against the mode bits on **every directory in the path** down to the target inode. Beginners panic and slap `chmod -R 777` onto broken folders — opening massive security holes while often *still* failing to fix team collaboration or parent-directory traversal. A pro treats permissions with surgical precision: traversal (`x`) vs listing (`r`) on directories, `setgid` + default ACLs for shared folders, and targeted Linux capabilities instead of `setuid root`.

**Practice goal** · Diagnose path-level permission denials and configure least-privilege shared directories and service binaries.

## Quick prediction

A folder `secret_dir` has mode `0444` (`dr--r--r--`), and inside it sits `notes.txt` with mode `0644` (`-rw-r--r--`). As a non-root user, what happens when you run `ls secret_dir` vs `cat secret_dir/notes.txt`?

::code-wrapper{language="bash"}
```bash
mkdir secret_dir && echo "hello" > secret_dir/notes.txt
chmod 0444 secret_dir
ls secret_dir/
cat secret_dir/notes.txt
```
::

<details>
<summary>Check your reasoning</summary>

`ls secret_dir/` prints the filename `notes.txt` (often alongside `ls: cannot access 'secret_dir/notes.txt': Permission denied` if `ls` tries to `stat` it), and `cat secret_dir/notes.txt` fails with **`Permission denied`**! On a **directory**, `r` only lets you read the list of filenames; **`x` (execute/traverse)** is required to enter the directory or access *any* inode inside it.

</details>

## File vs Directory Permission Bits

Every inode stores permissions for three classes — **User/Owner (`u`)**, **Group (`g`)**, and **Others (`o`)** — each formed by summing octal bits **`r=4`**, **`w=2`**, and **`x=1`**. Crucially, those three bits mean completely different things on a regular file vs a directory:

| Bit | Octal | On a Regular File | On a Directory |
|---|---|---|---|
| **`r`** | `4` | Read file byte contents (`cat`, `cp`) | List entry names inside (`ls`) |
| **`w`** | `2` | Modify or truncate file contents | **Create, delete, or rename** files inside (requires `x` too!) |
| **`x`** | `1` | Execute as a program / script | **Traverse / search**: `cd` into it or open known paths through it |

Notice a critical security rule from that table: **deleting a file checks `w` + `x` on the parent directory, NOT `w` on the file itself!** Even a `0400` root-owned file inside a user-writable directory can be deleted by that user unless the sticky bit (`+t`) is set.

Standard production modes to know by heart:

::code-wrapper{language="bash"}
```bash
chmod 0644 config.yaml      # rw-r--r-- : world-readable config / static asset
chmod 0600 ~/.ssh/id_ed25519 # rw------- : private key or secret (.env)
chmod 0755 deploy.sh        # rwxr-xr-x : executable script or public directory
chmod 0700 ~/.ssh           # rwx------ : private directory (SSH refuses looser modes!)
```
::

### ❌ Naive vs ✅ Pro: Recursive `chmod` Without Breaking Directories

❌ **Naive**: Running octal `chmod -R 644 /var/www/html` strips the `x` traversal bit from every subdirectory, immediately breaking web servers and `cd`!

✅ **Pro**: Use **capital `X`** in symbolic mode (`u=rwX,go=rX`), which applies `x` **only to directories** (and files already executable) while keeping plain files `644`:

::code-wrapper{language="bash"}
```bash
chmod -R u=rwX,go=rX /var/www/html
```
::

## The Three Special Bits (`4000`, `2000`, `1000`)

A fourth leading octal digit controls three specialized kernel behaviors:

| Bit | Octal | Symbolic | `ls -l` Indicator | Primary Production Use |
|---|---|---|---|---|
| **Setuid** | `4000` | `u+s` | `rwsr-xr-x` (`S` if no `x`) | Binary executes with file **owner's UID** (e.g., `/usr/bin/sudo`). Ignored on shell scripts! |
| **Setgid** | `2000` | `g+s` | `rwxrwsr-x` (`S` if no `x`) | On directories: new files/subdirs **inherit the directory's group** automatically |
| **Sticky** | `1000` | `+t` | `rwxrwxrwt` (`T` if no `x`) | On shared dirs (`/tmp` = `1777`): users can only **delete/rename files they own** |

Audit any server for potentially dangerous `setuid` or `setgid` binaries in one sweep:

::code-wrapper{language="bash"}
```bash
find / -xdev \( -perm -4000 -o -perm -2000 \) -type f 2>/dev/null
```
::

## `umask` — How New Files Get Their Default Mode

When a program creates a new file, it passes base permissions `0666` for regular files (never `0777`!) and `0777` for directories, and the kernel masks off bits defined in the process's **`umask`** (`effective_mode = base & ~umask`):

| `umask` | New Regular File (`0666 & ~umask`) | New Directory (`0777 & ~umask`) | When to Use |
|---|---|---|---|
| `0022` | `0644` (`rw-r--r--`) | `0755` (`rwxr-xr-x`) | Standard distro default |
| `0027` | `0640` (`rw-r-----`) | `0750` (`rwxr-x---`) | Hardened servers (zero access for "others") |
| `0077` | `0600` (`rw-------`) | `0700` (`rwx------`) | Secret generation scripts, key material |

Wrap sensitive file creation in a subshell `umask 077` so the secret file is born `0600` atomically — eliminating the race-condition window between `touch` and `chmod 600`:

::code-wrapper{language="bash"}
```bash
(umask 077 && printf 'DB_PASS=%s\n' "$SECRET" > /etc/myapp.env)
```
::

## POSIX ACLs & Collaborative Team Directories

Standard Unix permissions only support **one** owner and **one** group. POSIX Access Control Lists (`setfacl` / `getfacl`) attach fine-grained per-user and per-group rules — plus **default ACLs (`-d`)** that override a user's restrictive `022` `umask` inside shared team folders:

::code-wrapper{language="bash"}
```bash
sudo mkdir -p /srv/releases
sudo chown root:devs /srv/releases
sudo chmod 2770 /srv/releases                  # 2 = setgid (inherit 'devs' group)
sudo setfacl -d -m g:devs:rwX /srv/releases    # New files auto-get group rw regardless of umask!
sudo setfacl -m u:ci-bot:r-X /srv/releases     # Grant read-only access to ci-bot specifically
getfacl /srv/releases                          # Inspect active & default ACLs (+ in ls -l)
```
::

## Linux File Capabilities — Modern Least Privilege

Historically, if a web server binary needed to bind port `80` or `443` (privileged ports `< 1024`), admins ran it as `root` or made it `setuid root` — handing an attacker total machine takeover on any vulnerability. **File capabilities** grant *one* surgically scoped privilege (`cap_net_bind_service`, `cap_net_raw` for `ping`) to an unprivileged binary:

::code-wrapper{language="bash"}
```bash
sudo setcap 'cap_net_bind_service=+ep' /usr/local/bin/myserver
getcap /usr/local/bin/myserver        # Verify capability xattr
sudo setcap -r /usr/local/bin/myserver # Strip all capabilities
```
::

## 💡 Tips & Tricks

- **Debug**: Run `namei -l /var/www/app/public/index.html` whenever a service hits a mysterious `Permission denied`. `namei -l` prints the owner, group, and `rwx` bits of **every parent directory from `/` downward**, instantly exposing when `/home/deploy` (`0700`) is blocking `nginx` from reaching `/home/deploy/app` (`0755`).
- **Idiom**: Deploy scripts and binaries with `install -o root -g root -m 0755 ./mytool /usr/local/bin/mytool` instead of `cp` + `chown` + `chmod` — `install` sets ownership and exact permissions atomically while ignoring `umask`.
- **Safety**: Copy backups with `cp -a` (archive) or `rsync -aAX` (`-A` preserves ACLs, `-X` preserves extended attributes including file capabilities!). Plain `cp` silently strips both ACLs and `setcap` capabilities.
- **Idiom**: Use `chown alice: file` (trailing colon with empty group) as shorthand to set both owner *and* Alice's primary login group in one step.

## ⚠️ Edge Cases & Gotchas

- **Safety**: Never fix team access with `chmod 777` — any local user or compromised low-privilege container/daemon on the host can overwrite scripts or delete files there. Use `chmod 2770` + `setfacl -d`.
- **Security**: Linux intentionally ignores the `setuid` bit (`chmod u+s`) on interpreted scripts (`#!/bin/bash`, `#!/usr/bin/env python3`) to prevent kernel race-condition exploits. Use a tightly scoped `/etc/sudoers.d/` rule instead.
- **Debug**: An uppercase `S` or `T` in `ls -l` (like `rwSr--r--` or `rwxrwxrwT`) means the special bit (`setuid`/`setgid`/`sticky`) is set **without** the underlying `x` execute/traverse bit — almost always a misconfiguration!
- **Debug**: When a file has POSIX ACLs (`+` at the end of `-rw-rw-r--+`), the middle group bits shown by `ls -l` actually display the **ACL mask** (maximum effective rights for named users/groups), not just the owning group! And running `chmod 640 file` modifies that ACL mask, potentially revoking your `setfacl` rules. Check `getfacl file` whenever you see `+`.

## 🔍 Spot the Bug

An engineer runs `nginx` (as user `www-data`) to serve static assets stored inside `/home/deploy/site/index.html`. To give `nginx` access, they run:

::code-wrapper{language="bash"}
```bash
chmod -R 0755 /home/deploy/site
```
::

Yet `nginx` still logs `13: Permission denied` when opening `/home/deploy/site/index.html`. Why did `chmod -R 0755` fail, and how do you confirm and fix it cleanly?

<details>
<summary>Answer</summary>

On modern Ubuntu/Debian/RHEL distros, user home directories (`/home/deploy`) are created with mode `0700` or `0750` (`drwx------`). Even though `/home/deploy/site` and `index.html` are `0755`, the kernel walks `/` → `/home` → **`/home/deploy`** → `site` → `index.html` and rejects `www-data` at `/home/deploy` for lacking the **`x` traversal bit**!

Confirm instantly with `namei -l`:

::code-wrapper{language="bash"}
```bash
sudo -u www-data namei -l /home/deploy/site/index.html
```
::

**Best Production Fix**: Move served web assets out of a private user home directory into `/srv/site` or `/var/www/site` with `0755` hierarchy. (If it *must* stay under `/home/deploy`, grant `www-data` traverse-only ACL access on `/home/deploy` without exposing directory listings: `setfacl -m u:www-data:--x /home/deploy`.)

</details>
