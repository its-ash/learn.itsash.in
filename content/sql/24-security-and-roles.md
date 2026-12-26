---
title: "24 — Security, Roles & Permissions"
description: "`GRANT`/`REVOKE`, roles, RLS, least privilege."
section: "Advanced"
tags: ["security", "roles"]
---

# 24 — Security, Roles & Permissions

Application bugs will inevitably forget a `WHERE tenant_id = ?` clause or execute an injected query. When your database enforces least-privilege roles and Row-Level Security (RLS) inside the kernel, an application compromise hits a brick wall instead of dumping every customer's records. A pro database architect separates schema ownership (DDL) from runtime connections (DML) and lets PostgreSQL enforce tenant boundaries on every tuple read or write.

**Practice goal** · Record both the login and effective role.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT current_user, session_user;
```
::

<details>
<summary>Check your reasoning</summary>

`session_user` is the role that originally authenticated over the wire, while `current_user` is the effective role after `SET ROLE` or inside a `SECURITY DEFINER` function. Record both in audit trails.

</details>

## Roles — Users and Groups Are Unified

PostgreSQL uses **roles** for both individual logins and permission groups. A role with `LOGIN` can authenticate; a role without `LOGIN` acts as a group whose privileges members inherit automatically (`O(teams)` management instead of `O(users × tables)`).

::code-wrapper{language="sql"}
```sql
CREATE ROLE alice LOGIN PASSWORD 'secret_passphrase_here';
CREATE ROLE analytics_team; -- no LOGIN: pure group role

GRANT analytics_team TO alice;
GRANT SELECT ON ALL TABLES IN SCHEMA reporting TO analytics_team;
-- Revoking team access takes one command: REVOKE analytics_team FROM alice;
```
::

### Role Attributes & Guardrails

Never grant `SUPERUSER` or `BYPASSRLS` to application accounts. Cap connection counts and set credential expiration directly on the role:

| Attribute | Effect | App Role Recommendation |
|---|---|---|
| `LOGIN` | Can open client connections | Yes (on connection role) |
| `SUPERUSER` | Bypasses **all** privilege & RLS checks | **Never** (`NOSUPERUSER`) |
| `CREATEDB` / `CREATEROLE` | Create databases or manage roles | **Never** (`NOCREATEDB NOCREATEROLE`) |
| `BYPASSRLS` | Ignores all Row-Level Security policies | **Never** (`NOBYPASSRLS`) |
| `CONNECTION LIMIT n` | Caps concurrent sessions for this role | Set to match pool budget |

::code-wrapper{language="sql"}
```sql
CREATE ROLE app_user LOGIN PASSWORD '...'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

ALTER ROLE app_user CONNECTION LIMIT 50;
ALTER ROLE alice VALID UNTIL '2027-01-01';
```
::

## Object Privileges, GRANT & REVOKE

| Privilege | Target Objects | What It Allows |
|---|---|---|
| `SELECT` / `INSERT` / `UPDATE` | Table, view, column | Read, insert, or modify rows (or specific columns) |
| `DELETE` / `TRUNCATE` | Table | Delete matching rows / wipe entire table |
| `REFERENCES` / `TRIGGER` | Table, column | Point a foreign key or attach a trigger |
| `USAGE` | Schema, sequence, type | Look up objects in schema or call `nextval()` / `currval()` |
| `CREATE` / `CONNECT` | Schema, database | Create new objects / connect to database |
| `EXECUTE` / `MAINTAIN` | Function / Table (PG 17+) | Call function / run `VACUUM`, `ANALYZE` |

Granting `INSERT` on a table with a `SERIAL` or `IDENTITY` key is not enough on its own—the role also needs `USAGE` on the backing sequence to call `nextval()`.

::code-wrapper{language="sql"}
```sql
GRANT USAGE ON SCHEMA public TO app_role;
GRANT SELECT, INSERT, UPDATE ON orders TO app_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_role;

