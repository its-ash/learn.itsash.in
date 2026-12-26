---
title: "17 — Containers & Namespaces"
description: "Namespaces, cgroups, Docker/Podman, multi-stage builds, rootless."
section: "Advanced"
tags: ["containers", "namespaces"]
---

# 17 — Containers & Namespaces

There is no such thing as a "container" object inside the Linux kernel source code. What we call a container is an ordinary Linux process wrapped in three kernel illusions: **namespaces** (controlling what the process *can see*), **cgroups** (controlling how much CPU/RAM/I/O it *can spend*), and **overlay filesystems + `pivot_root`** (swapping out its `/` directory tree). Under the hood, a pro knows that `nginx` inside Docker is just a regular host PID executing syscalls directly against the host kernel—which explains why containers start in milliseconds, why `nsenter` lets you debug distroless images from the host, and why a kernel exploit breaks every container on the node.

**Practice goal** · Inspect kernel namespace links directly, build lean cache-friendly container images, and lock down runtime privileges.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
readlink /proc/self/ns/pid
```
::

<details>
<summary>Check your reasoning</summary>

Prints the kernel inode identifier for the current process's PID namespace (e.g., `pid:[4026531836]`). Two processes are in the exact same namespace if and only if their `/proc/<pid>/ns/<type>` symlinks point to the same inode number—allowing ten containers to each have their own "PID 1" simultaneously.

</details>

## Containers vs Virtual Machines

Because containers share the host's running kernel instead of booting a guest OS over emulated hardware, they trade hardware-level isolation for near-zero runtime overhead:

| Dimension | Virtual Machine (KVM / Xen) | Linux Container (OCI / `runc`) |
|---|---|---|
| **Kernel** | Dedicated guest kernel per VM | Shared host Linux kernel |
| **Boot & Footprint** | Seconds; hundreds of MBs to GBs | Milliseconds; single process overhead |
| **Isolation Boundary** | Hardware CPU virtualization (`VT-x`/EPT) | Kernel namespaces + seccomp + capabilities |
| **Blast Radius** | Guest kernel panic stays inside VM | Host kernel vulnerability compromises host |

## Kernel Namespaces (`unshare` & `nsenter`)

Linux partitions global system resources across eight namespace types:

| Namespace | `/proc/<pid>/ns/` | What the Process Sees as "Its Own" |
|---|---|---|
| **PID** | `pid` | Isolated process tree starting at PID `1` |
| **Network** | `net` | Dedicated `lo`/veth interfaces, routing table, firewall, ports |
| **Mount** | `mnt` | Independent mount table & root filesystem (`pivot_root`) |
| **User** | `user` | Remapped UIDs/GIDs (UID `0` inside → unprivileged UID `100000` on host) |
| **UTS / IPC / Cgroup / Time** | `uts`, `ipc`, `cgroup`, `time` | Hostname, shared memory, cgroup root view, monotonic clock offset |

Spin up a raw "container" from scratch in one line without Docker using `unshare` (`--map-root-user` gives you root inside a user namespace without needing `sudo`!):

::code-wrapper{language="bash"}
```bash
unshare --user --map-root-user --pid --mount-proc --uts --fork bash -c '
  hostname tinybox && echo "Hostname: $(hostname), My PID: $$" && ps -ef
'
```
::

Conversely, when a minimal **distroless** production container has no `/bin/sh`, `curl`, or `ss` installed inside it, enter its network/mount namespaces directly from the host using your host binaries via `nsenter`:

::code-wrapper{language="bash"}
```bash
PID=$(docker inspect -f '{{.State.Pid}}' api-container)
sudo nsenter -t "$PID" -n ss -tulpn   # runs host's ss inside container's network stack!
```
::

## Cgroups v2 & Runtime Architecture

While namespaces hide neighbors, **cgroups v2** (`/sys/fs/cgroup/`) enforce hard ceilings so one runaway container cannot OOM-kill the host:

::code-wrapper{language="bash"}
```bash
stat -fc %T /sys/fs/cgroup/                 # "cgroup2fs" confirms unified cgroups v2
cat /sys/fs/cgroup/cgroup.controllers       # e.g., cpuset cpu io memory pids
```
::

Modern container engines stack cleanly on OCI standards:
- **`runc` / `crun`**: Low-level CLI that calls `clone()` (namespaces), writes cgroups, applies `seccomp`, and `exec`s your binary.
- **`containerd`**: Background lifecycle & image-layer daemon used by Docker and Kubernetes.
- **`docker` vs `podman`**: Docker talks to a root `dockerd` daemon; **Podman** is daemonless and runs **rootless** by default via `user` namespaces (if a Podman container escapes, the attacker only has an unprivileged user UID on the host).

## Image Layer Caching & Multi-Stage Builds

Every `FROM`, `COPY`, and `RUN` instruction creates an immutable content-addressed filesystem layer. If *any* byte in a `COPY` step changes, the build cache invalidates that layer **and every layer below it**.

**❌ Naive**: Shipping the full `800 MB` compiler toolchain in production and copying all source files *before* installing dependencies (busting cache on every 1-line edit).

**✅ Pro**: Copy lockfiles first so dependency downloads stay cached, compile a static binary, and copy *only* the binary into a tiny runtime stage (`~10 MB`) running as a non-root user.

::code-wrapper{language="dockerfile"}
```dockerfile
FROM golang:1.23-alpine AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /out/server ./cmd/server

