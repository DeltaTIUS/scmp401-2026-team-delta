# 3.3 Atomic Transaction Sequence: Withdraw Funds

![Sequence diagram of an atomic withdrawal](diagrams/withdrawal-sequence.png)

Source: [`diagrams/withdrawal-sequence.puml`](diagrams/withdrawal-sequence.puml) (PlantUML).

The diagram shows the end-to-end flow of **Withdraw Funds** (UC-03, SR-3.1), the core financial operation of the system. It was chosen over a fund transfer because transfers are out of scope (SRS 1.3), while a withdrawal still exercises every element the architecture must protect: the session check, the overdraft and minimum-balance rules, the row lock, the commit, the rollback and the audit trail.

A Current-to-Savings transfer would follow exactly the same flow inside one transaction, with **both** account rows locked by `SELECT ... FOR UPDATE`, always in the same order (lowest Account ID first) so that two opposite transfers cannot deadlock. Transfers remain future scope (SRS 1.3).

## Participants

| Participant | Component (section 3.2) | Zone (section 3.1) | Role in this flow |
|---|---|---|---|
| Customer | Web Client (React) | Internet | Sends the withdrawal request |
| WAF + API Gateway | Cloud WAF, Nginx | Public subnet (DMZ) | OWASP rule check, TLS 1.3 termination, rate limit, routing |
| Auth filter | Auth Module, `SessionValidator` | Private app subnet | Verifies the JWT and the session record in Redis |
| Transaction Processor | `WithdrawUseCase` | Private app subnet | Owns the transaction boundary, applies the balance rule, writes the ledger and the outbox event |
| Account Engine | `AccountLockPort` | Private app subnet | Locks and updates the account row in its own `account` schema |
| PostgreSQL | Core Banking Database (primary + two synchronous standbys) | Private data subnet | Holds the row lock, guarantees atomic commit or rollback |
| Outbox Relay, RabbitMQ | Banking Core, queue `audit-events` | Private app subnet | Carries the audit event after the commit |
| Audit Logger | Audit Logger module | Private app subnet | Appends the event to `audit.audit_log` |

All module calls inside Banking Core are in-process Java calls on the same database connection, so the Account Engine's lock and update and the Transaction Processor's inserts belong to **one** PostgreSQL transaction. Each module still writes only its own schema (section 4.3).

## Preconditions

1. The customer is logged in (UC-01): password verified with BCrypt and the 6-digit SMS code accepted (SR-1.1, SR-1.3).
2. The session record exists in Redis and has not been idle for 15 minutes (NFR 5.1, section 4.1).
3. The account belongs to the customer and its status is ACTIVE (SR-3.1).
4. The request arrives over HTTPS with TLS 1.3 and passes the WAF and the gateway rate limit (section 4.2).

## Main flow

1. The browser sends `POST /api/transactions/withdraw` with the Account ID, amount A and an `Idempotency-Key` header (a new UUID per withdrawal). The key is stored as `request_id` on the ledger entry under a UNIQUE constraint, so a retry after a lost response returns the original result instead of withdrawing twice (section 5.2).
2. The WAF checks the request against the OWASP Core Rule Set; Nginx applies the limit of 60 requests per minute per session and forwards the request over internal TLS to a healthy Banking Core instance.
3. `SessionValidator` checks the session in Redis. If it is missing or idle for more than 15 minutes, the response is **401** and the customer is sent to Log In; nothing is withdrawn.
4. The Transaction Processor checks A > $0.00. If not, it returns **ERR_INVALID_AMOUNT** before any account data is read.
5. `BEGIN`. The Account Engine runs `SELECT ... FOR UPDATE` on the account row. From this moment until the end of the transaction no other transaction can change or lock this row.
6. If the account is not the customer's or not ACTIVE: `ROLLBACK`, "Account not available".
7. **Verify Balance** (SRS UC-03 include) applies the rule of the account type:
   - Current Account (SR-2.1): allowed if `Balance + L_max >= A`, with L_max = $500.00.
   - Savings Account (SR-2.3): allowed if `Balance - A >= B_min`, with B_min = $100.00.
