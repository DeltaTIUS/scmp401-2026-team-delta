# 1. Introduction and Architectural Drivers

## 1.1 Purpose of this Document

This document specifies the software system architecture of the Secure Web-Based Banking System for Milestone 2 (Sprint 2). It turns the requirements of the Milestone 1 Software Requirements Specification ([`docs/SRS.md`](../SRS.md)) into a solution design: the architectural patterns, the components and their interfaces, the security architecture, and the quality attribute trade-offs.

Every design decision in this document names the SRS requirement it satisfies (UR-x, SR-x.y, or the NFR section). Section 6 lists this traceability in full. The intended readers are the course instructor, the members of Team Delta, and any developer who later implements the system.

## 1.2 Scope Carried Over from the SRS

### In scope

The architecture covers exactly the five user requirements of the SRS. Each one maps to a component of the architecture:

| User requirement | System requirements | Architectural element |
|---|---|---|
| UR-1 Security and Authentication | SR-1.1, SR-1.2, SR-1.3 | Auth Module, Redis session store, Notification Adapter to the SMS Gateway |
| UR-2 Account Creation | SR-2.1, SR-2.2, SR-2.3 | Account Engine (`OpenAccountUseCase`) |
| UR-3 Balance Inquiry | SR-3.3 | Account Engine (`GetBalanceUseCase`), reading from the primary database |
| UR-4 Deposit | SR-3.2 | Transaction Processor (`DepositUseCase`) |
| UR-5 Withdrawal | SR-3.1, SR-2.1, SR-2.3 | Transaction Processor (`WithdrawUseCase`) |

### SRS actors in the architecture

The SRS use case model (SRS 1.2, 6.1) places three actors outside the boundary of the web application. The architecture opens that boundary and shows how each actor is realised:

| SRS actor | Realised in the architecture as |
|---|---|
| Customer | A user of the Web Client (browser), with the application role `CUSTOMER` |
| Auth Server | The Auth Module of Banking Core, together with the `auth` schema and the Redis session store |
| Core Banking Database | The PostgreSQL 16 cluster (primary and synchronous standby) |

The use case diagram of Milestone 1 therefore remains valid: it shows the system from the customer's point of view, and this document shows how the system is built inside.

### Out of scope, and what it means for the architecture

The out-of-scope list in SRS 1.3 is not only a list of missing features. Each item removes a part of the architecture:

| Out of scope (SRS 1.3) | Consequence for the architecture |
|---|---|
| Native mobile applications | One client channel only, the web client. There is no mobile channel and no Backend for Frontend (BFF). The mobile client is drawn greyed out in the block diagram (Section 3.1). |
| Transfers between accounts, to other customers or other banks | The atomic flow is a single-account withdrawal or deposit (Section 3.3). A transfer would use the same flow with both account rows locked in one transaction; it is future scope. |
| Account creation by staff, and back-office administration | `CUSTOMER` is the only role with a user interface. There are no staff screens or staff APIs. |
| Customer registration and onboarding | There is no registration endpoint. Each customer is assumed to exist in the `auth` schema with a verified mobile number, which SR-1.3 uses for the one-time code. |
| Bill payments, cheques, cards, loans, foreign currency | No connection to external payment networks. The SMS Gateway is the only external dependency. All amounts are in USD. |
| Closing accounts, changing interest rates or overdraft limits | L_max = $500.00, B_min = $100.00 and r = 2.5% are fixed configuration values. No administration API changes them. |
| Physical cash handling | A withdrawal ends when the balance is updated and the ledger entry is written. |

### Additions to the SRS in this milestone

Two points go slightly beyond the SRS. Both are recorded in the decision log (Section 7):

- **Read-only `AUDITOR` role.** Besides `CUSTOMER`, the architecture defines an `AUDITOR` role that may only read the audit log. It has no user interface and no use case in this milestone. It exists so that transaction logs can be reviewed without giving administrators access to them, as the brief requires (Task 3). It does not conflict with staff functions being out of scope, because an auditor cannot create, change or delete anything.
- **Wider audit scope.** SRS 5.4 requires an audit entry for every monetary transaction and every security event. The architecture also audits every balance inquiry and every login attempt, successful or not, as the Milestone 2 brief asks (Section 4.4).
