# Software System Architecture: Secure Web-Based Banking System

SCMP 401 Software Engineering Studio, Milestone 2 (Sprint 2).

This folder is the architecture document for the system specified in [`docs/SRS.md`](../SRS.md) (Milestone 1). It explains which architecture we chose and why, shows it in three diagrams, specifies the security architecture, and analyses the quality attribute trade-offs. Every section traces back to the SRS requirement IDs (UR-x, SR-x.x, NFR 5.x).

**Architecture in one line:** a hybrid of a **Modular Monolith** (one deployable, strict module boundaries), **Hexagonal / Ports and Adapters** inside each module, and **Event-Driven** messaging used only for the audit trail, so that every withdrawal and deposit stays one local ACID transaction.

## Sections

Read them in this order. Each section is its own file so that each part has one owner.

| § | Section | File | Owner |
|---|---|---|---|
| 1 | Introduction and architectural drivers | [1-introduction.md](1-introduction.md) | Mina |
| 2.1 (a)-(c) | Selected pattern, NFR mapping, trade-offs | [2-1-pattern-rationale.md](2-1-pattern-rationale.md) | Rozyar |
| 2.1 (d) | Alternative pattern evaluation (all 12 patterns) | [2-1d-alternatives.md](2-1d-alternatives.md) | Mina |
| 3.1 | High-level architecture block diagram | [3-1-high-level-block-diagram.md](3-1-high-level-block-diagram.md) | Rozyar |
| 3.2 | Component and interface breakdown | [3-2-components.md](3-2-components.md) | Sahand |
| 3.3 | Atomic transaction sequence: Withdraw Funds | [3-3-transaction-sequence.md](3-3-transaction-sequence.md) | Rozi |
| 4.1 | Authentication and session security | [4-1-auth-session.md](4-1-auth-session.md) | Rozyar |
| 4.2 | Edge security: TLS, WAF, rate limiting, CORS, input sanitization | [4-2-edge-security.md](4-2-edge-security.md) | Ara |
| 4.3 | Data security, database isolation and RBAC | [4-3-data-isolation-rbac.md](4-3-data-isolation-rbac.md) | Sahand |
| 4.4 | Immutable audit logging | [4-4-audit-logging.md](4-4-audit-logging.md) | Rozi |
| 5.1 | CAP theorem analysis | [5-1-cap-theorem.md](5-1-cap-theorem.md) | Sahand |
| 5.2 | Latency, availability and failure recovery | [5-2-latency-availability.md](5-2-latency-availability.md) | Rozi |
| 6 | Traceability: SRS to architecture | [6-traceability.md](6-traceability.md) | Aiman |
| 7 | Version control and decision log | [7-version-control-decisions.md](7-version-control-decisions.md) | Aiman |

## Where the assignment tasks are answered

| Task | Where |
|---|---|
| 1. Pattern selection and rationale | §1 (drivers), §2.1 (a)-(c), §2.1 (d) |
| 2. Architectural modeling | §3.1, §3.2, §3.3 and the `diagrams/` folder |
| 3. Security architecture and quality attributes | §4.1 to §4.4 (security), §5.1 (CAP), §5.2 (latency, availability) |
| 4. GitHub workflow and version control | §7, and this repository's branches, pull requests and history |
| 5. Presentation | [`presentation/`](presentation/) |

## Diagrams

All diagrams are in [`diagrams/`](diagrams/), each as an editable PlantUML source (`.puml`) next to its high-resolution PNG export:

| Diagram | Source | Image |
|---|---|---|
| High-level architecture block diagram | `high-level-block-diagram.puml` | `high-level-block-diagram.png` |
| Component and interface breakdown | `components.puml` | `components.png` |
| Atomic withdrawal sequence | `withdrawal-sequence.puml` | `withdrawal-sequence.png` |

To edit a diagram, change the `.puml` file, render it with PlantUML (or paste it into https://www.planttext.com), and commit the new PNG with it. CI checks that every `.puml` file in the repository renders without syntax errors.

## Names used throughout

- **Banking Core**: the single deployable application (Java 17, Spring Boot), run as two instances.
- **Modules**: Auth Module, Account Engine, Transaction Processor, Audit Logger, Notification Adapter, plus the Outbox Relay.
- **SRS actors**: *Auth Server* = Auth Module + `auth` schema + Redis. *Core Banking Database* = the PostgreSQL cluster (primary + two synchronous standbys).
- Symbols, error codes and requirement IDs are the same as in the SRS (A, B_min = $100.00, L_max = $500.00, ERR_INSUFFICIENT_FUNDS, ERR_INVALID_AMOUNT).

## Revision history

| Version | Date | Author | Change |
|---|---|---|---|
| 0.1 | 2026-12-02 | Aiman | Folder structure, section index, diagram conventions |
| 0.2 | 2026-12-03 | Team | Sections 1 to 5 and the defense slides merged; traceability (§6) and decision log (§7) added |