REVOKE INSERT ON orders FROM app_role;
REVOKE SELECT ON orders FROM alice CASCADE; -- also revokes downstream WITH GRANT OPTION grants
```
::

## DEFAULT PRIVILEGES — Future-Proofing Migrations

**❌ Naive**: Relying on `GRANT ... ON ALL TABLES` and assuming future migrations are covered. That command is a one-time snapshot of existing tables; tomorrow's new table will throw `permission denied` in production.

**✅ Pro**: Pair `GRANT ON ALL TABLES` with `ALTER DEFAULT PRIVILEGES` scoped to the migration role that runs DDL.

::code-wrapper{language="sql"}
```sql
ALTER DEFAULT PRIVILEGES FOR ROLE migrator_role IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE ON TABLES TO app_role;

ALTER DEFAULT PRIVILEGES FOR ROLE migrator_role IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_role;
```
::

## Column-Level Privileges & `PUBLIC` Hardening

You can grant `SELECT` on safe columns only so `SELECT *` or reading `ssn` fails at parse time. Also lock down the built-in `PUBLIC` pseudo-role (which every role belongs to) on databases and `SECURITY DEFINER` functions:

::code-wrapper{language="sql"}
```sql
GRANT SELECT (id, name, department) ON employees TO analytics_team; -- blocks salary & ssn

REVOKE ALL ON DATABASE mydb FROM PUBLIC;
GRANT CONNECT ON DATABASE mydb TO app_role;

REVOKE EXECUTE ON FUNCTION get_my_salary(BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_my_salary(BIGINT) TO authenticated_users;
```
::

## Row-Level Security (RLS)

Enabling RLS switches a table to **deny-by-default** for non-owners: zero rows are visible or writable until a policy permits them.

| Command | `USING` (Existing Row Visibility) | `WITH CHECK` (New Row Validation) |
|---|---|---|
| `SELECT` | Filters visible rows | — |
| `INSERT` | — | New tuple must pass |
| `UPDATE` | Can only target visible rows | Updated tuple must still pass |
| `DELETE` | Can only delete visible rows | — |

Always pass `true` as the second argument to `current_setting('app.user_id', true)` so an unset session variable returns `NULL` (matching zero rows safely) instead of throwing a runtime exception:

::code-wrapper{language="sql"}
```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;

CREATE POLICY own_orders_select ON orders FOR SELECT TO authenticated_users
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::bigint);

CREATE POLICY own_orders_write ON orders FOR UPDATE TO authenticated_users
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::bigint)
  WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::bigint);
```
::

### Permissive (`OR`) vs Restrictive (`AND`) Policies

By default, multiple policies are **permissive** and combine with `OR`. For mandatory guardrails like tenant isolation or soft-delete checks that must hold alongside every other rule, mark the policy `AS RESTRICTIVE` (`AND`):

::code-wrapper{language="sql"}
```sql
CREATE POLICY active_or_own ON orders FOR SELECT
  USING (status = 'active' OR user_id = 42);

CREATE POLICY enforce_tenant ON orders FOR ALL AS RESTRICTIVE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::bigint)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::bigint);
```
::

## Multi-Tenant SaaS Security Blueprint

1. **Separate DDL owner from DML app role**: Table owners bypass RLS by default unless `FORCE ROW LEVEL SECURITY` is set.

::code-wrapper{language="sql"}
```sql
CREATE ROLE tenant_migrator LOGIN PASSWORD '...';
CREATE ROLE tenant_app_role;
CREATE ROLE app_connection LOGIN PASSWORD '...' NOSUPERUSER NOBYPASSRLS;
GRANT tenant_app_role TO app_connection;
```
::

2. **Index the tenant key and force RLS**: Every query appends the RLS predicate, so `tenant_id` must lead your indexes.

::code-wrapper{language="sql"}
```sql
CREATE TABLE orders (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  amount NUMERIC(10,2) NOT NULL
);
CREATE INDEX orders_tenant_idx ON orders (tenant_id);
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
```
::

3. **Bind tenant context to the transaction**: Use `SET LOCAL` inside each transaction so PgBouncer transaction pooling never leaks tenant context across requests.

::code-wrapper{language="sql"}
```sql
BEGIN;
SET LOCAL app.current_tenant = '42';
SELECT id, amount FROM orders; -- strictly scoped to tenant_id = 42
COMMIT;
```
::

## Auditing & Safely Dropping Roles

Inspect active table grants, RLS policies, and reassign ownership cleanly before dropping a departing engineer's role:

::code-wrapper{language="sql"}
```sql
SELECT has_table_privilege('app_role', 'orders', 'DELETE');
SELECT polname, polcmd, polpermissive FROM pg_policy WHERE polrelid = 'orders'::regclass;

