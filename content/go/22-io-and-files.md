---
title: "22 — I/O, Files & the io Package"
description: "`io.Reader`/`Writer` composition, `io.Copy`, `bufio.Scanner`, file durability (`Sync`/`Close`), `io.Pipe`."
section: "Advanced"
tags: ["io", "files"]
---

# 22 — I/O, Files & the io Package

Nearly every byte moving through a Go program — TCP sockets, HTTP bodies, TLS records, gzip archives, SHA-256 hashers, and disk files — speaks two tiny one-method interfaces: `io.Reader` and `io.Writer`. Because everything implements those exact signatures, you can snap decompression, hashing, rate-limiting, and disk persistence together like Unix pipes without ever loading a multi-gigabyte payload into RAM. Under the hood, callers allocate the byte slice buffer (`p []byte`) and pass it *into* `Read(p)`, keeping buffer memory on the stack or reused across loop iterations instead of heap-allocating per read.

**Practice goal** · Stream arbitrary byte sources safely while honoring partial reads, write durability, and path confinement.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
n, err := r.Read(buf)
```
::

<details>
<summary>Check your reasoning</summary>

`r.Read(buf)` is explicitly allowed to return **`n > 0` AND `err == io.EOF` in the exact same call** (on the final chunk). Always process `buf[:n]` *before* checking `if err != nil`!

</details>

## The `io.Reader` & `io.Writer` Contracts

Understanding the exact invariants of `Read` and `Write` separates rock-solid streaming services from flaky network code that corrupts payloads under packet fragmentation:

| Method | Signature | Caller / Implementer Contract |
|---|---|---|
| `io.Reader` | `Read(p []byte) (n int, err error)` | May return `0 <= n <= len(p)`. `n < len(p)` with `err == nil` is normal (network packet arrived partially). **Process `p[:n]` before `err`**. |
| `io.Writer` | `Write(p []byte) (n int, err error)` | Must write all `len(p)` bytes; if `n < len(p)`, it **must** return a non-nil `err` (`io.ErrShortWrite` if broken). Must not mutate `p`. |

**❌ Naive Beginner Read (Drops Final Chunk & Assumes Full Buffer)**

::code-wrapper{language="go"}
```go
buf := make([]byte, 1024)
n, err := r.Read(buf)
if err != nil { return err } // ❌ drops buf[:n] if Read returned (50, io.EOF)!
use(buf)                     // ❌ reads 974 trailing zero/garbage bytes if n == 50!
```
::

**✅ Pro Fix (`io.ReadFull` for Fixed Headers, or `p[:n]` First)**

::code-wrapper{language="go"}
```go
header := make([]byte, 16)
if _, err := io.ReadFull(r, header); err != nil { // loops until all 16 bytes arrive
	return err
}
```
::

**Why**: TCP sockets return whatever bytes are currently sitting in the kernel socket buffer (`n < len(p)`), and readers may return `(n, io.EOF)` together; `io.ReadFull` loops `Read` until the slice is filled or returns `io.ErrUnexpectedEOF`.

## Zero-Allocation Streaming with `io.Copy` & `LimitReader`

`io.Copy(dst, src)` transfers an entire stream using a reusable 32 KiB buffer — and automatically upgrades to kernel zero-copy (`sendfile` / `copy_file_range` via `io.WriterTo` / `io.ReaderFrom`) when copying between files and sockets!

Always cap untrusted streams (like HTTP uploads) with `io.LimitReader` or `http.MaxBytesReader` so an attacker cannot exhaust disk or RAM:

::code-wrapper{language="go"}
```go
func saveUpload(dst io.Writer, body io.Reader) (int64, error) {
	const maxBytes = 10 << 20 // 10 MiB hard cap
	n, err := io.Copy(dst, io.LimitReader(body, maxBytes+1))
	if n > maxBytes {
		return n, errors.New("payload exceeds 10 MiB limit")
	}
	return n, err
}
```
::

Reading `maxBytes + 1` lets you distinguish an exact 10 MiB payload from a truncated >10 MiB payload.

## `bufio.Scanner` & The 64 KiB Token Trap

**❌ Naive Scanner on Log / NDJSON Files**

::code-wrapper{language="go"}
```go
s := bufio.NewScanner(f)
for s.Scan() {
	handle(s.Text())
} // ❌ silently stops mid-file if a line exceeds 64 KiB and s.Err() isn't checked!
```
::

**✅ Pro Fix (Explicit Max Buffer + `s.Err()`)**

::code-wrapper{language="go"}
```go
s := bufio.NewScanner(f)
s.Buffer(make([]byte, 64<<10), 4<<20) // 64 KiB initial, grow up to 4 MiB max line
for s.Scan() {
	handle(s.Bytes()) // zero-string-alloc view of current token buffer
}
if err := s.Err(); err != nil {
	return fmt.Errorf("scan: %w", err) // catches bufio.ErrTooLong & I/O failures
}
```
::

**Why**: `bufio.Scanner` defaults `MaxScanTokenSize` to `65536` bytes (64 KiB) and halts the `for s.Scan()` loop returning `false` on *both* `io.EOF` and errors — only `s.Err()` reveals `bufio.ErrTooLong`.

## File Durability & Path Confinement (`os.Root`)

**❌ Naive File Write (`defer f.Close()` Loses Write Errors)**

::code-wrapper{language="go"}
```go
func writeReport(path string, data []byte) error {
	f, err := os.Create(path)
	if err != nil { return err }
	defer f.Close() // ❌ flush/close errors (ENOSPC, NFS write fail) are discarded!
	_, err = f.Write(data)
	return err
}
```
::

**✅ Pro Fix (Explicit `Sync` + Checked `Close` + `os.Root`)**

::code-wrapper{language="go"}
```go
func writeSafe(baseDir, relPath string, data []byte) (err error) {
	root, err := os.OpenRoot(baseDir) // Go 1.24+: blocks ../ and symlink escapes!
	if err != nil { return err }
	defer root.Close()
	f, err := root.Create(relPath)
	if err != nil { return err }
	defer func() { err = errors.Join(err, f.Close()) }()
	if _, err := f.Write(data); err != nil { return err }
	return f.Sync() // flush OS page cache to physical storage
}
```
::

**Why**: `f.Write` only copies bytes into the OS kernel page cache (or NFS client buffer); `f.Sync()` forces `fsync` to disk, checking `f.Close()` catches delayed flush errors, and Go 1.24's `os.Root` confines file syscalls at the OS descriptor level (`openat2` / `O_RESOLVE_BENEATH`) to defeat TOCTOU symlink traversal attacks.

## Composing Pipelines (`TeeReader`, `MultiWriter`, `io.Pipe`)

Hash a stream *while* gzip-decompressing it in a single pass with `io.TeeReader`:

::code-wrapper{language="go"}
```go
h := sha256.New()
tee := io.TeeReader(src, h) // every byte read from tee is also written to h
gz, err := gzip.NewReader(tee)
if err != nil { return err }
defer gz.Close()
_, err = io.Copy(dst, gz)
sum := h.Sum(nil) // SHA-256 of the compressed stream, zero extra passes!
```
::

When an API demands an `io.Reader` (e.g., `http.NewRequest`) while your producer expects an `io.Writer` (e.g., `json.NewEncoder`), bridge them in memory with `io.Pipe`:

::code-wrapper{language="go"}
```go
pr, pw := io.Pipe()
go func() {
	pw.CloseWithError(json.NewEncoder(pw).Encode(payload))
}()
req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, pr)
```
::

`pw.CloseWithError(err)` closes cleanly with `io.EOF` when `err == nil`, or surfaces the encoding error directly to the reader if `Encode` fails!

## 💡 Tips & Tricks

- **Performance**: Use `s.Bytes()` instead of `s.Text()` inside `bufio.Scanner` loops when parsing numbers or JSON to avoid allocating a heap `string` per line (copy the bytes if retaining past the next `Scan()`).
- **Security**: Use `os.OpenRoot(dir)` (Go 1.24+) instead of `filepath.Clean` string checks whenever opening user-supplied filenames — string checks remain vulnerable to symlink swaps on disk.
- **Safety**: For atomic config/state updates on POSIX filesystems, write + `Sync()` + `Close()` a temporary file in the same directory (`os.CreateTemp(dir, ".tmp-*")`), then `os.Rename(tmp, target)`.
- **Idiom**: Drain and close `http.Response.Body` (`_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096)); resp.Body.Close()`) if exiting early so `net/http` can reuse the keep-alive TCP connection.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`Scanner.Bytes()` aliasing)**: The slice returned by `scanner.Bytes()` points directly into the scanner's internal buffer and is **overwritten** on the next `scanner.Scan()` call! Call `slices.Clone(s.Bytes())` if storing it in a slice or sending it over a channel.
- **Gotcha (`io.ReadAll` OOM bomb)**: Calling `io.ReadAll(r)` on an unbounded HTTP request or large file buffers everything in contiguous RAM (reallocating and copying slices as it grows). Stream with `io.Copy`, `json.NewDecoder`, or wrap in `io.LimitReader`.
- **Gotcha (Same-goroutine `io.Pipe` deadlock)**: `io.Pipe` has **zero internal buffer** — every `pw.Write` blocks until `pr.Read` consumes all bytes. Writing and reading on the same goroutine deadlocks instantly.
- **Gotcha (Unflushed `bufio.Writer` / `gzip.Writer`)**: Wrapping a file in `bw := bufio.NewWriter(f)` or `gz := gzip.NewWriter(f)` buffers trailing bytes (and gzip footers) in Go memory. Forgetting `bw.Flush()` or `gz.Close()` *before* `f.Close()` silently truncates the output file!

## 🔍 Spot the Bug

Why does every element in `lines` end up containing the **last line** of the file (or garbled overlapping bytes)?

::code-wrapper{language="go"}
```go
func collectLines(r io.Reader) ([][]byte, error) {
	var lines [][]byte
	s := bufio.NewScanner(r)
	for s.Scan() {
		lines = append(lines, s.Bytes())
	}
	return lines, s.Err()
}
```
::

<details>
<summary>Answer</summary>

`s.Bytes()` does **not** allocate a new slice — it returns a sub-slice view into `Scanner`'s single reusable internal byte buffer! Every subsequent `s.Scan()` overwrites the exact backing array that previous elements in `lines` point to.

Clone each line before storing it across iterations:

::code-wrapper{language="go"}
```go
for s.Scan() {
	lines = append(lines, slices.Clone(s.Bytes()))
}
```
::

</details>

## 📚 What's Next

→ [23 — Encoding: JSON, CSV, gob](/go/23-encoding) — struct tags, `omitempty` vs `omitzero`, float64 precision loss, streaming decoders, CSV flushing, and `gob`.
