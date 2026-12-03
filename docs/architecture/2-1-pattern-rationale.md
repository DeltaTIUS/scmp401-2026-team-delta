# 2.1 Architectural Pattern Selection and Rationale

This section answers the first three rationale questions of the brief: which pattern was selected (a), how it satisfies the non-functional requirements of the Milestone 1 SRS (b), and what it costs (c). The evaluation of rejected alternatives (d) is in [2-1d-alternatives.md](2-1d-alternatives.md).

## 2.1 (a) Selected pattern: a hybrid of three

The Secure Banking Application uses a **hybrid architecture**: a **Modular Monolith** as the deployment structure, **Hexagonal Architecture (Ports and Adapters)** inside each module, and **Event-Driven Architecture limited to the audit trail**. Each pattern is used only where it solves a problem the SRS actually poses.

The deciding requirement is atomicity. Every withdrawal and deposit must change the balance and append the ledger entry as one transaction that either completes fully or has no effect (SR-3.1, SR-3.2). The selected hybrid keeps every money movement inside **one local ACID transaction in one database**, while still giving the security-critical code strict boundaries.

### Modular Monolith: the deployment structure

A modular monolith is a single deployment unit divided into strictly isolated modules (bounded contexts) that communicate only through public module APIs, with schema isolation at the database layer (Chapter 5.2, Pattern 2).

In our system the single deployable is **Banking Core**, a Java 17 / Spring Boot application, run as two identical instances behind the API gateway. It contains five modules:

| Module | Responsibility | Owns |
|---|---|---|
| Auth Module | Password check, lockout, one-time code, sessions (SR-1.1 to SR-1.3) | `auth` schema, Redis sessions |
| Account Engine | Opening accounts, balances, account rules (SR-2.1 to SR-2.3, SR-3.3) | `account` schema |
| Transaction Processor | Atomic withdrawals and deposits (SR-3.1, SR-3.2) | `ledger` schema |
| Audit Logger | Writing the append-only audit trail (NFR 5.4) | `audit` schema |
| Notification Adapter | Sending the one-time code through the SMS gateway | none |

Beside the modules, Banking Core runs the **Outbox Relay**, a small background component that forwards audit events from the database to the message broker (see Event-Driven Architecture below).

Modules call each other **in-process through Java interfaces**, never by reaching into another module's classes or tables. Because all modules share one PostgreSQL database, the Transaction Processor can update the `account` row and insert the `ledger` entry in the same local transaction. The component breakdown in section 3.2 lists every public interface.

### Hexagonal Architecture: inside each module

Hexagonal architecture isolates the core domain logic from infrastructure: driving adapters (such as REST controllers) call driving ports (use case interfaces), and driven ports (repository interfaces) are implemented by driven adapters (database, message queue) (Chapter 5.2, Pattern 7).

In our system each module keeps its business rules, such as the withdrawal check `Balance + L_max >= A` for Current Accounts and `Balance - A >= B_min` for Savings Accounts, in a domain core with no framework code. Around it:

- **Driving ports** are use cases, for example `LoginUseCase`, `WithdrawUseCase`, `GetBalanceUseCase`. The REST controllers are the driving adapters.
- **Driven ports** are interfaces the core needs, for example `CredentialRepository`, `AccountRepository`, `LedgerRepository`, `SessionStore`, `OtpSender`, `AuditEventPublisher`. PostgreSQL, Redis, RabbitMQ and the SMS gateway are the driven adapters behind them.

This is what makes the automated JUnit suite (NFR 5.3) practical: tests replace the database and the SMS gateway with mock adapters and test the rules directly. It also keeps infrastructure replaceable; changing the SMS provider changes one adapter, not the Auth Module.

### Event-Driven Architecture: for the audit trail only

Event-driven architecture lets producers and consumers communicate asynchronously through an event broker, decoupling their timelines through eventual consistency (Chapter 5.2, Pattern 6).

We use it for **one flow only: audit events**. When a module completes an auditable action (a login attempt, a lockout, a deposit, a withdrawal, a balance inquiry), it inserts an audit event into the table `outbox.audit_event` **in the same database transaction** as the action itself. The **Outbox Relay** inside Banking Core publishes these rows to the RabbitMQ queue `audit-events`, and the **Audit Logger** consumes them and appends them to `audit.audit_log`. This is the *transactional outbox* technique: an event exists if and only if its action committed, so no audit entry can be lost or invented.

**Money movements are never event-driven.** Balances and ledger entries are always written synchronously, inside one ACID transaction. Only the audit copy travels asynchronously, so a slow or unavailable broker never delays or blocks a customer's transaction.

## 2.1 (b) Mapping to the non-functional requirements

Each row links an SRS requirement to the architectural mechanism that satisfies it, the component where it lives, and how it is verified.

