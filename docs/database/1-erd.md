# 1. Entity-Relationship Diagram (ERD)

This section defines the data model of the Secure Banking Application for Milestone 3. It is drawn in Crow's Foot (Information Engineering) notation at three levels of abstraction: conceptual, logical and physical. The model implements the account rules of the SRS (SR-2.1 to SR-2.3, SR-3.1 to SR-3.3), the audit trail of NFR 5.4, the schema-per-module layout of architecture section 3.2, and the three Milestone 3 change requests: **CR-1** fund transfers, **CR-2** self-registration with MFA enrollment, and **CR-3** the `ADMIN` role.

The editable PlantUML sources are stored next to the images in `diagrams/` (`erd-conceptual.puml`, `erd-logical.puml`, `erd-physical.puml`).

## 1.1 Notation

| Symbol at the line end | Meaning |
|---|---|
| `||` (two bars) | Exactly one (mandatory) |
| `|o` (bar and circle) | Zero or one (optional) |
| `o{` (circle and crow's foot) | Zero or many |

A line such as `User ||--o{ Account` is read "one User owns zero or many Accounts; every Account belongs to exactly one User".

## 1.2 Conceptual model

The conceptual model shows the business entities and how they relate, without attributes. It is the model the Product Owner and the customer can validate.

![Conceptual ERD](diagrams/erd-conceptual.png)

| Entity | Business meaning |
|---|---|
| User | A person who can sign in: a customer, an administrator or an auditor (CR-3). Holds identity, credentials and status. |
| MFA Factor | A second authentication factor enrolled by a user: an authenticator app (TOTP) or SMS (SR-1.3, CR-2). |
| Account | A Current Account (overdraft up to L_max = $500.00) or a Savings Account (minimum balance B_min = $100.00, interest r = 2.5%) (SR-2.1 to SR-2.3). |
| Transaction | An immutable record of a deposit, withdrawal, transfer or interest posting (SR-3.1, SR-3.2, CR-1). |
| Audit Log Entry | An append-only security record: login attempts, lockouts, administrative actions, balance inquiries and money movements (NFR 5.4). |
| System Parameter | A configurable business value such as the default overdraft limit or the Savings interest rate, changed only by an administrator (CR-3). |

## 1.3 Cardinalities

| Relationship | Cardinality | Explanation |
|---|---|---|
| User enrolls MFA Factor | **1:N** (one to zero or many) | A user may enroll a TOTP app and an SMS number. A factor belongs to exactly one user. |
| User owns Account | **1:N** (one to zero or many) | A customer can hold several Current and Savings accounts (UR-2). Administrators and auditors own none. |
| Account sends to / receives from Account | **M:N** | An account can send money to many accounts and receive from many. The relationship is resolved by the associative entity **Transaction**, which carries `source_account_id` and `target_account_id`. |
| Account is source of Transaction | **1:N, optional on the transaction side** (zero or one to zero or many) | A deposit has no source account. |
| Account is target of Transaction | **1:N, optional on the transaction side** | A withdrawal has no target account. A transfer has both (CR-1). |
| User initiates Transaction | **1:N** | Every transaction records the user who started it (customer, or the system user for interest). |
| User / Account / Transaction is recorded by Audit Log Entry | **1:N, optional, by reference** | Drawn with dashed lines: the audit table stores the IDs as plain values without foreign key constraints (architecture 4.3). An audit entry may have no known actor (a failed login with an unknown email), and only money events carry an account and a transaction. |
| User last updated System Parameter | **1:N, optional** | `updated_by` is empty for the initial seed values. |
| User and credentials | **1:1** (merged) | Identity, password hash and status are attributes of the same User entity: each user has exactly one current password hash, so a separate 1:1 table would add a join without removing any redundancy. |

## 1.4 Logical model

The logical model adds every attribute, the primary keys (PK), foreign keys (FK), unique keys (UK) and mandatory attributes (marked `*`). It is independent of the database product.

![Logical ERD](diagrams/erd-logical.png)

Design decisions shown at this level:

1. **Surrogate keys.** `user_id`, `factor_id`, `account_id`, `transaction_id` and `event_id` are UUIDs. They carry no meaning, never change, and cannot be guessed from one another, so an account ID in a URL reveals nothing about other accounts. The human-readable `account_number` is a separate unique key used for external transfers (CR-1).
2. **One transaction table for all money movements.** Deposits, withdrawals, internal transfers, external transfers and interest all share `Transaction`. Two optional foreign keys (`source_account_id`, `target_account_id`) express every case: a transfer is one row, not two, so it can never be half recorded.
3. **Idempotency.** `request_id` is the `Idempotency-Key` sent by the client and is unique, so a retried request cannot move money twice (architecture section 3.3).
4. **Outbox Event** has no foreign keys. It is a technical queue table in the `outbox` schema: rows are written in the same database transaction as the business change and relayed to the Audit Logger (architecture section 4.4).

## 1.5 Physical model

The physical model is the PostgreSQL 16 implementation: tables are qualified by their module schema (`auth`, `account`, `ledger`, `audit`, `outbox`, `config`), every column has its SQL type, default and nullability, and the CHECK constraints, triggers and indexes are listed in each table.

![Physical ERD](diagrams/erd-physical.png)

| Schema | Owner module (architecture 3.2) | Tables |
|---|---|---|
| `auth` | Auth Module | `users`, `mfa_factors` |
| `account` | Account Engine | `accounts` |
| `ledger` | Transaction Processor | `transactions` |
| `audit` | Audit Logger | `audit_logs` |
| `outbox` | Shared outbox adapter | `audit_event` |
| `config` | Administration (CR-3) | `system_parameters` |

Physical design choices:

- **Money as `DECIMAL(15,2)`**, never floating point, so $0.10 + $0.20 is exactly $0.30. Fifteen digits hold balances up to 9,999,999,999,999.99.
- **`TIMESTAMPTZ`** for every time value, stored in UTC, so audit times are unambiguous across time zones.
- **Enumerations as `VARCHAR` with `CHECK ... IN (...)`** rather than PostgreSQL `ENUM` types, so adding a value is a reviewed constraint change and the values read clearly in the data dictionary.
- **`password_hash CHAR(60)`**: a BCrypt hash with cost 12 is always exactly 60 characters (`$2b$12$...`) (NFR 5.1).
- **`secret_enc BYTEA`**: the TOTP secret is stored AES-256 encrypted by the application; it is never stored in plain text (architecture 4.3).
- **Balance rule enforced in the database.** `CHECK (balance + overdraft_limit >= 0.00)` and the Savings rule make it impossible to store a balance that breaks SR-2.1 or SR-2.3, even if application code were wrong. The application checks first and returns `ERR_INSUFFICIENT_FUNDS`; the constraint is the last line of defence.
- **Immutable history.** A trigger on `ledger.transactions` and `audit.audit_logs` rejects every `UPDATE` and `DELETE`. Corrections are new rows.

The complete column list, constraints and indexes are in the data dictionary (section 3). The DDL that creates this model is `sql/schema.sql`.

## 1.6 Changes from Milestones 1 and 2

| Before | Milestone 3 | Reason |
|---|---|---|
| `CUSTOMER` table with integer key; credentials in `auth.credential` | `auth.users` with UUID key, credentials, role and status in one table | Registration (CR-2) and the `ADMIN`/`AUDITOR` roles (CR-3) need one identity table for every role. |
| — | `auth.mfa_factors` | MFA enrollment with TOTP or SMS (CR-2). |
| `ledger.ledger_entry` with one `account_id` | `ledger.transactions` with `source_account_id` and `target_account_id` | A transfer touches two accounts and must be one record (CR-1). |
| `audit.audit_log` | `audit.audit_logs` with `transaction_id` and `ip_address`, still plain reference values without foreign keys | The admin audit view filters by transaction ID and shows the source IP of login events (CR-3). References stay without foreign keys so the trail is independent of the tables it describes (architecture 4.3). |
| Money as `DECIMAL(12,2)` | `DECIMAL(15,2)` | Matches the Milestone 3 brief. |
| Interest rate and minimum balance fixed in the SRS | `config.system_parameters` | Administrators adjust system parameters (CR-3); see section 2 for the normalization reason. |

## 1.7 Traceability

| Requirement | Where it is in the model |
|---|---|
| SR-1.1, SR-1.2 (password, lockout) | `auth.users.password_hash`, `failed_login_count`, `locked_until`, `status` |
| SR-1.3, CR-2 (second factor) | `auth.mfa_factors` |
| SR-2.1 (Current overdraft) | `account.accounts.overdraft_limit`, `CHECK (balance + overdraft_limit >= 0.00)`, `CHECK (overdraft_limit BETWEEN 0 AND 500)` |
| SR-2.3 (Savings minimum) | `CHECK (account_type = 'CURRENT' OR (overdraft_limit = 0 AND balance >= 100.00))` |
| SR-3.1, SR-3.2, CR-1 (money movements) | `ledger.transactions` |
| SR-3.3 (balance inquiry) | `account.accounts.balance`; the inquiry is audited in `audit.audit_logs` |
| NFR 5.4 (audit trail) | `audit.audit_logs`, `outbox.audit_event`, immutability triggers |
| CR-3 (administration) | `auth.users.role`, `auth.users.status = 'FROZEN'`, `config.system_parameters` |