REASSIGN OWNED BY alice TO tenant_migrator;
DROP OWNED BY alice;
DROP ROLE alice;
```
::

## 💡 Tips & Tricks

- **Safety**: Never connect your web app as `postgres` or a superuser. A single SQL injection on a superuser session unlocks `pg_shadow` hashes and OS command execution via `COPY ... TO PROGRAM`.
- **Idiom**: Use `SET LOCAL app.current_tenant = '42'` inside a transaction block (`BEGIN` ... `COMMIT`) rather than session-level `SET`. `SET LOCAL` resets automatically on commit/rollback, preventing cross-tenant leaks in connection poolers.
- **Performance**: Index columns referenced inside RLS `USING` clauses. An unindexed `tenant_id` inside an RLS policy forces a sequential scan on every query against that table.
- **Safety**: Avoid `GRANT ALL PRIVILEGES ... TO PUBLIC`. `ALL` includes `TRUNCATE`, `TRIGGER`, and `REFERENCES`—grant only `SELECT, INSERT, UPDATE` (and `DELETE` if truly required) to specific group roles.
- **Operations**: Enforce TLS and IP/CIDR allowlists in `pg_hba.conf` using `scram-sha-256` (never `trust` or legacy `md5`), and keep credentials in environment variables or secret managers rather than logged connection URLs.

## ⚠️ Edge Cases & Gotchas

- **Owner Bypass**: Table owners bypass RLS by default. Connect the app as a dedicated non-owner role **and** add `ALTER TABLE ... FORCE ROW LEVEL SECURITY` as defense in depth.
- **View Predicate Leakage**: Standard views over RLS tables can leak rows if a malicious caller passes a sneaky `WHERE 1 / ( salary - 100000 ) = 1` function that errors before the outer filter. Define sensitive views `WITH (security_barrier = true)` or `WITH (security_invoker = true)` (PG 15+).
- **Per-Creator Default Privileges**: `ALTER DEFAULT PRIVILEGES` only applies to objects created by the target `FOR ROLE`. If two roles run migrations, tables created by the second role will lack grants—funnel all DDL through one `migrator` role.
- **`SECURITY DEFINER` Hijacking**: Functions marked `SECURITY DEFINER` run with their creator's privileges. Always pin `SET search_path = pg_catalog, public` on the function definition so callers cannot shadow tables via `pg_temp`.
- **Missing `WITH CHECK` on `UPDATE`**: Supplying `USING` without `WITH CHECK` on an `FOR UPDATE` policy lets a user modify a row they own and change its `tenant_id` or `user_id` to another tenant.

## 🔍 Spot the Bug

A multi-tenant app enables RLS on `orders`, yet users immediately report seeing every tenant's orders. What went wrong?

::code-wrapper{language="sql"}
```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON orders FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::bigint);

-- App connects using: postgresql://schema_owner:pass@db/prod
```
::

<details>
<summary>Answer</summary>

Two security flaws exist here, with one immediate root cause:

1. **Table owners bypass RLS by default**: Because the application connects as `schema_owner` (the role that created `orders`), PostgreSQL skips RLS policies completely. Connect the app as a separate non-owner role (`NOSUPERUSER NOBYPASSRLS`) and add `ALTER TABLE orders FORCE ROW LEVEL SECURITY;`.
2. **Implicit `WITH CHECK` reminder**: While `FOR ALL` without `WITH CHECK` reuses the `USING` expression for `WITH CHECK`, explicit `FOR UPDATE` policies without `WITH CHECK` only copy `USING` in PostgreSQL—always write `WITH CHECK` explicitly on tenant policies so intent is unmistakable during security audits.

</details>
