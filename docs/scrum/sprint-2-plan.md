# Sprint 2 Plan

**Sprint goal:** a reviewed software system architecture for the banking system (pattern rationale, three diagrams, security architecture, CAP and latency analysis) in `docs/architecture/`, traced to the Milestone 1 SRS and merged to `main` by the Milestone 2 deadline.

**Deadline:** Wednesday 2 December 2026, 23:59. Live architecture defense in the following week's lab.

| Checkpoint | Time |
|---|---|
| Plan approved by the Product Owner | 19:50 |
| All pull requests open | 21:45 |
| Reviews done and merged into `develop` | 22:45 |
| Release pull request `develop` → `main` merged | 23:30 |
| Repository URL submitted on the portal (Product Owner) | before 23:45 |

## How we split the work

The architecture document has one file per section, each with a single owner, so everyone can work in parallel from `develop` without touching the same file. Index: [`docs/architecture/README.md`](../architecture/README.md).

| Issue | Task | Owner | Branch |
|---|---|---|---|
| #29 | Architecture folder, sprint 2 plan, diagram check in CI | Aiman | `feature/architecture-design` |
| #30 | §1 Introduction and drivers, §2.1 (d) alternative patterns | Mina | `feature/arch-intro-alternatives` |
| #31 | §2.1 (a)-(c) pattern rationale, §3.1 block diagram, §4.1 auth and session security | Rozyar | `feature/arch-rationale` |
| #32 | §3.3 withdrawal sequence, §4.4 audit logging, §5.2 latency and availability | Rozi | `feature/arch-transaction-flow` |
| #33 | §3.2 components, §4.3 data isolation and RBAC, §5.1 CAP theorem | Sahand | `feature/arch-components-data` |
| #34 | §4.2 edge security, defense slide deck | Ara | `feature/arch-edge-security-deck` |
| #35 | §6 traceability, §7 version control and decision log | Aiman | `feature/arch-traceability` |

Every pull request goes into `develop`, needs one approval from the ScrumMaster or the System Architect, and must pass CI. Standups go on #28.

## Decisions from sprint planning

- **Architecture:** hybrid of Modular Monolith + Hexagonal (Ports and Adapters) + Event-Driven for the audit trail only. Main reason: every withdrawal and deposit has to be one local ACID transaction (SR-3.1, SR-3.2), which Microservices would break.
- **Sequence diagram:** shows Withdraw Funds (SR-3.1), not a transfer, because transfers are out of scope (SRS 1.3). Section 3.3 notes that a transfer would be the same flow with both accounts locked.
- **Audit scope:** balance inquiries and every login attempt are audited too, as the brief asks. This goes beyond SRS 5.4 and is recorded in the decision log (§7).
- **Roles:** `CUSTOMER`, plus a read-only `AUDITOR` that exists only at architecture level (no UI, no use case in this milestone). Staff stays out of scope.
- **Database:** PostgreSQL primary + two synchronous standbys (commit confirmed by any one), schema per module, transactional outbox for audit events.
- **Availability:** designed for 99.9% around the clock, which covers the SRS target of 99.9% of business hours.
- **Diagrams:** PlantUML source plus PNG export for every diagram, checked in CI.
- **Alternatives:** all 12 patterns from Chapter 5.2 are evaluated.

## Definition of done

- Section file and any diagram (`.puml` + `.png`) committed on the owner's feature branch in several small commits
- Uses the names and requirement IDs from the SRS and the architecture index
- Pull request into `develop` with `Closes #N`, reviewed and approved, CI green
- Owner can explain the section in the defense

## Standups

Daily updates go on the pinned standup issue, #28.
