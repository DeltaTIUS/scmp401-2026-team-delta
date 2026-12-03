# 3.2 Component and Interface Breakdown

![Component and interface breakdown of Banking Core](diagrams/components.png)

Source: [`diagrams/components.puml`](diagrams/components.puml) (PlantUML).

This section opens up the **Banking Core** box of the high-level diagram (section 3.1) and shows its internal components, the public interfaces (ports) each one offers, how they depend on each other, which data each one owns, and which external systems they use. The pattern rules behind it (Modular Monolith with Hexagonal modules) are in section 2.1.

## 3.2.1 Components

| Component | Responsibility | Provides (driving ports) | Uses (driven ports and other modules) | Data owned |
|---|---|---|---|---|
| **Auth Module** | Password check with BCrypt, lockout, one-time code, sessions (SR-1.1 to SR-1.3, NFR 5.1) | `LoginUseCase`, `VerifyOtpUseCase`, `LogoutUseCase`, `SessionValidator` | `CredentialRepository` (PostgreSQL), `SessionStore` (Redis), `OtpSender`, `AuditEventPublisher` | `auth` schema, Redis keys |
| **Account Engine** | Opening Current and Savings accounts, balances, account rules (SR-2.1 to SR-2.3, SR-3.3) | `OpenAccountUseCase`, `GetBalanceUseCase`, `AccountLockPort` | `AccountRepository` (PostgreSQL), `SessionValidator`, `AuditEventPublisher` | `account` schema |
| **Transaction Processor** | Atomic withdrawals and deposits (SR-3.1, SR-3.2) | `WithdrawUseCase`, `DepositUseCase` | `AccountLockPort`, `LedgerRepository` (PostgreSQL), `SessionValidator`, `AuditEventPublisher` | `ledger` schema |
| **Notification Adapter** | Delivers the one-time code by SMS | `OtpSender` | SMS Gateway API | none |
| **Outbox Relay** | Forwards committed audit events to the broker | none (background job) | `outbox.audit_event`, RabbitMQ | none (reads the outbox) |
| **Audit Logger** | Appends audit events to the immutable trail (NFR 5.4) | none (queue consumer) | RabbitMQ queue `audit-events`, `AuditRepository` (INSERT only) | `audit` schema |

The REST controllers of each module are its **driving adapters**: the API gateway calls `/api/auth/*`, `/api/accounts` and `/api/transactions/*`, and each controller calls only its own module's use case interfaces.

## 3.2.2 Interfaces

| Interface | Kind | Provided by | Used by | Operations |
|---|---|---|---|---|
| `LoginUseCase` | Driving port | Auth Module | REST controller `/api/auth/login` | Check User ID and password, start a pending login |
| `VerifyOtpUseCase` | Driving port | Auth Module | REST controller `/api/auth/verify-otp` | Check the 6-digit code, create the session |
| `LogoutUseCase` | Driving port | Auth Module | REST controller `/api/auth/logout` | Delete the session |
| `SessionValidator` | Internal API | Auth Module | Account Engine, Transaction Processor (on every request) | Verify the JWT and the Redis session record, refresh last activity |
| `OpenAccountUseCase` | Driving port | Account Engine | REST controller `POST /api/accounts` | Open a Current or Savings account (Savings needs at least B_min = $100.00) |
| `GetBalanceUseCase` | Driving port | Account Engine | REST controller `GET /api/accounts` | Read the customer's own accounts and balances |
| `AccountLockPort` | Internal API | Account Engine | Transaction Processor | `lockAccount(accountId)` (`SELECT ... FOR UPDATE`), `updateBalance(accountId, newBalance)` |
| `WithdrawUseCase` | Driving port | Transaction Processor | REST controller `/api/transactions/withdraw` | Atomic withdrawal (section 3.3) |
| `DepositUseCase` | Driving port | Transaction Processor | REST controller `/api/transactions/deposit` | Atomic deposit |
| `OtpSender` | Driven port | Notification Adapter | Auth Module | Send a code to the registered mobile number |
| `AuditEventPublisher` | Driven port | Outbox adapter (shared) | Auth Module, Account Engine, Transaction Processor | Insert one event into `outbox.audit_event` in the caller's current transaction |

