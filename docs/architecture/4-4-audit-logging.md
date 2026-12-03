# 4.4 Immutable Audit Logging

The audit trail records every security-relevant and money-relevant event in an append-only log that nobody, including administrators, can edit or delete. It satisfies SRS 5.4 (every monetary transaction and every security event appends exactly one immutable entry with a timestamp and the User ID) and goes beyond it, as the Product Owner decided, by also auditing every balance inquiry and every login attempt (decision log, section 7).

## What is logged

| Event type | Produced by | When |
|---|---|---|
| `LOGIN_SUCCESS` | Auth Module | Password and one-time code both accepted (SR-1.1, SR-1.3) |
| `LOGIN_FAILED` | Auth Module | Wrong User ID or password, wrong or expired one-time code |
| `ACCOUNT_LOCKED` | Auth Module | Third failed password within 5 minutes (SR-1.2) |
| `LOGOUT` | Auth Module | Customer logs out, or the session expires after 15 minutes idle |
| `DEPOSIT_ACCEPTED` / `DEPOSIT_REJECTED` | Transaction Processor | Every deposit request that reaches the processor (SR-3.2) |
| `WITHDRAWAL_ACCEPTED` / `WITHDRAWAL_REJECTED` | Transaction Processor | Every withdrawal request that reaches the processor (SR-3.1), including ERR_INSUFFICIENT_FUNDS |
| `BALANCE_INQUIRY` | Account Engine | Every balance view (SR-3.3) |
| `ACCOUNT_OPENED` | Account Engine | A new Current or Savings account (SR-2.1, SR-2.3) |

## Fields of an audit entry

| Field | Meaning |
|---|---|
| `event_id` | UUID generated when the event is created; unique key of the audit log |
| `occurred_at` | Timestamp of the action, taken from the database clock inside the transaction |
| `user_id` | The User ID who acted (for a failed login, the User ID that was entered) |
| `event_type` | One of the types above |
| `account_id` | The account concerned, if any |
| `amount` | A, for deposits and withdrawals |
| `result` | `SUCCESS`, or the error code such as `ERR_INSUFFICIENT_FUNDS` |
| `source_ip` | Client IP address as forwarded by the API Gateway; filled for login events (`LOGIN_SUCCESS`, `LOGIN_FAILED`, `ACCOUNT_LOCKED`) to support investigations of brute-force attempts |
| `logged_at` | When the Audit Logger appended the entry |

No passwords, one-time codes, session tokens or contact details are ever written to the audit log.

## How an event travels: the transactional outbox

```
module transaction                       after COMMIT (asynchronous)
┌───────────────────────────────┐
│ BEGIN                         │       Outbox Relay          RabbitMQ           Audit Logger
│ UPDATE / INSERT own data      │  ──►  SELECT ... FOR   ──►  queue        ──►  INSERT INTO
│ INSERT outbox.audit_event     │       UPDATE SKIP LOCKED    audit-events      audit.audit_log
│ COMMIT                        │       publish, mark         (AMQPS)           ON CONFLICT
└───────────────────────────────┘       published_at                            (event_id) DO NOTHING
```

1. **Write.** The module that performs the action inserts the event into `outbox.audit_event` **in the same database transaction** as its own change. A withdrawal's outbox row commits together with the balance update and the ledger entry (section 3.3).
2. **Relay.** The **Outbox Relay** runs inside each Banking Core instance. Every 500 ms it selects unpublished rows with `SELECT ... FOR UPDATE SKIP LOCKED`, so the two instances never pick the same row. It publishes each event to the RabbitMQ queue `audit-events` with publisher confirms and then sets `published_at`.
3. **Append.** The **Audit Logger** consumes the queue and inserts the event into `audit.audit_log` using the `audit_writer` database role, then acknowledges the message.

### Why an outbox instead of publishing directly

Publishing to RabbitMQ directly from the money transaction would create two failure windows. If the application published first and the transaction then rolled back, the audit log would contain a withdrawal that never happened. If it committed first and crashed before publishing, a real withdrawal would be missing from the audit log. With the outbox, the event and the change share one transaction: **an event exists if and only if the action committed**. Nothing can be lost and nothing can be invented.

### Delivery guarantees

- **At-least-once.** If the relay crashes after publishing but before setting `published_at`, the event is published again after restart. If the Audit Logger crashes before acknowledging, RabbitMQ delivers the message again.
- **Exactly one entry.** Duplicates are harmless because `event_id` is unique in `audit.audit_log` and the insert uses `ON CONFLICT (event_id) DO NOTHING`. At-least-once delivery plus an idempotent insert gives exactly one entry per event, as SRS 5.4 requires.
- **Broker unavailable.** Events stay in `outbox.audit_event` until RabbitMQ returns, then the backlog is published in order. Customers are not affected (section 5.2).
- **Queue durability.** `audit-events` is a durable queue with persistent messages, so a broker restart does not lose queued events.

## Immutability and isolation from administrators

| Control | Effect |
|---|---|
| `audit_writer` role has **INSERT only** on `audit.audit_log` | The Audit Logger can add entries but cannot change or remove them |
| No role has UPDATE or DELETE on `audit.audit_log` | Any UPDATE or DELETE is refused by PostgreSQL. A database trigger additionally rejects UPDATE and DELETE, so even a mis-granted privilege cannot alter history |
| `audit_reader` role has **SELECT only** | Used by the read-only `AUDITOR` application role; auditors can read but not change |
| DBAs and `bank_app` have no SELECT on audit data | Administrators cannot read or tamper with the trail; the banking application cannot read it either |
| `bank_migrator` is used only by the deployment pipeline | Schema changes go through a reviewed pull request, never by hand |
| AES-256 encrypted storage and backups | A stolen disk or backup does not expose the log |

The full role and privilege matrix is in section 4.3 (Data Security, Database Isolation and RBAC).

A correction is never made by editing an entry. If an event needs to be annotated, a new entry is appended that refers to the original `event_id`, as with the ledger (database integrity rule 7).

## Traceability

SRS 5.4 (audit trail, 0 entries edited or deleted); SR-1.2 (lockout audit entry); SR-3.1, SR-3.2, SR-3.3; brief Task 3 (asynchronous, append-only audit of transfers, balance inquiries and login attempts); Product Owner decision D4 (section 7).
