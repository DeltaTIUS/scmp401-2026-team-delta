# 3. Relational Data Dictionary

Target database: PostgreSQL 16. All money values are `DECIMAL(15,2)`; all timestamps are `TIMESTAMPTZ` stored in UTC. "NN" = NOT NULL. The DDL implementing this dictionary is `sql/schema.sql`. Database roles and grants follow architecture section 4.3.

## 3.1 `auth.users`

Every person who can sign in: customers, administrators and auditors (SR-1.1, SR-1.2, CR-2, CR-3).

| Column | Type | Null | Default | Key / index | Constraint | Description |
|---|---|---|---|---|---|---|
| `user_id` | UUID | NN | `gen_random_uuid()` | PK | | Surrogate identifier |
| `full_name` | VARCHAR(100) | NN | | | | Customer or staff name (encrypted per column by the application, architecture 4.3) |
| `email` | VARCHAR(254) | NN | | UNIQUE | | Login name; 254 is the maximum length of an email address |
| `phone` | VARCHAR(20) | NN | | UNIQUE | | Mobile number in E.164 format, used for SMS codes |
| `password_hash` | CHAR(60) | NN | | | | BCrypt hash, cost 12 (`$2b$12$…`); never the password |
| `role` | VARCHAR(10) | NN | `'CUSTOMER'` | | `CHECK (role IN ('CUSTOMER','ADMIN','AUDITOR'))` | Application role for RBAC |
| `status` | VARCHAR(10) | NN | `'ACTIVE'` | | `CHECK (status IN ('ACTIVE','LOCKED','FROZEN'))` | LOCKED after 3 failed logins (SR-1.2); FROZEN by an administrator |
| `failed_login_count` | SMALLINT | NN | `0` | | `CHECK (failed_login_count >= 0)` | Consecutive failed password attempts |
| `locked_until` | TIMESTAMPTZ | NULL | | | | End of a 15-minute lockout; NULL when not locked |
| `created_at` | TIMESTAMPTZ | NN | `now()` | | | Registration time |

## 3.2 `auth.mfa_factors`

Second factors enrolled by a user (SR-1.3, CR-2). Relationship: `users` 1:N `mfa_factors`.

| Column | Type | Null | Default | Key / index | Constraint | Description |
|---|---|---|---|---|---|---|
| `factor_id` | UUID | NN | `gen_random_uuid()` | PK | | Surrogate identifier |
| `user_id` | UUID | NN | | FK → `auth.users(user_id)`; INDEX | | Owner of the factor |
| `method` | VARCHAR(4) | NN | | | `CHECK (method IN ('TOTP','SMS'))` | TOTP authenticator app (default) or SMS code (fallback) |
| `secret_enc` | BYTEA | NULL | | | `CHECK (method = 'SMS' OR secret_enc IS NOT NULL)` | TOTP shared secret, AES-256 encrypted by the application; NULL for SMS |
| `is_verified` | BOOLEAN | NN | `false` | | | TRUE once the user has entered a valid first code |
| `created_at` | TIMESTAMPTZ | NN | `now()` | | | Enrollment time |

## 3.3 `account.accounts`

Current and Savings accounts (UR-2, SR-2.1 to SR-2.3). Relationship: `users` 1:N `accounts`.

| Column | Type | Null | Default | Key / index | Constraint | Description |
|---|---|---|---|---|---|---|
| `account_id` | UUID | NN | `gen_random_uuid()` | PK | | Surrogate identifier |
| `account_number` | CHAR(10) | NN | | UNIQUE | `CHECK (account_number ~ '^[0-9]{10}$')` | Ten-digit number shown to customers and used for external transfers (CR-1) |
| `user_id` | UUID | NN | | FK → `auth.users(user_id)`; INDEX | | Account owner |
| `account_type` | VARCHAR(7) | NN | | | `CHECK (account_type IN ('CURRENT','SAVINGS'))` | Determines the withdrawal rule |
| `currency` | CHAR(3) | NN | `'USD'` | | | ISO 4217 code |
| `balance` | DECIMAL(15,2) | NN | `0.00` | | `CHECK (balance + overdraft_limit >= 0.00)` | Current balance; negative only for a Current Account in overdraft |
| `overdraft_limit` | DECIMAL(15,2) | NN | `0.00` | | `CHECK (overdraft_limit BETWEEN 0 AND 500)` | Up to L_max = $500.00 for Current; always 0 for Savings |
| `status` | VARCHAR(6) | NN | `'ACTIVE'` | | `CHECK (status IN ('ACTIVE','FROZEN','CLOSED'))` | Only ACTIVE accounts accept money movements |
| `created_at` | TIMESTAMPTZ | NN | `now()` | | | Opening time |

Table-level constraint: `CHECK (account_type = 'CURRENT' OR (overdraft_limit = 0 AND balance >= 100.00))`: a Savings Account never has an overdraft and never falls below B_min = $100.00 (SR-2.3).

## 3.4 `ledger.transactions`

