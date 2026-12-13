# Sprint 3 Plan

**Sprint goal:** a reviewed UI/UX design with an API contract, a normalized database design with an atomic transfer script, and a working prototype v1.0, merged to `main` and submitted on Teams by the Milestone 3 deadline.

**Deadline:** Sunday 13 December 2026, 23:59 (repository URL and prototype link on Teams). Live 10-minute defense on Thursday 18 / Friday 19 December.

| Checkpoint | Time |
|---|---|
| Plan and decisions approved by the Product Owner | 21:15 |
| Milestone, issues and standup opened | 21:30 |
| All pull requests open | 22:45 |
| Reviews done and merged into `develop` | 23:20 |
| Release pull request `develop` → `main` merged | 23:40 |
| Repository URL and prototype link submitted on Teams (Product Owner) | before 23:50 |

## How we split the work

Each file has one owner, so everyone works in parallel from `develop` without touching the same file. Indexes: [`docs/ui-ux/README.md`](../ui-ux/README.md), [`docs/database/README.md`](../database/README.md), [`prototype/README.md`](../../prototype/README.md).

| Issue | Task | Owner | Branch |
|---|---|---|---|
| #46 | Information architecture and four user flows | Mina | `feature/ui-flows` |
| #47 | Annotated wireframes and WCAG 2.1 AA | Ara | `feature/ui-wireframes` |
| #48 | API contract: `openapi.yaml` and readable version | Rozyar | `feature/api-contract` |
| #49 | ERDs (conceptual, logical, physical), 3NF, data dictionary | Sahand | `feature/db-erd` |
| #50 | SQL DDL, seed data, atomic transfer script, ACID analysis | Rozi | `feature/db-sql` |
| #51 | Prototype server (Express + SQLite) | Rozi | `feature/prototype-api` |
| #52 | Prototype front end and README | Aiman | `feature/prototype-ui` |
| #53 | Folder indexes and this plan | Aiman | `feature/m3-index` |

Every pull request goes into `develop`, needs one approval from the ScrumMaster or the System Architect, and must pass CI. Standups go on #45.

## Change log (SRS 7.2 change control)

The Milestone 3 brief asks for three things that SRS §1.3 put out of scope. The Product Owner approved them as change requests for this sprint.

| CR | Change | Scope decision |
|---|---|---|
| CR-1 | **Fund transfers.** Internal: between the customer's own Current and Savings accounts. External: to another customer of our bank by 10-digit account number. | Transfers to other banks stay out of scope; the form shows "Another bank" as a disabled option. |
| CR-2 | **Self-registration with MFA enrollment.** Name, email, phone and password, then a second factor: TOTP (default) or SMS. | The prototype uses the mock code `123456`. |
| CR-3 | **ADMIN role.** Freeze and unfreeze a customer, filter the audit log by time, transaction ID and event type, change system parameters. | The admin reads the audit log only, and every admin action is itself audited. `AUDITOR` stays read-only. Staff account creation stays out of scope (admins are seeded). |

The money rules do not change: Current `balance + overdraft_limit >= amount` with a $500.00 overdraft limit; Savings keeps at least $100.00 and has no overdraft.

## Decisions from sprint planning

- **D1 Scope:** CR-1 to CR-3 above.
- **D2 API style:** the brief's `/api/v1/...` paths with `Authorization: Bearer` JWT, replacing Milestone 2's `/api/...` and cookie. `ERR_INSUFFICIENT_FUNDS` is 400, as in the brief's table.
- **D3 Money type:** `DECIMAL(15,2)` everywhere, replacing `DECIMAL(12,2)` from the Milestone 1 schema.
- **D4 Prototype:** brief option B, Node.js/Express + SQLite + plain HTML/CSS/JS in `/prototype/`. Server and screens are built in parallel against the same API contract.
- **D5 Session in the browser:** the access token is kept in memory only, so a page reload logs the user out.
- **D6 Priority if time runs out:** prototype, ERD + SQL + transfer script and API contract first (most marks), then flows and wireframes, then polish.
- The prototype is a demonstration of the flows and rules. The production design is still the Milestone 2 architecture (Spring Boot, PostgreSQL, Redis, RabbitMQ).

## Definition of done

- Files committed on the owner's feature branch in several small commits from the owner's own account
- Uses the names from the sprint baseline (tables, endpoints, error codes) so the documents, the SQL and the prototype match
- Diagrams as PlantUML source plus PNG export, passing the diagram check in CI
- Pull request into `develop` with `Closes #N`, reviewed and approved, CI green
- Owner can explain the part in the defense

## Defense pairs

| Pair | Time | Topic |
|---|---|---|
| Mina + Ara | 3 min | UI, user journeys, WCAG |
| Sahand + Rozi | 3 min | ERD, 3NF, constraints, ACID and locks |
| Rozyar + Aiman | 4 min | Live prototype, API contract, scenario questions (concurrent transfers, overdraft edge cases) |

## Standups

Daily updates go on the pinned standup issue, #45.
