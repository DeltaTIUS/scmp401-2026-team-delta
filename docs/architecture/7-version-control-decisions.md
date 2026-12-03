# 7. Version Control and Decision Log

## 7.1 Repository layout

```
scmp401-2026-team-delta/
├── .github/
│   ├── CODEOWNERS                  every change needs the ScrumMaster or System Architect
│   ├── ISSUE_TEMPLATE/             user story and task templates
│   ├── pull_request_template.md
│   └── workflows/
│       ├── ci.yml                  build-and-test: JUnit suite (required check)
│       └── diagrams.yml            check-diagrams: every .puml must render
├── docs/
│   ├── SRS.md                      Milestone 1 requirements
│   ├── architecture/               Milestone 2 (this document)
│   │   ├── README.md               index, section owners, revision history
│   │   ├── 1-introduction.md … 7-version-control-decisions.md
│   │   ├── diagrams/               .puml sources + .png exports
│   │   └── presentation/           defense slides (.pptx, .pdf)
│   ├── database/schema.md
│   ├── uml/                        use case diagram (.puml + .png)
│   ├── wireframes/
│   └── scrum/                      sprint plans, retrospective
├── src/                            application code (later milestones)
└── tests/bank/                     JUnit test classes from the RTM
```

Every diagram is committed twice: the editable PlantUML source (`.puml`) and the exported PNG next to it. The `check-diagrams` workflow renders every `.puml` on each pull request, so a source with a syntax error is caught before merge.

## 7.2 Branching and review workflow

| Rule | How it is enforced |
|---|---|
| `main` holds releases only | Protected branch; changes arrive only through the release PR from `develop`, opened by the Product Owner and approved by a reviewer |
| Work happens on `develop` and `feature/*` | Protected `develop`; every section is drafted on its own feature branch (for example `feature/arch-rationale`, `feature/arch-transaction-flow`) |
| No direct pushes | Branch protection on `main` and `develop`, administrators included |
| Peer review | At least one approval from the ScrumMaster or the System Architect (CODEOWNERS); an author cannot approve their own PR |
| Tests must pass | `build-and-test` is a required status check on both protected branches (SRS 5.3) |
| Traceable merges | PR bodies close their issue with `Closes #N`; merges use merge commits, so each person's commits stay visible in the history |
| Individual contribution | One file per section and one owner per file, so every member commits their own section from their own account |

Sprint 2 work was tracked in the "Milestone 2: Architecture" milestone with one issue per member (#29 to #35) and the standup issue #28. The Sprint 2 plan is in [`docs/scrum/sprint-2-plan.md`](../scrum/sprint-2-plan.md).

## 7.3 Decision log

Each entry records an architectural decision, the options considered, and why the choice was made.

| # | Decision | Alternatives considered | Reason | Made by |
|---|---|---|---|---|
| D-01 | Hybrid architecture: Modular Monolith + Hexagonal + Event-Driven for audit only | Pure Monolith, Microservices, pure Event-Driven, CQRS and the rest of the 12 patterns (§2.1 d) | Every withdrawal and deposit must be one local ACID transaction (SR-3.1, SR-3.2); module boundaries protect the Auth code; ports make JUnit testing practical | System Architect, approved by the Product Owner |
| D-02 | One PostgreSQL cluster with a schema per module | One shared schema; a database per module | Clear ownership while account, ledger and outbox still share one transaction; a database per module would need a Saga | System Architect, Database |
| D-03 | The transaction sequence diagram shows Withdraw Funds, not a transfer | Fund transfer from Current to Savings (the brief's example) | Transfers are out of scope (SRS 1.3); a withdrawal still shows the lock, the overdraft rule and the rollback. Section 3.3 explains that a transfer is the same flow with both rows locked | Product Owner (D3) |
| D-04 | **Audit balance inquiries and every login attempt, beyond SRS 5.4** | Audit only monetary transactions and security events, as SRS 5.4 states | The brief requires an audit of balance inquiries and login attempts. This is a deliberate extension of SRS 5.4, recorded here so traceability is not broken (§6.3). Cost: one outbox insert per balance inquiry, about 10 ms, within the 1.5 s budget (§5.2) | Product Owner (D4) |
| D-05 | Application roles `CUSTOMER` and read-only `AUDITOR` | Customer only; staff roles | The brief requires RBAC and transaction logs isolated from administrators. `AUDITOR` exists only at architecture level, with no UI and no use case in this milestone, so it does not conflict with staff being out of scope | Product Owner (D5) |
| D-06 | PostgreSQL primary + two synchronous standbys, commit confirmed by any one (`ANY 1`) | One synchronous standby | With one standby, losing it would stop every withdrawal and deposit; with two and `ANY 1`, RPO stays 0 and one standby can fail without impact | System Architect (C1) |
| D-07 | Transactional outbox table `outbox.audit_event` with an Outbox Relay | Publishing to RabbitMQ directly from the transaction | Direct publishing could log a rolled-back withdrawal or lose a committed one; the outbox ties the event to the commit | System Architect (C2) |
| D-08 | Design for 99.9% availability around the clock | Design for 99.9% of business hours only | Around the clock (≤ 43.8 min downtime per month) more than covers the SRS target | System Architect (C3) |
| D-09 | JWT renewed on every authenticated request while the Redis session lives | Fixed 15-minute JWT lifetime | An active customer is never logged out in the middle of a transaction; the 15-minute idle rule of NFR 5.1 still holds | System Architect (C4) |
| D-10 | Idempotency-Key on withdrawals and deposits, stored as a UNIQUE `request_id` on the ledger entry | No protection against retries | A crash after COMMIT but before the response could otherwise lead a retry to move money twice | Backend and Security, confirmed by the System Architect |
| D-11 | CAP: CP for money data, eventual consistency only for audit delivery | AP with eventual consistency on balances | A balance that is only eventually correct could allow a double withdrawal (§5.1) | Database, System Architect |
| D-12 | PlantUML for every diagram, with source and PNG committed and checked in CI | draw.io files | Text sources are reviewable in pull requests and diff cleanly; CI catches broken sources | ScrumMaster |

## 7.4 Changing the architecture

A change to the architecture follows the SRS change control process (SRS 7.2): an issue stating the affected section and requirement IDs, a decision by the Product Owner on priority and by the System Architect on the design, a feature branch, and a reviewed pull request that updates the affected section, the diagrams, the traceability matrix (§6) and this decision log together.