Immutable record of every money movement (SR-3.1, SR-3.2, CR-1). Resolves the M:N relationship between accounts.

| Column | Type | Null | Default | Key / index | Constraint | Description |
|---|---|---|---|---|---|---|
| `transaction_id` | UUID | NN | `gen_random_uuid()` | PK | | Shown on the receipt |
| `source_account_id` | UUID | NULL | | FK → `account.accounts(account_id)`; INDEX `(source_account_id, created_at)` | | Debited account; NULL for a deposit or interest |
| `target_account_id` | UUID | NULL | | FK → `account.accounts(account_id)`; INDEX `(target_account_id, created_at)` | `CHECK (source_account_id <> target_account_id)` | Credited account; NULL for a withdrawal |
| `amount` | DECIMAL(15,2) | NN | | | `CHECK (amount > 0)` | Amount A; ERR_INVALID_AMOUNT otherwise |
| `tx_type` | VARCHAR(17) | NN | | | `CHECK (tx_type IN ('DEPOSIT','WITHDRAWAL','TRANSFER_INTERNAL','TRANSFER_EXTERNAL','INTEREST'))` | Kind of movement |
| `status` | VARCHAR(9) | NN | | | `CHECK (status IN ('PENDING','COMPLETED','FAILED'))` | COMPLETED when committed; FAILED for a rejected request recorded after rollback |
| `failure_code` | VARCHAR(40) | NULL | | | | Error code of a FAILED row, e.g. `ERR_INSUFFICIENT_FUNDS` |
| `request_id` | UUID | NN | | UNIQUE | | Client `Idempotency-Key`; a retry cannot create a second movement |
| `initiated_by` | UUID | NN | | FK → `auth.users(user_id)` | | User who started the movement |
| `created_at` | TIMESTAMPTZ | NN | `now()` | | | Commit time |

Table-level constraint: `CHECK (source_account_id IS NOT NULL OR target_account_id IS NOT NULL)`. Trigger `trg_transactions_immutable` raises an error on any `UPDATE` or `DELETE`.

## 3.5 `audit.audit_logs`

Append-only security and activity trail (NFR 5.4, CR-3).

| Column | Type | Null | Default | Key / index | Constraint | Description |
|---|---|---|---|---|---|---|
| `log_id` | BIGINT | NN | `GENERATED ALWAYS AS IDENTITY` | PK | | Insertion order |
| `event_id` | UUID | NN | | UNIQUE | | Event identifier from the outbox; duplicates are skipped |
| `occurred_at` | TIMESTAMPTZ | NN | | INDEX; INDEX `(event_type, occurred_at)` | | When the event happened |
| `logged_at` | TIMESTAMPTZ | NN | `now()` | | | When the Audit Logger stored it |
| `actor_user_id` | UUID | NULL | | Reference (no FK) | | Who acted; NULL for a login attempt with an unknown email |
| `event_type` | VARCHAR(40) | NN | | | | e.g. `LOGIN_SUCCESS`, `LOGIN_FAILED`, `ACCOUNT_LOCKED`, `BALANCE_INQUIRY`, `TRANSFER_COMPLETED`, `TRANSFER_FAILED`, `USER_FROZEN`, `USER_UNFROZEN`, `PARAMETER_CHANGED` |
| `account_id` | UUID | NULL | | Reference (no FK) | | Affected account, if any |
| `transaction_id` | UUID | NULL | | Reference (no FK); INDEX | | Related transaction, if any; used by the admin filter |
| `amount` | DECIMAL(15,2) | NULL | | | | Amount for money events |
| `result` | VARCHAR(40) | NN | | | | `SUCCESS` or the error code |
| `ip_address` | INET | NULL | | | | Client IP address of the request |

Trigger `trg_audit_logs_immutable` raises an error on any `UPDATE` or `DELETE`.

`actor_user_id`, `account_id` and `transaction_id` are stored as plain reference values without foreign key constraints, as decided in architecture section 4.3. The audit trail must stay complete and independent of the tables it describes: a foreign key would make the Audit Logger depend on rows in other modules' schemas and would block the insert of an event about a user or transaction that does not exist (for example a failed login with an unknown email, or a rejected transfer that never produced a ledger row).

## 3.6 `outbox.audit_event`

Audit events written in the same transaction as the business change, then relayed to the Audit Logger (architecture 3.2, 4.4).

| Column | Type | Null | Default | Key / index | Constraint | Description |
|---|---|---|---|---|---|---|
| `event_id` | UUID | NN | `gen_random_uuid()` | PK | | Becomes `audit_logs.event_id` |
| `occurred_at` | TIMESTAMPTZ | NN | `now()` | | | Event time |
| `user_id` | UUID | NULL | | | | Actor (no FK: technical queue) |
| `event_type` | VARCHAR(40) | NN | | | | As in `audit_logs` |
| `account_id` | UUID | NULL | | | | Affected account |
| `transaction_id` | UUID | NULL | | | | Related transaction |
| `amount` | DECIMAL(15,2) | NULL | | | | Amount for money events |
| `result` | VARCHAR(40) | NN | | | | `SUCCESS` or the error code |
| `ip_address` | INET | NULL | | | | Client IP address |
| `published_at` | TIMESTAMPTZ | NULL | | Partial INDEX `WHERE published_at IS NULL` | | Set by the Outbox Relay after publishing |