FROM alpine:3.20
RUN adduser -D -u 10001 appuser
USER appuser
COPY --from=builder /out/server /usr/local/bin/server
ENTRYPOINT ["/usr/local/bin/server"]
```
::

## Hardened Production Runtime & Persistent Volumes

A container's writable overlay layer vanishes forever on `docker rm`. Store stateful data exclusively in named volumes (`-v pgdata:/var/lib/postgresql/data`), pin immutable image tags/digests (never `:latest`), and strip runtime capabilities to zero:

::code-wrapper{language="bash"}
```bash
docker run -d --name api \
  -p 127.0.0.1:8080:8080 \
  --user 10001:10001 \
  --read-only --tmpfs /tmp:rw,noexec,nosuid \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --memory 512m --cpus 1.0 --pids-limit 128 \
  myorg/api:1.4.2
```
::

## 💡 Tips & Tricks

- **Safety**: Bind internal container ports to localhost (`-p 127.0.0.1:5432:5432`) behind Nginx/Caddy — bare `-p 5432:5432` binds `0.0.0.0` and bypasses UFW via Docker's `iptables` NAT rules!
- **Performance**: Always commit a `.dockerignore` excluding `.git`, `node_modules`, `target`, and `.env` — prevents sending gigabytes of build context to the engine and stops secrets from leaking into image layers.
- **Idiom**: Use exec-form JSON arrays (`ENTRYPOINT ["/usr/local/bin/server"]`), never shell-form strings (`ENTRYPOINT /usr/local/bin/server`) — shell-form wraps your app in `/bin/sh -c` as PID 1, which swallows `SIGTERM` and causes 10-second `SIGKILL` timeouts on `docker stop`!
- **Safety**: Prefer `podman` rootless containers or explicit `--user 10001:10001` — without user namespaces, UID `0` inside a container is literal UID `0` (host root) if a mount or kernel escape occurs.
- **Debug**: Run `docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}' <container>` after a mysterious crash — exit code `137` (`128 + 9`) with `OOMKilled=true` proves the container hit its `--memory` cgroup ceiling.

## ⚠️ Edge Cases & Gotchas

- **`:latest` Drift**: `nginx:latest` is just a mutable string tag, not a version guarantee; pin exact versions (`nginx:1.27.2`) or SHA-256 digests (`nginx@sha256:...`) so staging and prod run identical bytes.
- **`musl` vs `glibc` Crashes on Alpine**: Precompiled C/Python/Node native binaries built against `glibc` fail on Alpine (`musl` libc) with a baffling `exec: no such file or directory` error (referring to the missing `/lib64/ld-linux-x86-64.so.2` dynamic linker!). Use `debian:bookworm-slim` when `glibc` is required.
- **Secrets Deleted in Later `RUN` Layers Still Exist**: Running `COPY secret.key /tmp/` in layer 3 and `RUN rm /tmp/secret.key` in layer 4 leaves `secret.key` permanently readable inside layer 3's tar archive! Use `RUN --mount=type=secret` (BuildKit) instead.
- **Default Bridge Has No Container DNS**: Containers on Docker's default `bridge` network cannot resolve each other by container name; create a user-defined bridge (`docker network create appnet`) or use Compose.
- **PID 1 Zombie Reaping**: Inside a PID namespace, PID 1 is responsible for reaping orphaned child processes; if your app spawns subprocesses without `wait()`, pass `--init` (`tini`) so zombies don't exhaust `--pids-limit`.

## 🔍 Spot the Bug

A team deploys a Node.js API container. Whenever Kubernetes or `docker stop` rolls out an update, the container ignores shutdown for 10 full seconds before being violently killed (`ExitCode 137`), dropping in-flight HTTP requests:

::code-wrapper{language="dockerfile"}
```dockerfile
FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
USER node
CMD node server.js
```
::

`server.js` properly listens for `process.on('SIGTERM', ...)`, yet the handler never fires on `docker stop`. Why, and what 1-line fix solves it?

<details>
<summary>Answer</summary>

`CMD node server.js` uses **shell form**, so the runtime executes `/bin/sh -c "node server.js"` as **PID 1**. Standard `/bin/sh` (`dash` on Debian) does **not** forward `SIGTERM` signals to child processes! `docker stop` sends `SIGTERM` to PID 1 (`/bin/sh`), `node` never receives it, and 10 seconds later Docker sends `SIGKILL` (`137`).

Switch `CMD` to **JSON exec form** so `node` itself runs as PID 1 (or pass `--init` / `tini`):

::code-wrapper{language="dockerfile"}
```dockerfile
CMD ["node", "server.js"]
```
::

</details>
