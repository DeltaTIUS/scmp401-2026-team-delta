# 4.3 Data Security, Database Isolation and RBAC

This section specifies how customer and money data is protected inside the **Core Banking Database** (the PostgreSQL cluster, section 3.1): encryption at rest, which data lives in which schema, which database role may do what, how the ledger and the audit trail are kept away from administrators, and how the application decides who may see which account. It covers NFR 5.1 (AES-256 at rest), NFR 5.4 (immutable audit trail) and the brief's requirement for least-privilege database credentials.

## 4.3.1 Encryption at rest (AES-256)

| What | How |
|---|---|
| Database storage | All PostgreSQL data volumes (primary and both standbys) are encrypted with **AES-256**. A stolen disk or snapshot is unreadable without the key. |
| Backups and WAL archive | Daily base backups and the archived write-ahead log are encrypted with AES-256 before they leave the server, and stored in a second region. |
| Personal data columns | `customer.full_name`, `customer.email` and the registered mobile number are additionally encrypted per column with AES-256 by the application, so even a database user with SELECT on the table sees only ciphertext unless the application decrypts it. |
| Secrets in the database | Passwords are stored only as BCrypt hashes and one-time codes only as hashes (section 4.1). They are never encrypted-and-reversible. |
| Keys | Held in a key management service (KMS), never in the code, the configuration files or this repository. Keys are rotated yearly; access to the KMS is logged. |

Data in transit to the database is also encrypted: every connection from Banking Core to PostgreSQL and Redis uses TLS (section 3.1).

## 4.3.2 Where the data lives

Each module owns one schema (section 3.2). The Milestone 1 tables (`docs/database/schema.md`) are placed as follows:

| Schema | Owner module | Tables | Notes |
|---|---|---|---|
| `auth` | Auth Module | `credential` (User ID, BCrypt hash, status, lock time) | The SRS actor *Auth Server* = Auth Module + this schema + Redis |
| `account` | Account Engine | `customer`, `account` | Balance CHECK constraints: Current `balance >= -500.00`, Savings `balance >= 100.00` |
| `ledger` | Transaction Processor | `ledger_entry` | Append-only; `request_id` UNIQUE holds the withdrawal's `Idempotency-Key` (section 5.2) |
| `outbox` | shared outbox adapter | `audit_event` | Events waiting for the Outbox Relay; `published_at` is set when sent |
| `audit` | Audit Logger | `audit_log` | Append-only; `event_id` UNIQUE so a duplicate delivery is skipped |

`audit.audit_log` stores `user_id` and `account_id` as plain values without foreign keys into other schemas, so the trail stays complete and independent of the tables it describes.

## 4.3.3 Database roles and privileges (least privilege)

Every component connects with its own role and gets only the privileges it needs. Nobody connects as a superuser in normal operation.

| Role | Used by | `auth` | `account` | `ledger` | `outbox.audit_event` | `audit.audit_log` | DDL |
|---|---|---|---|---|---|---|---|
| `bank_app` | Banking Core modules and the Outbox Relay | SELECT, INSERT, UPDATE on `credential` | SELECT, INSERT, UPDATE | SELECT, INSERT | INSERT, SELECT, UPDATE (`published_at` only) | none | none |
| `audit_writer` | Audit Logger | none | none | none | none | **INSERT only** | none |
| `audit_reader` | `AUDITOR` application role | none | none | none | none | **SELECT only** | none |
| `bank_migrator` | Deployment pipeline, after a reviewed pull request | n/a | n/a | n/a | n/a | n/a | CREATE, ALTER |
| DBA (operations) | Maintenance, backups, replication | none on data | none on data | **none** | none | **none** | through `bank_migrator` only |

Key points:

- **No DELETE anywhere.** No role has DELETE on any table, and `bank_app` has no UPDATE on `ledger` or `audit`. Corrections are made by appending a new entry (Milestone 1 integrity rule 7).
- **No DDL at runtime.** The application cannot create, change or drop tables. If Banking Core were compromised, the attacker could not drop the ledger or change its constraints.
- **Transaction logs isolated from administrators.** DBAs run backups and replication but have no SELECT on `ledger` or `audit`, so they can neither read nor alter the money history. The application itself cannot read the audit trail either; only `audit_reader` can.
- **A second lock on immutability.** A trigger on `ledger.ledger_entry` and `audit.audit_log` rejects any UPDATE or DELETE, so even a privilege granted by mistake cannot change history.

## 4.3.4 Application RBAC

| Role | Who | Can do | Cannot do |
|---|---|---|---|
| `CUSTOMER` | A logged-in customer (after password and one-time code) | Open own accounts, view own balances, deposit into and withdraw from own ACTIVE accounts | See or touch any other customer's account; see audit data |
| `AUDITOR` | Internal auditor | Read the audit trail through `audit_reader` | Change anything; see account screens |

- The role is carried in the signed session token (section 4.1) and checked on every request.
- **Ownership check on every request:** the Account Engine and the Transaction Processor compare the account's `customer_id` with the User ID from the session. If they differ, or the account is not ACTIVE, the answer is "Account not available" (HTTP 404), the same message as for an account that does not exist, so a customer cannot probe other Account IDs.
- `AUDITOR` is an architecture-level role. It has no user interface and no use case in this milestone, so it does not conflict with staff functions being out of scope (SRS 1.3, Product Owner decision D5).

## 4.3.5 Network isolation of the data layer

- PostgreSQL and Redis run in the **private data subnet**, which has no route to or from the internet (section 3.1).
- Security group SG-data accepts connections on 5432 and 6379 **only from the app subnet** (SG-app). The gateway, the internet and the NAT gateway cannot reach the database.
- Replication between the primary and the two standbys runs over TLS inside the data subnet.

## 4.3.6 Threats and controls

| Threat | Control |
|---|---|
| Stolen disk, snapshot or backup | AES-256 encryption at rest; keys in KMS |
| SQL injection reaching the database | Parameterized queries only (section 4.2); `bank_app` has no DELETE and no DDL, which limits the damage |
| Compromised application server | Least-privilege `bank_app` cannot drop tables, delete rows or read the audit trail |
| Insider DBA altering transactions | No SELECT or UPDATE on `ledger` and `audit`; trigger blocks UPDATE and DELETE; every change goes through `bank_migrator` and a reviewed pull request |
| Customer reading another customer's account | Ownership check on every request; generic "Account not available" |
| Direct network access to the database | Data subnet without internet route; SG-data allows only SG-app |

## Traceability

NFR 5.1 (AES-256 at rest); NFR 5.4 (immutable audit trail, UPDATE and DELETE refused); SR-2.1 and SR-2.3 (balance CHECK constraints); SR-3.1, SR-3.2, SR-3.3 (ownership and ACTIVE checks); Product Owner decision D5 (`AUDITOR` role).