## 3.7 `config.system_parameters`

Business values that administrators may change (CR-3).

| Column | Type | Null | Default | Key / index | Constraint | Description |
|---|---|---|---|---|---|---|
| `param_key` | VARCHAR(50) | NN | | PK | | e.g. `OVERDRAFT_LIMIT_DEFAULT` |
| `param_value` | VARCHAR(100) | NN | | | | Value as text, validated by the application per key |
| `description` | VARCHAR(255) | NULL | | | | Meaning shown on the admin screen |
| `updated_by` | UUID | NULL | | FK → `auth.users(user_id)` | | Administrator who last changed it; NULL for seed values |
| `updated_at` | TIMESTAMPTZ | NN | `now()` | | | Time of the last change |

Seed values: `OVERDRAFT_LIMIT_DEFAULT` = 500.00, `SAVINGS_MIN_BALANCE` = 100.00, `SAVINGS_INTEREST_RATE` = 0.025, `MAX_FAILED_LOGINS` = 3, `LOCKOUT_MINUTES` = 15, `SESSION_IDLE_MINUTES` = 15.

## 3.8 Integrity constraints summary

| # | Table | Constraint | Rule it enforces |
|---|---|---|---|
| C1 | `accounts` | `CHECK (balance + overdraft_limit >= 0.00)` | No balance below the overdraft limit (SR-2.1) |
| C2 | `accounts` | `CHECK (overdraft_limit BETWEEN 0 AND 500)` | Overdraft never above L_max = $500.00 |
| C3 | `accounts` | `CHECK (account_type = 'CURRENT' OR (overdraft_limit = 0 AND balance >= 100.00))` | Savings: no overdraft, minimum $100.00 (SR-2.3) |
| C4 | `transactions` | `CHECK (amount > 0)` | Positive amounts only (ERR_INVALID_AMOUNT) |
| C5 | `transactions` | `CHECK (source_account_id <> target_account_id)` | No transfer to the same account (ERR_SAME_ACCOUNT) |
| C6 | `transactions` | `CHECK (source_account_id IS NOT NULL OR target_account_id IS NOT NULL)` | Every movement touches at least one account |
| C7 | `transactions` | `UNIQUE (request_id)` | Idempotent requests: no double transfer on retry |
| C8 | `audit_logs` | `UNIQUE (event_id)` | At-least-once delivery stored exactly once |
| C9 | `users` | `UNIQUE (email)`, `UNIQUE (phone)` | One identity per email and phone (ERR_EMAIL_TAKEN) |
| C10 | `accounts` | `UNIQUE (account_number)` | Unambiguous external transfer target |
| C11 | all enumerations | `CHECK (... IN (...))` | Only valid roles, statuses and types |
| C12 | `mfa_factors` | `CHECK (method = 'SMS' OR secret_enc IS NOT NULL)` | A TOTP factor always has a secret |
| C13 | `transactions`, `audit_logs` | Triggers reject `UPDATE` and `DELETE` | Immutable history (NFR 5.4) |
| C14 | all foreign keys | `ON DELETE RESTRICT` | No parent row can be deleted while history refers to it |

## 3.9 Index summary

| Index | Table | Columns | Supports |
|---|---|---|---|
| PK indexes | every table | primary key | Lookups by ID, row locks in `SELECT ... FOR UPDATE` |
| Unique indexes | `users`, `accounts`, `transactions`, `audit_logs` | `email`, `phone`, `account_number`, `request_id`, `event_id` | Uniqueness constraints C7 to C10, login by email, transfer by account number |
| `ix_mfa_factors_user` | `auth.mfa_factors` | `user_id` | Loading a user's factors at login |
| `ix_accounts_user` | `account.accounts` | `user_id` | Dashboard: all accounts of the signed-in user (`GET /accounts/me`) |
| `ix_transactions_source` | `ledger.transactions` | `source_account_id, created_at` | Transaction history per account, newest first |
| `ix_transactions_target` | `ledger.transactions` | `target_account_id, created_at` | Same, for incoming money |
| `ix_audit_logs_time` | `audit.audit_logs` | `occurred_at` | Admin filter by time range |
| `ix_audit_logs_tx` | `audit.audit_logs` | `transaction_id` | Admin filter by transaction ID |
| `ix_audit_logs_type_time` | `audit.audit_logs` | `event_type, occurred_at` | Admin filter by event type within a time range |
| `ix_outbox_unpublished` | `outbox.audit_event` | `published_at` (partial, `WHERE published_at IS NULL`) | Outbox Relay picks unpublished rows quickly |
