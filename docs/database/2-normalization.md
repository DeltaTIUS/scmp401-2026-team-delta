# 2. Data Normalization (1NF to 3NF)

The schema is normalized to Third Normal Form (3NF) so that every fact is stored once. This removes the three classic anomalies: an **update anomaly** (the same fact changed in one row but not another), an **insertion anomaly** (a fact cannot be stored until an unrelated fact exists) and a **deletion anomaly** (deleting one fact destroys another). This section derives the final tables of section 1 step by step from a single unnormalized record.

## 2.1 Starting point: the unnormalized record (UNF)

Suppose everything about a customer's banking activity were kept in one wide record, as a spreadsheet would hold it:

| user_email | full_name | phone | password_hash | mfa_methods | accounts | account_type | interest_rate | min_balance | overdraft_limit | balance | transactions |
|---|---|---|---|---|---|---|---|---|---|---|---|
| sara@demo.bank | Sara Ahmed | +9647500000001 | $2b$12$… | "TOTP, SMS" | "1000000001, 2000000001" | "CURRENT, SAVINGS" | "—, 0.025" | "—, 100.00" | "500.00, 0.00" | "1200.00, 3000.00" | "T1: 1000000001→2000000001 $200 2026-12-13; T2: …" |

Problems:

- Several columns hold **lists** (`mfa_methods`, `accounts`, `transactions`), so a single value cannot be indexed, constrained or updated on its own.
- The Savings interest rate (2.5%) is repeated in the record of **every** customer who has a Savings Account. Changing the rate means editing thousands of rows (**update anomaly**).
- A new interest rate cannot be stored until some customer opens a Savings Account (**insertion anomaly**).
- Deleting the last customer with a Savings Account would delete the only copy of the rate (**deletion anomaly**).

## 2.2 First Normal Form (1NF)

**Rule:** every column holds one atomic value, and there are no repeating groups; each row is identified by a key.

Each repeating group becomes its own set of rows:

- `mfa_methods` → one row per factor: **MFA_FACTOR**(user_email, method, secret_enc, is_verified).
- `accounts` with their type, balance and limit → one row per account: **ACCOUNT**(account_number, user_email, account_type, interest_rate, min_balance, overdraft_limit, balance).
- `transactions` → one row per movement: **TRANSACTION**(transaction_id, source_account_number, target_account_number, amount, tx_type, status, created_at).
- The remaining customer facts: **USER**(user_email, full_name, phone, password_hash, role, status).

Surrogate keys (`user_id`, `account_id`, `factor_id`, `transaction_id`) are introduced so that a key never changes when a customer changes their email address.

## 2.3 Second Normal Form (2NF)

**Rule:** the table is in 1NF and no non-key attribute depends on only **part** of a composite key.

After 1NF every table has a single-column surrogate primary key, so a partial dependency is impossible. One design was rejected explicitly at this step: a combined key `(user_id, account_number)` for accounts. With that key, `full_name` and `phone` would depend on `user_id` alone (a partial dependency) and would be repeated for every account of the customer. Keeping `full_name` and `phone` only in **USER** and referencing it by `user_id` satisfies 2NF.

## 2.4 Third Normal Form (3NF)

**Rule:** the table is in 2NF and no non-key attribute depends on another non-key attribute (no **transitive dependency**).

The 1NF **ACCOUNT** table still contains a transitive dependency:

```
account_id → account_type → interest_rate
account_id → account_type → min_balance
```

The interest rate and the minimum balance are facts about the **account type**, not about an individual account. Every Savings Account would repeat 0.025 and 100.00. They are therefore removed from `accounts` and stored once in `config.system_parameters`:

| param_key | param_value |
|---|---|
| `SAVINGS_INTEREST_RATE` | 0.025 |
| `SAVINGS_MIN_BALANCE` | 100.00 |
| `OVERDRAFT_LIMIT_DEFAULT` | 500.00 |
| `MAX_FAILED_LOGINS` | 3 |
| `LOCKOUT_MINUTES` | 15 |
| `SESSION_IDLE_MINUTES` | 15 |

An administrator changes the rate in one row (CR-3), and the update, insertion and deletion anomalies of section 2.1 disappear.

**Why `overdraft_limit` stays on `accounts`.** At first sight the overdraft limit looks like the same transitive dependency (Current → $500). It is not: the SRS sets $500.00 as the **maximum** (L_max), and an administrator may set a lower limit for one particular account, for example after missed repayments. The value can differ between two Current Accounts, so it depends on `account_id` itself, which makes it a legitimate attribute of the account. `OVERDRAFT_LIMIT_DEFAULT` in `config.system_parameters` is only the value copied in when a new Current Account is opened. This also lets the database enforce the balance rule in a single-row constraint: `CHECK (balance + overdraft_limit >= 0.00)`.

Other dependencies checked for 3NF:

| Table | Possible transitive dependency | Result |
|---|---|---|
| `auth.users` | `email → full_name`? | `email` is itself a candidate key (UNIQUE), so this is not transitive. |
| `ledger.transactions` | Store the owner's name or the balance after the transaction? | Not stored. The owner is reached through `accounts.user_id`; a transfer changes two balances, so a single `balance_after` column would be ambiguous and derivable. |
| `audit.audit_logs` | Store the user's email or name? | Not stored; only `actor_user_id`. The audit row records *who* by key, and `ip_address` is a fact of the event itself. |
| `auth.mfa_factors` | Store the phone number for SMS? | Not stored; SMS uses `users.phone`, so the number exists once. |

## 2.5 Final 3NF tables

| Table | Primary key | Depends only on the key |
|---|---|---|
| `auth.users` | `user_id` | full_name, email, phone, password_hash, role, status, failed_login_count, locked_until, created_at |
| `auth.mfa_factors` | `factor_id` | user_id, method, secret_enc, is_verified, created_at |
| `account.accounts` | `account_id` | account_number, user_id, account_type, currency, balance, overdraft_limit, status, created_at |
| `ledger.transactions` | `transaction_id` | source_account_id, target_account_id, amount, tx_type, status, failure_code, request_id, initiated_by, created_at |
| `audit.audit_logs` | `log_id` | event_id, occurred_at, logged_at, actor_user_id, event_type, account_id, transaction_id, amount, result, ip_address |
| `config.system_parameters` | `param_key` | param_value, description, updated_by, updated_at |

Every non-key attribute depends on "the key, the whole key, and nothing but the key".

## 2.6 Beyond 3NF: BCNF and deliberate exceptions

- **BCNF.** Each table's only determinants are its primary key and its unique candidate keys (`users.email`, `users.phone`, `accounts.account_number`, `transactions.request_id`, `audit_logs.event_id`). Every determinant is a candidate key, so the tables are also in Boyce-Codd Normal Form.
- **`balance` is stored, not computed.** The balance could in theory be derived by summing the ledger. It is stored on purpose: the atomic transfer locks and updates the account row (`SELECT ... FOR UPDATE`), the CHECK constraint can only guard a stored value, and a balance inquiry must answer within 1.5 s at 50 concurrent users (NFR 5.2) without summing the full history. Consistency between `balance` and the ledger is guaranteed because both are changed in the same ACID transaction (section 4).
- **`outbox.audit_event`** repeats the audit fields of `audit.audit_logs`. This is a technical delivery buffer, not a second source of truth: once the Outbox Relay sets `published_at`, the row is never read again by the application, and `audit.audit_logs` is the record of reference.
