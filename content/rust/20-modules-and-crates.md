---
title: "20 — Modules & Crates"
description: "Visibility, paths, `use`, workspaces."
section: "Intermediate"
tags: ["modules", "crates"]
---

# 20 — Modules & Crates

As a codebase grows past a single file, unrestricted access to struct fields lets any caller break your invariants. Rust decouples the **module tree** (logical namespaces and privacy boundaries) from the **filesystem** (files exist only when declared with `mod`). Under the hood, a crate (`lib.rs` or `main.rs`) is the fundamental unit of `rustc` compilation—everything inside starts strictly private, letting you refactor internals freely while exposing a minimal public surface.

**Practice goal** · Expose a helper to sibling modules only.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
pub(crate) fn reset() {}
```
::

<details>
<summary>Check your reasoning</summary>

Makes `reset` callable from anywhere inside **this** crate, while keeping it completely invisible and unimportable to external downstream crates.

</details>

## Crates, Packages, and Visibility Levels

- **Crate**: One compilation target—either a library (`src/lib.rs`) or a binary (`src/main.rs`, `src/bin/*.rs`).
- **Package**: A directory with `Cargo.toml` containing at least one crate (at most one library, any number of binaries).
- **Module (`mod`)**: A privacy boundary inside a crate.

| Visibility | Who can access the item? |
|---|---|
| *(default)* | Current module **and** its child submodules |
| `pub(super)` | Parent module (and its descendants) |
| `pub(crate)` | Any module in the same crate, never external users |
| `pub` | Everyone (provided the enclosing module path is reachable) |

## Privacy Protects Struct Invariants

Even on a `pub struct`, fields default to **private**. One private field prevents outsiders from constructing or mutating the struct with `{ ... }` literals, forcing them through your validating constructor:

::code-wrapper{language="rust"}
```rust
mod shop {
    pub struct Item {
        pub name: String,
        price_cents: u32, // private!
    }
    impl Item {
        pub fn new(name: &str, price_cents: u32) -> Self {
            Self { name: name.into(), price_cents }
        }
        pub fn price_cents(&self) -> u32 { self.price_cents }
    }
}
```
::

By contrast, `pub enum` makes **every** variant public automatically—enums exist to be matched exhaustively:

::code-wrapper{language="rust"}
```rust
mod shop {
    pub enum Tier { Free, Pro } // both Free and Pro are public
}
let _t = shop::Tier::Pro;
```
::

## Paths (`crate`, `super`, `self`) and Re-exports (`pub use`)

Internal layout shouldn't leak into your callers' imports. Use `pub use` to flatten deep modules into an ergonomic top-level API:

::code-wrapper{language="rust"}
```rust
mod shop {
    pub struct Item { pub price: u32 }
    pub mod billing {
        use super::Item;
        pub fn total(items: &[Item]) -> u32 { items.iter().map(|i| i.price).sum() }
    }
    pub use billing::total; // callers write `shop::total`, not `shop::billing::total`
}
```
::

## Mapping Modules to Files

In modern Rust (no legacy `mod.rs` needed), `mod shop;` in `src/lib.rs` tells the compiler to load `src/shop.rs`, and submodules of `shop` live in `src/shop/*.rs`:

::code-wrapper{language="shell"}
```shell
src/
├── lib.rs            # contains: pub mod shop;
├── shop.rs           # contains: pub mod billing;
└── shop/
    └── billing.rs    # contents of crate::shop::billing
```
::

**❌ Naive**: Creating `src/utils.rs` and immediately writing `use crate::utils::helper;` fails—Rust ignores undeclared `.rs` files on disk!

**✅ Pro**: Declare `mod utils;` **once** in its parent (`lib.rs` or `main.rs`) to attach it to the module tree, then `use crate::utils::helper;` anywhere else:

::code-wrapper{language="rust"}
```rust
mod shop; // declares & compiles src/shop.rs (do this ONCE)

use crate::shop::total; // creates a local shortcut
```
::

## Resolving Name Clashes and Grouped Imports

Alias colliding names with `as`, and group shared prefixes cleanly:

::code-wrapper{language="rust"}
```rust
use std::collections::{HashMap, HashSet};
use std::fmt::Result as FmtResult;
use std::io::{self, Result as IoResult, Write};
```
::

When using an external crate (`cargo add rand`), remember that calling trait methods requires importing the trait into scope too:

::code-wrapper{language="rust"}
```rust
use rand::Rng; // required in scope to call .random_range(...)
```
::

## 💡 Tips & Tricks

- **Idiom**: Keep `src/main.rs` tiny (CLI arg parsing + calling `my_crate::run()`) and put real logic in `src/lib.rs` so integration tests and benchmarks can import it.
- **Idiom**: Default internal helpers to `pub(crate)` rather than `pub` so you don't accidentally commit to semver stability for implementation details.
- **Idiom**: Organize modules by **domain feature** (`auth`, `billing`, `orders`) rather than technical layer (`models`, `handlers`, `utils`).
- **Clarity**: Avoid `mod.rs` in new projects; prefer `src/shop.rs` alongside `src/shop/billing.rs` so editor tabs don't all say `mod.rs`.

## ⚠️ Edge Cases & Gotchas

- **Child sees parent**: A child module (`mod tests` inside `shop.rs`) can read **private** items of its parent module! Privacy walls face *outward* toward parents and outsiders, not inward toward children.
- **Orphaned files**: An undeclared `src/foo.rs` is not even syntax-checked by `cargo check` until a parent file has `mod foo;`.
- **`mod foo;` twice**: Writing `mod foo;` in two different files compiles `foo.rs` twice as two separate, incompatible modules with distinct types! Declare `mod` once; share via `use`.
- **Private-in-public (`E0446`)**: A `pub fn` cannot expose a private struct or error type in its parameter or return signature.
- **Trait visibility**: Importing a struct does **not** import the traits it implements—`File::write_all` fails until `use std::io::Write;` is in scope.

## 🔍 Spot the Bug

Why is the overdraft protection inside `Account::withdraw` completely ineffective?

::code-wrapper{language="rust"}
```rust
mod account {
    pub struct Account { pub balance: i64 }
    impl Account {
        pub fn withdraw(&mut self, amt: i64) -> Result<(), &'static str> {
            if amt > self.balance { return Err("insufficient funds"); }
            self.balance -= amt;
            Ok(())
        }
    }
}

fn main() {
    let mut acc = account::Account { balance: 50 };
    acc.balance -= 500;
}
```
::

<details>
<summary>Answer</summary>

Marking `pub balance: i64` lets any external module construct `Account { balance: -999 }` or mutate `acc.balance -= 500` directly, bypassing `withdraw` entirely (`acc.balance` becomes `-450`).

Drop `pub` from `balance` and expose a constructor plus a read-only getter:

::code-wrapper{language="rust"}
```rust
mod account {
    pub struct Account { balance: i64 }
    impl Account {
        pub fn new(balance: u32) -> Self { Self { balance: i64::from(balance) } }
        pub fn balance(&self) -> i64 { self.balance }
    }
}
```
::

</details>
