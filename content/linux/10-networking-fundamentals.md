---
title: "10 — Networking Fundamentals"
description: "`ip`, routing, DNS, `ss`, `curl`, SSH tunnels, `rsync`, firewalls."
section: "Intermediate"
tags: ["networking", "fundamentals"]
---

# 10 — Networking Fundamentals

Every network failure on Linux boils down to one of four layers: **Link/Interface (`ip link`/`ip addr`) → Routing (`ip route`) → Name Resolution (NSS + DNS) → Socket/Firewall (`ss` + `nftables`/UFW)**. Pros never guess "the network is flaky" — they isolate the exact layer where a packet drops, distinguish instant `Connection refused` (`RST`) from hanging `Connection timed out` (`DROP`), and verify listening bind addresses (`127.0.0.1` vs `0.0.0.0`).

**Practice goal** · Observe how NSS resolves dual-stack (`IPv6` vs `IPv4`) hostnames differently from raw DNS tools.

## Quick prediction

Your Node/Go server binds purely to `127.0.0.1:3000`, yet `curl http://localhost:3000` fails intermittently or falls back after a delay. What does this command reveal?

::code-wrapper{language="bash"}
```bash
getent ahosts localhost
```
::

<details>
<summary>Check your reasoning</summary>

`getent ahosts` runs the exact glibc Name Service Switch (`NSS`) lookup your applications use, often returning IPv6 `::1` **first** ahead of `127.0.0.1`. If your service only bound IPv4 `127.0.0.1:3000`, clients trying `[::1]:3000` hit `ECONNREFUSED` before retrying IPv4 (or failing outright).

</details>

## Interfaces & Routing (`iproute2`)

Forget deprecated `ifconfig` and `netstat` (from the 1990s `net-tools` package, which misses secondary CIDR addresses and namespaces). Modern Linux speaks `ip` and `ss`:

::code-wrapper{language="bash"}
```bash
ip -br link                      # L2 interface state (UP, DOWN, LOWER_UP carrier)
ip -br addr                      # L3 IPv4/IPv6 CIDR addresses per interface
ip route                         # kernel routing table (default gateway + local subnets)
ip route get 1.1.1.1             # exact egress interface + source IP chosen for 1.1.1.1!
```
::

`ip route get <dest>` is a superpower on multi-homed hosts (VPN + Docker + eth0): it asks the kernel's routing engine which interface, gateway, and source IP a packet to `<dest>` will actually take.

Temporary `ip addr add` / `ip route add` commands vanish on reboot; persist configuration in `/etc/netplan/*.yaml` (Ubuntu — test safely with `sudo netplan try`, which auto-reverts in 120s if you lose SSH!) or `nmcli` (RHEL/Rocky).

## Sockets & Listening Ports (`ss`)

When a service isn't reachable, check **if** it is listening and **which IP** it bound to:

::code-wrapper{language="bash"}
```bash
sudo ss -tulpn                   # TCP/UDP (-tu), listening (-l), PID/process (-p), numeric (-n)
ss -tan state time-wait | wc -l  # count sockets in TIME-WAIT
ss -ti dst 10.0.1.25             # live TCP RTT, cwnd, and retransmits to a backend!
```
::

| `Local Address:Port` in `ss -tlnp` | Who Can Connect? |
|---|---|
| `127.0.0.1:5432` or `[::1]:5432` | **Localhost only** — external packets to `eth0` are rejected! |
| `10.0.1.15:5432` | Only traffic arriving for that specific private interface IP |
| `0.0.0.0:80` or `*:80` / `[::]:80` | All IPv4 (and dual-stack IPv6 if `IPV6_V6ONLY=0`) interfaces |

## DNS: `dig` vs `getent` vs `systemd-resolved`

### ❌ Naive vs ✅ Pro: `dig` Bypasses `/etc/hosts` and NSS!

A classic debugging trap occurs when `dig api.internal` returns `10.0.5.99`, yet `curl https://api.internal` hits `127.0.0.1`:

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: dig speaks raw UDP/TCP port 53 to DNS — it completely ignores /etc/hosts & NSS!
dig +short api.internal

# ✅ PRO: test BOTH the OS resolver path (NSS) and the upstream DNS server
getent ahosts api.internal       # follows /etc/nsswitch.conf (hosts: files resolve dns)
resolvectl query api.internal    # inspects systemd-resolved cache + split-DNS routing
```
::

Also never hand-edit `/etc/resolv.conf` if `ls -l /etc/resolv.conf` shows a symlink to `/run/systemd/resolve/stub-resolv.conf` (`127.0.0.53`) — `systemd-resolved` or `NetworkManager` will overwrite your edit on the next DHCP lease renewal.

## HTTP Probing with `curl`

Test endpoints, TLS handshakes, and origin servers (even before switching public DNS!) in single one-liners:

::code-wrapper{language="bash"}
```bash
# Print HTTP status + DNS/Connect/TLS/TTFB timing breakdown without body noise
curl -sS -o /dev/null -w "code=%{http_code} dns=%{time_namelookup}s tls=%{time_appconnect}s total=%{time_total}s\n" https://example.com