## 3.2.3 Dependency rules

These rules keep the modules loosely coupled even though they are deployed together:

1. **Only through interfaces.** A module may call another module only through the interfaces listed above. It never imports another module's internal classes.
2. **Only its own schema.** Each module reads and writes only its own schema. The Transaction Processor never runs SQL on `account`; it asks the Account Engine through `AccountLockPort`.
3. **No cycles.** Dependencies point one way: Transaction Processor → Account Engine → Auth Module (`SessionValidator`). The Auth Module depends on no other business module.
4. **Infrastructure behind ports.** PostgreSQL, Redis, RabbitMQ and the SMS gateway are reached only through driven ports, so JUnit tests replace them with mock adapters (NFR 5.3).
5. **Audit is fire-and-record.** Modules hand audit events to `AuditEventPublisher` and never call the Audit Logger directly. The Audit Logger is reached only through the queue.

Rules 1 and 2 are checked in code review on every pull request.

## 3.2.4 Database isolation vs shared schema

The system uses **one PostgreSQL cluster with a separate schema per module**: `auth`, `account`, `ledger`, `outbox` and `audit`.

| Option | Description (Chapter 5.1) | Why accepted or rejected |
|---|---|---|
| One shared schema | All tables together, any module can query any table (shared database, Figure 4.2, with no boundaries) | **Rejected.** Any module could read the credential table or write the ledger; a change for one feature can break another. |
| Database per module | Each module has its own database (multiple database architecture, Figure 4.3) | **Rejected.** A withdrawal must update the account and append the ledger entry in one transaction. Across two databases that needs a distributed transaction or a Saga, and the balance would be temporarily wrong. |
| **Schema per module in one cluster** | One database, but each module owns its schema | **Selected.** Ownership is clear and enforced, yet the Transaction Processor and the Account Engine still share **one local transaction** on the same connection for account + ledger + outbox. |

Within one withdrawal, the Account Engine locks and updates its row in `account`, the Transaction Processor inserts into `ledger`, and the outbox adapter inserts into `outbox`. Three owners, three schemas, one atomic commit (section 3.3). Database roles and privileges are in section 4.3.

## 3.2.5 External dependencies

| External system | Used by | Through | Isolation |
|---|---|---|---|
| SMS Gateway (third-party API) | Notification Adapter | `OtpSender` port, HTTPS through the NAT gateway | Outbound only. If it fails, only new logins stop at the code step (SR-1.3); existing sessions continue. A different provider means one new adapter. |
| RabbitMQ | Outbox Relay, Audit Logger | AMQPS | Off the customer's path: events wait in the outbox if it is down (section 4.4). |
| Redis | Auth Module | `SessionStore` port, RESP over TLS | Holds no money data. If it is down, the system fails closed (section 5.2). |

## 3.2.6 Data flows

| Flow | Path through the components |
|---|---|
| Log In (UC-01) | Gateway → `LoginUseCase` → `CredentialRepository` (BCrypt) → `OtpSender` → SMS; then `VerifyOtpUseCase` → `SessionStore` (session created) → `AuditEventPublisher` |
| Check Balance (UC-04) | Gateway → `GetBalanceUseCase` → `SessionValidator` → `AccountRepository` (read) → `AuditEventPublisher` |
| Withdraw Funds (UC-03) | Gateway → `WithdrawUseCase` → `SessionValidator` → `AccountLockPort.lockAccount` → rule check → `AccountLockPort.updateBalance` → `LedgerRepository` → `AuditEventPublisher` → commit |
| Audit trail | `outbox.audit_event` → Outbox Relay → RabbitMQ `audit-events` → Audit Logger → `audit.audit_log` |

## Traceability

SR-1.1 to SR-1.3 (Auth Module); SR-2.1 to SR-2.3 and SR-3.3 (Account Engine); SR-3.1 and SR-3.2 (Transaction Processor); NFR 5.3 (ports allow mock-based JUnit tests); NFR 5.4 (Audit Logger, outbox).