| SRS requirement | Architectural mechanism | Where | How it is verified |
|---|---|---|---|
| UR-1, SR-1.1: password verification | BCrypt cost factor 12; only hashes stored; generic error message | Auth Module, `auth` schema | JUnit (`AuthenticationTest`): stored hash starts with `$2b$12$` |
| SR-1.2: lockout after 3 failures in 5 minutes | Failed-attempt counter with expiry in Redis; LOCKED status with unlock time | Auth Module, Redis | JUnit with a controllable clock |
| SR-1.3: one-time verification code | 6-digit code, hashed in Redis, 5-minute expiry, single use; sent through the `OtpSender` port | Auth Module, Notification Adapter, SMS Gateway | JUnit with a mock `OtpSender`; manual check that no account page loads with only a password |
| NFR 5.1: TLS 1.3 for all client traffic | TLS 1.3 terminated at the API gateway; TLS on every internal hop | Nginx API Gateway; all internal links | Wireshark audit; a forced TLS 1.2 connection must fail |
| NFR 5.1: AES-256 at rest | Encrypted PostgreSQL storage and backups | Core Banking Database | Storage configuration review |
| NFR 5.1: 15-minute idle session timeout | Signed JWT in an HttpOnly cookie plus a session record in Redis with last-activity time (section 4.1) | Auth Module, Redis | Manual idle test; JUnit on `SessionValidator` |
| NFR 5.2: balance inquiry < 1.5 s at 50 concurrent requests | Single process (no network hops between modules); indexed primary-key read; Redis session check; 2 app instances behind the gateway | Banking Core, PostgreSQL primary, Redis | Apache JMeter, 50 threads (section 5.2) |
| NFR 5.2: ≥ 99.9% availability | Two Banking Core instances with health checks; PostgreSQL primary with two standbys and automatic failover; Redis replica; no single point of failure on the request path | Gateway, Banking Core, data subnet | Uptime monitoring every minute (section 5.2) |
| SR-3.1, SR-3.2: atomic withdrawal and deposit | One local transaction: lock the account row, check the rule, update the balance, insert the ledger entry and the outbox event, commit; any failure rolls back all of it | Transaction Processor, Account Engine, one PostgreSQL database | JUnit (`WithdrawalAtomicTest`, `DepositTest`) including rollback cases (section 3.3) |
| NFR 5.4: immutable audit trail | Transactional outbox → RabbitMQ → Audit Logger; append-only `audit.audit_log`; INSERT-only database role; UPDATE and DELETE refused | Outbox Relay, RabbitMQ, Audit Logger, `audit` schema | Database audit review (section 4.4) |
| NFR 5.3: JUnit must pass before merge | Hexagonal ports let every business rule be tested with mock adapters, without a running database | Every module | GitHub Actions CI on each pull request |

The architecture also audits **every balance inquiry and every login attempt**, as the brief requires. This goes beyond SRS 5.4, which names monetary transactions and security events; the decision is recorded in section 7.

## 2.1 (c) Trade-offs

Every choice above gives something up. These are the four main trade-offs and why we accept each one.

### Operational simplicity vs fault isolation

**We chose:** one deployable application instead of separate services.
**We gain:** one build, one deployment and one process to monitor; no network calls between modules; simple local debugging. For a system sized at 50 concurrent requests, this is the right amount of operational effort.
**We give up:** fault isolation. A serious bug, such as a memory leak in one module, can bring down the whole instance, including every other module.
**How we limit it:** two identical instances behind the gateway with health checks, so the gateway stops routing to a failed instance; strict module boundaries so a defect stays inside its module's code; and the JUnit suite running on every pull request.

### Immediate ACID consistency vs decoupling

**We chose:** synchronous ACID transactions for all money, and asynchronous events only for the audit trail.
**We gain:** a balance is always exactly right, immediately after every transaction. A withdrawal can never be half-done.
**We give up:** the decoupling and elasticity of a fully event-driven design. The Transaction Processor and Account Engine are tightly bound by the shared transaction.
**Where we accept eventual consistency:** only in the audit trail. An audit entry may appear in `audit.audit_log` a few seconds after the transaction, but the outbox guarantees it arrives.

### One shared database vs a database per service

**We chose:** one PostgreSQL cluster with a separate schema per module. Chapter 5.1 calls this a shared database architecture (Figure 4.2), as opposed to a multiple database architecture (Figure 4.3).
**We gain:** one transaction can cover the account, the ledger and the outbox. Chapter 5.1 recommends a shared database with locking and transaction management when structured data is updated by several features, which is exactly the withdrawal case. A multiple database architecture would need an extra consistency mechanism (Chapter 5.1's component C3), which for money means a Saga with compensating actions and temporarily wrong balances.
**We give up:** independent change. If one module needs a database change that slows the database, the others feel it, as Chapter 5.1 warns.
**How we limit it:** schema ownership. Each module reads and writes only its own schema, so a module's tables can be changed without touching another module's code (section 4.3).

### Centralized vs distributed security

**We chose:** authentication and session checks are centralized in the Auth Module, but the protection around them is layered: WAF, then gateway (TLS and rate limiting), then session validation, then database roles.
**We gain:** one place implements the security rules, so they are easier to build, review and keep correct (Chapter 5.1: a centralized security architecture is easier to design and protect).
**We give up:** if the Auth Module itself were compromised, the attacker would have every session. Chapter 5.1's warning applies: in a centralized design a breach loses everything in that location.
**How we limit it:** layered protection, as in Chapter 5.1's authentication layers (Figure 4.5). Passwords are stored only as BCrypt hashes, one-time codes only as hashes, money data is in separate schemas behind separate least-privilege database roles, and the audit log can only be appended to. Breaking one layer does not open the others.

## 2.1 (d) Why the alternatives were rejected

The evaluation of all twelve patterns in Chapter 5.2, including why a pure Monolith, Microservices and a pure Event-Driven design were rejected, is in [2-1d-alternatives.md](2-1d-alternatives.md).