# Test a new server IP with full SNI + TLS cert validation BEFORE flipping DNS!
curl -i --resolve app.example.com:443:203.0.113.50 https://app.example.com/healthz
```
::

## SSH Bastions, Port Forwarding & `rsync`

Reach private subnets cleanly without copying private keys onto bastion hosts (`ssh -J` proxies end-to-end encrypted SSH from your laptop):

::code-wrapper{language="bash"}
```bash
ssh -J alice@bastion.example.com alice@10.0.2.15
# Tunnel local 127.0.0.1:15432 safely through bastion to private RDS 10.0.3.9:5432
ssh -N -L 127.0.0.1:15432:10.0.3.9:5432 alice@bastion.example.com
```
::

### ❌ Naive vs ✅ Pro: `rsync` Trailing Slash & Dry-Run (`-n`)

Prefer `rsync` over `scp` for resumable delta transfers, and memorize the **source trailing-slash rule** (and always dry-run `-n` whenever `--delete` is present!):

::code-wrapper{language="bash"}
```bash
# Trailing slash on source ("dist/") copies CONTENTS of dist into /var/www/app/
# Omitting slash ("dist") creates a nested /var/www/app/dist/ folder!
rsync -avzn --delete dist/ alice@web1:/var/www/app/   # -n = dry-run first!
rsync -avz  --delete dist/ alice@web1:/var/www/app/   # execute after verifying
```
::

## Firewalls (UFW / `firewalld` / `nftables`)

### ❌ Naive vs ✅ Pro: Don't Lock Yourself Out Over SSH

Enabling a default-deny ingress firewall before allowing TCP port 22 (or your custom SSH port) severs your remote session on the spot:

::code-wrapper{language="bash"}
```bash
# ✅ PRO (Ubuntu UFW): allow/rate-limit SSH FIRST, then enable
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw limit 22/tcp            # blocks IPs making >6 SSH attempts in 30s
sudo ufw allow 443/tcp
sudo ufw enable
```
::

On RHEL/Rocky with `firewalld`, always pair `--permanent` with `--reload` (without `--permanent`, rules vanish on reboot; with *only* `--permanent`, rules aren't active until `--reload`):

::code-wrapper{language="bash"}
```bash
sudo firewall-cmd --permanent --add-service=https
sudo firewall-cmd --reload && sudo firewall-cmd --list-all
```
::

## 💡 Tips & Tricks

- **Debug**: Memorize the TCP failure signature: **instant `Connection refused`** means a TCP `RST` came back (host is reachable, firewall allowed packet, nothing listening on that port — or `REJECT` rule); **60-second hang (`Connection timed out`)** means zero reply came back (firewall `DROP`, security group block, asymmetric route, or dead host).
- **Idiom**: Always pass `-n` (numeric) to `ss -tulpn`, `ip`, `tcpdump -nn`, and `mtr -n` during outages — broken reverse DNS will otherwise stall every diagnostic command for 5–30 seconds!
- **Performance**: Use `mtr -rwzc 20 <host>` (or `mtr --tcp -P 443 <host>` when ICMP is blocked) to catch intermittent packet loss at a specific router hop.
- **Debug**: Capture exact wire packets with `sudo tcpdump -ni eth0 'tcp port 443 and host 10.0.1.5' -c 20` — if `SYN` leaves `eth0` and zero `SYN-ACK` returns, the drop is upstream of your server.

## ⚠️ Edge Cases & Gotchas

- **Docker bypasses UFW and `firewalld` input rules!**: Publishing a container with `docker run -p 5432:5432` injects rules into the `DOCKER` / `FORWARD` NAT chains *ahead* of UFW's `INPUT` chain, exposing Postgres to the entire network! Bind local-only container ports explicitly: `-p 127.0.0.1:5432:5432`.
- **Ping (`ICMP`) failure does not prove a host is down**: Cloud security groups (AWS EC2, GCP) drop ICMP Echo by default. Probe actual TCP application ports with `nc -zv -w 3 host 443` or `curl`.
- **SSH tunnel `-L 8080:...` vs `-L 127.0.0.1:8080:...`**: If `GatewayPorts yes` is set, omitting `127.0.0.1:` can expose your tunnel port to everyone on your local Wi-Fi/LAN. Bind `127.0.0.1` explicitly.
- **Ephemeral port exhaustion under high outbound churn**: Calling an upstream API thousands of times per second without HTTP Keep-Alive fills ~28,000 ephemeral ports with `TIME-WAIT` sockets (`ss -s`), causing `Cannot assign requested address`. Reuse pooled Keep-Alive connections!
- **MTU black holes on VPNs/overlays**: WireGuard, VXLAN, and PPPoE shrink usable MTU below 1500 bytes (e.g., 1420). If `ping` and SSH banners work yet large `curl`/TLS responses freeze mid-handshake, test path MTU with `ping -M do -s 1392 <host>`.

## 🔍 Spot the Bug

An engineer deploys a database inside Docker on a public VPS, locks down the host with UFW so **only SSH and HTTPS** are allowed, and assumes port `5432` is private:

::code-wrapper{language="bash"}
```bash
sudo ufw default deny incoming
sudo ufw allow 22/tcp && sudo ufw allow 443/tcp && sudo ufw enable
docker run -d --name db -p 5432:5432 postgres:16
```
::

Ten minutes later, external scanners are brute-forcing `postgres` on `VPS_PUBLIC_IP:5432`. Why didn't `ufw default deny incoming` block port 5432?

<details>
<summary>Answer</summary>

`-p 5432:5432` defaults to `0.0.0.0:5432:5432`, and Docker rewrites destination NAT (`PREROUTING` → `FORWARD` chain) directly into the container bridge network — completely bypassing UFW's `INPUT` chain!

Unless external hosts truly need direct DB access, bind published container ports explicitly to loopback (`127.0.0.1`) or keep containers on an internal Docker bridge network with no `-p` flag at all:

::code-wrapper{language="bash"}
```bash
docker run -d --name db -p 127.0.0.1:5432:5432 postgres:16
```
::

</details>
