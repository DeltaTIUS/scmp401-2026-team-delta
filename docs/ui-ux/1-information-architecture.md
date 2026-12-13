# 1. Information Architecture

This section shows how the screens of the Secure Web-Based Banking System are organised and which screens each role can reach in each authentication state. It covers the Milestone 1 requirements (UR-1 to UR-5) and the Milestone 3 change requests CR-1 Transfers, CR-2 Registration with MFA enrollment and CR-3 ADMIN role.

![Information architecture map](diagrams/ia-map.png)

Source: [`diagrams/ia-map.puml`](diagrams/ia-map.puml)

## 1.1 Authentication states

The navigation is split into four states. A user can only move to the next state after the server has confirmed the previous step.

| State | Token held by the browser | What the user can reach |
|---|---|---|
| Public | none | Login, Register |
| Pre-MFA | short-lived `mfaToken`, which can only call the verify endpoints | 2FA prompt, MFA enrollment |
| Customer | access token (JWT, 15 minutes, `Authorization: Bearer`) with role `CUSTOMER` | Dashboard, Transfer, Receipt, History, Profile / Logout |
| Admin | access token with role `ADMIN` | Admin Users, Admin Audit Log, Admin Parameters |

**Why the Pre-MFA state is separate.** No screen that shows account data is reachable before the second factor is verified (SR-1.3, NFR 5.1). The `mfaToken` issued after a correct password cannot call `/accounts/me` or any money endpoint, so a stolen password alone shows nothing.

**Leaving a session.** Logout, or 15 minutes without activity (NFR 5.1), ends the session. Any later request returns `401 ERR_SESSION_EXPIRED` and the user is sent back to Login.

**Roles without screens.** The `AUDITOR` role from Milestone 2 keeps read-only access to the audit log and has no screens in this milestone. A `CUSTOMER` who calls an admin endpoint receives `403 ERR_FORBIDDEN`.

## 1.2 Screen inventory

| Screen | State | Role | SRS / CR IDs |
|---|---|---|---|
| Login | Public | anyone | UR-1, SR-1.1, SR-1.2 |
| Register | Public | anyone | CR-2 |
| 2FA prompt | Pre-MFA | CUSTOMER, ADMIN | UR-1, SR-1.3 |
| MFA enrollment | Pre-MFA | new CUSTOMER | CR-2 |
| Dashboard (Current and Savings cards, recent transactions, frozen banner) | Customer | CUSTOMER | UR-3, SR-2.1, SR-2.3, SR-3.3 |
| Transfer form | Customer | CUSTOMER | CR-1, UR-5 |
| Overdraft warning modal | Customer | CUSTOMER | CR-1, SR-2.1 |
| ERR_INSUFFICIENT_FUNDS error modal | Customer | CUSTOMER | CR-1, SR-3.1 |
| Receipt | Customer | CUSTOMER | CR-1 |
| Transaction history (filters) | Customer | CUSTOMER | UR-3, CR-1 |
| Profile / Logout | Customer | CUSTOMER | UR-1, NFR 5.1 |
| Admin: Users (freeze confirmation modal) | Admin | ADMIN | CR-3 |
| Admin: Audit Log (read-only filters) | Admin | ADMIN | CR-3, NFR 5.4 |
| Admin: Parameters (change confirmation modal) | Admin | ADMIN | CR-3 |

## 1.3 Design rules that follow from the map

- **Every money action ends in an explicit result screen or modal.** A transfer ends in either a receipt, an overdraft warning that must be confirmed, or an error modal. The customer is never left unsure whether money moved.
- **Risky admin actions need confirmation.** Freezing or unfreezing a customer and changing a parameter both open a confirmation modal; freezing also requires a reason. Every admin action is written to the audit log.
- **The audit log view is read-only.** The admin can filter and read audit entries but cannot edit or delete them, which keeps the Milestone 2 promise that transaction logs are protected from administrators.
- **A frozen customer can still log in.** The dashboard shows the balances with a banner that explains the freeze; every money movement returns `403 ERR_ACCOUNT_FROZEN`.
