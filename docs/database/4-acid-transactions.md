# 4. ACID Transactions

This section explains how a fund transfer (CR-1) keeps the money rules of SR-2.1 and SR-2.3 under failures and concurrent requests. The SQL is in [`sql/transfer.sql`](sql/transfer.sql); the tables and constraints are in [`sql/schema.sql`](sql/schema.sql) and the data dictionary (section 3).

## 4.1 The transfer in one transaction

Every transfer runs as one PostgreSQL transaction on one connection (architecture 3.2, 3.3):

1. `BEGIN` at isolation level READ COMMITTED, `lock_timeout = 3s`.
2. Check that the `request_id` (the client's `Idempotency-Key`) has not been used.
3. `SELECT ... FROM account.accounts WHERE account_id IN (src, dst) ORDER BY account_id FOR UPDATE`.
4. Check both accounts are `ACTIVE`, the source belongs to the caller, the user is not `FROZEN`, and the rule of the source type:
   - Current Account: `B + overdraft_limit >= A`, with L_max = $500.00 (SR-2.1).
   - Savings Account: `B - A >= B_min`, with B_min = $100.00 and no overdraft (SR-2.3).
5. `UPDATE` source `balance - A`, `UPDATE` target `balance + A`.
6. `INSERT` the `ledger.transactions` row with status `COMPLETED`.
7. `INSERT` the `outbox.audit_event` row (architecture 4.4).
8. `COMMIT`. On any error: `ROLLBACK`, then record the attempt as a `FAILED` row and a `TRANSFER_FAILED` audit event.

`ledger.transfer_funds(...)` implements steps 2 to 8 as a PL/pgSQL function. Its inner `BEGIN ... EXCEPTION` block is a savepoint, so an error in steps 3 to 7 rolls back both balance updates and the ledger row before the failure is recorded.

## 4.2 ACID for one transfer

| Property | What it means for a transfer | How the design provides it |
|---|---|---|
| **Atomicity** | Both balances change, or neither does. A crash between the debit and the credit cannot leave money missing. | All writes (two `UPDATE`s, ledger row, outbox event) are in one transaction. An error before `COMMIT` triggers `ROLLBACK`; a crash leaves an uncommitted transaction that PostgreSQL discards on recovery. |
| **Consistency** | After every transfer the rules hold: no Current balance below −$500.00, no Savings balance below $100.00, total money unchanged. | The rule check in step 4 runs on locked values. The CHECK constraints C1 to C6 (`ck_accounts_balance_floor`, `ck_accounts_savings_rule`, `ck_transactions_amount`, ...) reject any state that breaks the rules, even if the application check were wrong. |
| **Isolation** | Two transfers on the same account behave as if they ran one after the other. | `SELECT ... FOR UPDATE` takes a row lock on both accounts; a second transfer waits until the first commits and then reads the new balance (section 4.3). |
| **Durability** | Once the customer sees the receipt, the transfer survives a power loss. | `COMMIT` returns only after the WAL record is flushed to disk (`synchronous_commit = on`) and, in production, replicated to the standby (architecture 5.1, 5.2). |

## 4.3 Race condition: the lost update

Sara's Current Account holds $1,200.00 with a $500.00 overdraft, so at most $1,700.00 may leave it. Two requests to send $1,000.00 arrive at the same time.

**Without row locks**, both transactions read $1,200.00, both checks `1200 + 500 >= 1000` pass, and both write. The account ends at −$800.00, beyond the overdraft limit: the second write was based on a stale value (a lost update).

**With `FOR UPDATE`**, the first transaction locks the row. The second transaction blocks on its own `SELECT ... FOR UPDATE` until the first commits, then reads the committed balance of $200.00. Its check `200 + 500 >= 1000` fails and it returns `400 ERR_INSUFFICIENT_FUNDS`. The timeline is written out step by step in Part 3 of `transfer.sql`.

## 4.4 Deadlock avoidance by lock order

A transfer locks two rows. If transfer X (A → B) locked A then B while transfer Y (B → A) locked B then A, each could hold one lock and wait for the other: a deadlock. Our rule is to **always lock in ascending `account_id` order** (`ORDER BY account_id FOR UPDATE`), whatever the direction of the transfer. Both X and Y then request A's row first; one waits, none holds what the other needs, so a cycle cannot form. `lock_timeout = 3s` bounds the wait: a request that cannot get its locks in 3 seconds fails with `503 ERR_SERVICE_UNAVAILABLE` instead of hanging (architecture 5.2).

## 4.5 Isolation level choice

We use **READ COMMITTED** with explicit row locks rather than SERIALIZABLE.

- The only data a transfer depends on is the two account rows, and those are locked. After the lock is granted, PostgreSQL re-reads the latest committed row, so the check always sees the true balance.
- SERIALIZABLE would also be correct, but it aborts conflicting transactions with serialization errors that the application must retry. For a hot account (a salary account receiving many transfers) this means more failed requests, not more safety.
- READ COMMITTED is the PostgreSQL default and gives predictable waits instead of retries.

## 4.6 Idempotency

A network timeout can make the client retry a transfer that has in fact committed. Every money-moving request carries an `Idempotency-Key` header (UUID) stored as `ledger.transactions.request_id` with `UNIQUE` (C7).

- On a retry, step 2 finds the existing row and returns the original result (same `transaction_id`, same receipt); no money moves twice.
- If two copies arrive at exactly the same moment, both may pass step 2, but only one `INSERT` can succeed; the other gets a unique violation, rolls back fully, and returns `409 ERR_DUPLICATE_REQUEST`.

## 4.7 Failures mid-transfer

| Failure | Result |
|---|---|
| Rule check fails (insufficient funds, frozen, wrong owner) | `ROLLBACK`; `FAILED` ledger row with `failure_code` and a `TRANSFER_FAILED` audit event are recorded in a new small transaction; 400/403 to the client |
| Application or database crash before `COMMIT` | Nothing was committed; recovery discards the transaction; the client retries with the same key |
| Crash after `COMMIT` before the response | The transfer is durable; the client's retry returns the stored receipt (section 4.6) |
| Lock wait longer than 3 s | `lock_not_available`; rolled back; `503 ERR_SERVICE_UNAVAILABLE` |

## 4.8 CHECK constraints as the last safety net

The rules are enforced twice. The application (Transaction Processor) checks them first to return clear error codes. The database enforces them again with CHECK constraints C1 to C6 and the immutability triggers on `ledger.transactions` and `audit.audit_logs` (C13). If a code change ever skips or breaks the check, the `UPDATE` itself fails with a check violation and the whole transaction rolls back, so an invalid balance can never be committed. The ledger and the audit trail cannot be edited or deleted after the fact by any role (architecture 4.3).

## 4.9 Prototype note

The v1.0 prototype uses SQLite, which has no row-level locks. Each transfer there runs inside `BEGIN IMMEDIATE`, which takes the database write lock at the start, so two transfers cannot interleave and both balances change or neither does. The production design is the PostgreSQL version above with `SELECT ... FOR UPDATE`.