8. If allowed: `UPDATE` the balance to `Balance - A`; `INSERT` the ledger entry (**Record Ledger Entry**); `INSERT` the audit event into `outbox.audit_event`; `COMMIT`. The response is **200** with the amount and the new balance.
9. After the commit, the **Outbox Relay** picks up the event, publishes it to RabbitMQ and marks it published; the **Audit Logger** appends it to `audit.audit_log` (section 4.4). This part is asynchronous and does not delay the customer.

## Rollback cases

| Case | When | What the database does | Customer sees | Audited |
|---|---|---|---|---|
| Insufficient funds | Step 7 fails | `ROLLBACK`: balance, ledger and outbox unchanged | ERR_INSUFFICIENT_FUNDS, Display Overdraft Warning (UC-03 ext. 3a) | Yes: `WITHDRAWAL_REJECTED` is written in a separate small transaction after the rollback, because the rolled-back transaction leaves no trace |
| Account not available | Step 6 | `ROLLBACK` | "Account not available" | Yes, as a rejected withdrawal |
| Database error or lock timeout | Any statement in steps 5 to 8 fails, or the lock is not obtained within 3 seconds (`lock_timeout`) | `ROLLBACK` | "Transaction could not be completed, please try again" | Written to the application error log; the money data is unchanged |
| Banking Core instance crashes before `COMMIT` | Anywhere between `BEGIN` and `COMMIT` | The connection drops and PostgreSQL aborts the open transaction automatically | The request fails; the customer can retry (section 5.2) | Nothing was committed, so there is nothing to audit |

The worked example from Milestone 1 (SR-3.1): a Current Account with a balance of $200.00. A withdrawal of $700.00 is allowed, since 200 + 500 = 700 >= 700, and the new balance is -$500.00. A withdrawal of $701.00 is rejected, since 700 < 701; the transaction rolls back, the balance stays $200.00, no ledger entry is written and the customer sees ERR_INSUFFICIENT_FUNDS. For a Savings Account with $500.00, $400.00 is allowed (new balance $100.00) and $400.01 is rejected.

## How the flow guarantees ACID

| Property | How this flow provides it |
|---|---|
| **Atomicity** | The balance update, the ledger entry and the outbox event are written inside one PostgreSQL transaction. Either `COMMIT` makes all three permanent or `ROLLBACK` (explicit, or automatic when the connection is lost) discards all three. There is no state in which the balance changed but the ledger entry is missing. |
| **Consistency** | The application checks the balance rule (SR-2.1, SR-2.3) while holding the lock. The database enforces the same rules again with CHECK constraints (`balance >= -500.00` for Current, `balance >= 100.00` for Savings, `amount > 0`), so even a coding error cannot store a forbidden balance: the statement fails and the transaction rolls back. |
| **Isolation** | `SELECT ... FOR UPDATE` locks the account row. A second withdrawal on the same account waits at its own `SELECT ... FOR UPDATE` until the first commits, then reads the **new** balance. Two withdrawals can therefore never both pass the check against the same old balance (no lost update). Withdrawals on different accounts lock different rows and run in parallel. The default `READ COMMITTED` level is sufficient because the row lock serialises access to the only row whose value decides the outcome. |
| **Durability** | `COMMIT` returns only after the write-ahead log is flushed on the primary **and** confirmed by at least one of the two synchronous standbys (`synchronous_standby_names = 'ANY 1 (standby1, standby2)'`). A confirmed withdrawal survives a crash or even the loss of the primary (RPO = 0, sections 5.1 and 5.2). |

## Why the audit is asynchronous but the money is not

The money movement must be correct the instant the customer sees "200 OK", so it is synchronous ACID. The audit trail must be complete, but it does not need to be written within the same millisecond. Writing the event to the outbox **inside** the money transaction ties the two together: the event exists if and only if the withdrawal committed. Delivering it to the audit log **after** the commit keeps RabbitMQ and the Audit Logger off the customer's critical path, so a slow or unavailable broker never blocks a withdrawal (sections 4.4 and 5.2).

## Traceability

UC-03 (Withdraw Funds, includes Verify Balance and Record Ledger Entry, extended by Display Overdraft Warning); SR-3.1, SR-2.1, SR-2.3; NFR 5.1 (session timeout, TLS 1.3); NFR 5.4 (audit trail); JUnit `WithdrawalAtomicTest`.
