# Database Design and ACID Transactions

SCMP 401 Software Engineering Studio, Milestone 3 (Sprint 3), task 2.

This folder holds the normalized database design for the Secure Web-Based Banking System and the SQL that keeps every transfer atomic. Target: PostgreSQL 16, money as `DECIMAL(15,2)`, one schema per module as in Milestone 2 (`auth`, `account`, `ledger`, `audit`, `outbox`, plus `config` for system parameters).

## Sections

| § | Section | File | Owner |
|---|---|---|---|
| 1 | Entity relationship diagrams (Crow's Foot): conceptual, logical, physical | [1-erd.md](1-erd.md) | Sahand |
| 2 | Normalization to 3NF | [2-normalization.md](2-normalization.md) | Sahand |
| 3 | Data dictionary: types, nullability, keys, indexes, CHECK constraints | [3-data-dictionary.md](3-data-dictionary.md) | Sahand |
| 4 | ACID analysis of a transfer: locks, lock order, isolation, idempotency | [4-acid-transactions.md](4-acid-transactions.md) | Rozi |
| SQL | Schema DDL, roles and grants | [sql/schema.sql](sql/schema.sql) | Rozi |
| SQL | Demo data (fake) | [sql/seed.sql](sql/seed.sql) | Rozi |
| SQL | Atomic transfer `ledger.transfer_funds` with `SELECT ... FOR UPDATE`, `COMMIT` and `ROLLBACK` | [sql/transfer.sql](sql/transfer.sql) | Rozi |

ERD sources (`.puml`) and PNG exports are in [`diagrams/`](diagrams/).

## Where the brief's task 2 is answered

| Brief requirement | Where |
|---|---|
| Crow's Foot ERD at conceptual, logical and physical level with PK, FK, cardinalities (1:1, 1:N, M:N) | §1 |
| 3NF | §2 |
| Data dictionary with SQL types, nullability, indexes and CHECK constraints | §3 |
| Transfer script with `BEGIN`, `SELECT ... FOR UPDATE`, check, `COMMIT`, `ROLLBACK` | `sql/transfer.sql`, explained in §4 |

The prototype runs the same tables and rules on SQLite (`prototype/server/db.js`); SQLite has no row locks or DECIMAL, so it uses `BEGIN IMMEDIATE` and integer cents instead.

## Earlier work

- Milestone 1 draft schema: [`schema.md`](schema.md). Milestone 3 replaces it: money moves from `DECIMAL(12,2)` to `DECIMAL(15,2)`, and transfers, MFA factors, system parameters and the audit fields from Milestone 2 §4.3 are added.
- Milestone 2 data isolation and database roles: [`docs/architecture/4-3-data-isolation-rbac.md`](../architecture/4-3-data-isolation-rbac.md).

## Revision history

| Version | Date | Change |
|---|---|---|
| 0.1 | 11 Nov 2026 | Milestone 1 draft schema (`schema.md`) |
| 1.0 | 13 Dec 2026 | Milestone 3: ERDs, 3NF, data dictionary, SQL DDL, transfer script, ACID analysis |
