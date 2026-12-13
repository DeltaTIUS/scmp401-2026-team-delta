# UI/UX Design and System Interface

SCMP 401 Software Engineering Studio, Milestone 3 (Sprint 3), task 1.

This folder holds the user experience design and the API contract for the Secure Web-Based Banking System. It builds on the SRS ([`docs/SRS.md`](../SRS.md), Milestone 1) and the architecture ([`docs/architecture/`](../architecture/README.md), Milestone 2). The working prototype that implements these screens and this contract is in [`prototype/`](../../prototype/README.md).

## Sections

Each section is its own file with one owner.

| § | Section | File | Owner |
|---|---|---|---|
| 1 | Information architecture: site map across authentication states (public, pre-MFA, customer, admin) | [1-information-architecture.md](1-information-architecture.md) | Mina |
| 2 | User flows: registration + MFA, login + dashboard, transfer + overdraft, admin | [2-user-flows.md](2-user-flows.md) | Mina |
| 3 | Annotated wireframes: grid, component hierarchy, error banners, confirmation modals | [3-wireframes.md](3-wireframes.md) | Ara |
| 4 | Accessibility (WCAG 2.1 AA) | [4-accessibility.md](4-accessibility.md) | Ara |
| 5 | REST API contract (readable version) | [5-api-contract.md](5-api-contract.md) | Rozyar |
| 5 | OpenAPI 3.0 specification | [api/openapi.yaml](api/openapi.yaml) | Rozyar |

Diagram sources (`.puml`) and their PNG exports are in [`diagrams/`](diagrams/). The wireframe images are in `wireframes/`.

## Where the brief's task 1 is answered

| Brief requirement | Where |
|---|---|
| Information architecture map | §1 |
| Flow diagrams for the key journeys | §2 (four flows) |
| Annotated wireframes with grid, component hierarchy, error banners (`ERR_INSUFFICIENT_FUNDS`, `ERR_INVALID_MFA`) and confirmation modals | §3 |
| WCAG 2.1 AA | §4 |
| REST contract: verb, path, Bearer header, request schema, 200/201, 400/401/403/409/500 | §5 and `api/openapi.yaml` |

## Earlier work

- Milestone 1 wireframe drafts: [`docs/wireframes/`](../wireframes/). Milestone 3 replaces them with the annotated wireframes in §3, drawn from the real prototype screens.
- Milestone 2 session design (JWT, MFA, idle timeout): [`docs/architecture/4-1-auth-session.md`](../architecture/4-1-auth-session.md). For Milestone 3 the API moves to `/api/v1` with an `Authorization: Bearer` header (sprint 3 plan, decision D2).

## Revision history

| Version | Date | Change |
|---|---|---|
| 1.0 | 13 Dec 2026 | Milestone 3: IA, user flows, wireframes, accessibility, API contract |
