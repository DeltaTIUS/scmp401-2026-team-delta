# 3. Wireframes and Screen Layout Specifications

| Item | Value |
|---|---|
| Milestone | 3, Task 1.2 (UI/UX and system interface design) |
| Screens | 16 annotated wireframes, W01 to W16 |
| Source | Interactive prototype v1.0 (`/prototype`), captured at 1366 × 900 px and 390 × 844 px |
| Related | IA map and user flows (sections 1 and 2), API contract (section 5), accessibility (section 4) |

## 3.1 Purpose

This section specifies the layout, component hierarchy, error states and confirmation dialogs of every key screen of the Secure Banking Application for the customer and administrator personas. The wireframes are high-fidelity: each one is a capture of the working prototype with numbered callouts and a legend that documents the component, its behaviour, its error state and the accessibility rule it follows. They implement the requirements of the SRS (UR-1 to UR-5, SR-1.1 to SR-3.3) and the Milestone 3 change requests CR-1 (fund transfers), CR-2 (self-registration with MFA enrollment) and CR-3 (`ADMIN` role).

The low-fidelity wireframes from Milestone 1 (`docs/wireframes/`: login, create account, dashboard, deposit, withdraw) are version 0.1 of this design. They fixed the content of each screen; this section adds the grid, the component hierarchy, the error and confirmation states and the screens added by CR-1 to CR-3.

How to read a wireframe: the dark title bar gives the screen ID and name, the authentication state, the role, the API endpoints the screen calls and the requirement IDs. Numbered magenta markers with dashed outlines point at components; the legend under the capture explains each number, with the WCAG note in green.

## 3.2 Layout grid

| Property | Value |
|---|---|
| Grid | 12 equal columns (`.grid`, CSS Grid `repeat(12, minmax(0, 1fr))`) |
| Container | max width 1160 px, centred, 24 px padding left and right, so 1112 px of content |
| Gutter | 24 px between columns and between stacked blocks (`--gap`) |
| Column width at full size | (1112 − 11 × 24) / 12 ≈ 70.7 px |
| Breakpoint | ≤ 760 px: every block spans all 12 columns (one column), the header wraps |
| Vertical rhythm | 24 px between page sections, 16 px between form rows |
| Touch targets | buttons and inputs at least 44 px high |

Typical spans: account cards 6 + 6; transfer form fields 12, amount and reference 6 + 6; history filters 3 + 3 + 2 + 2 + 2; audit filters 2 + 2 + 3 + 3 + 2; login card columns 3 to 7 with the demo panel in columns 8 to 10. W07 shows the grid overlay on the transfer form.

## 3.3 Component hierarchy

```
App shell (#app)
├── Skip link "Skip to main content"
├── Header (site-header, navy)
│   ├── Brand "SecureBank"
│   ├── Main navigation (role-dependent: Customer | Admin | Auditor)
│   └── User box: name, role tag, Log out
├── Container
│   ├── Banner region (aria-live="assertive"): error / warning / success / info banners
│   └── Main (#main)
│       ├── Page header: h1 title (receives focus) + subtitle
│       ├── Status banners inside the page (frozen account, success)
│       ├── Cards: account cards, receipt, filter cards, result cards
│       ├── Forms: fields (label, input, hint, inline error), fieldsets, actions
│       └── Tables: scrollable region, caption, column headers, pager
├── Footer
└── Modal layer (opened on demand, outside #app)
    └── Dialog: header (icon + title), error code, body, actions
```

Screen-level components are shared: the same banner, field, modal and badge components are used on every screen, so an error looks and behaves the same everywhere.

## 3.4 Error and confirmation rules

| Kind | Where | Used for | Codes |
|---|---|---|---|
| Inline field error | Under the field, red border, stop icon; `aria-invalid` and `aria-describedby` | Client-side validation of one field | empty field, format errors |
| Error banner | Top of the page, `role="alert"` | Validation summaries and server errors that do not need a decision | ERR_VALIDATION, ERR_INVALID_AMOUNT, ERR_INVALID_CREDENTIALS, ERR_ACCOUNT_LOCKED, ERR_INVALID_MFA, ERR_EMAIL_TAKEN, ERR_WEAK_PASSWORD, ERR_ACCOUNT_FROZEN, ERR_ACCOUNT_NOT_FOUND ("Account not available"), ERR_SAME_ACCOUNT, ERR_DUPLICATE_REQUEST, ERR_RATE_LIMITED, ERR_INTERNAL, ERR_SERVICE_UNAVAILABLE |
| Info banner | Login page after a timeout or expiry | The session ended | ERR_SESSION_EXPIRED |
| Error modal | Dialog, `role="alertdialog"` | A refused money movement that needs explanation and a new amount | ERR_INSUFFICIENT_FUNDS |
| Confirmation modal | Dialog with Cancel focused first | Every money movement and every destructive or system-wide admin action | Confirm transfer, overdraft warning, freeze / unfreeze, parameter change |

Rules: every banner and modal shows the error code next to a plain-language message, so a customer, a support agent and the audit log use the same code. The safe action (Cancel) is always the first focusable button of a confirmation modal. A modal that changes money or system state names the consequence on its main button ("Use overdraft and send", "Freeze customer", "Save change").

## 3.5 Screen inventory

| ID | Screen | State | Role | API | Requirements |
|---|---|---|---|---|---|
| W01 | Log in, error state | Public | Anonymous | POST /auth/login | UR-1, SR-1.1, SR-1.2 |
| W02 | Two-factor prompt, ERR_INVALID_MFA | Pre-MFA | Customer, Admin | POST /auth/mfa/verify | UR-1, SR-1.3 |
| W03 | Registration, validation errors | Public | Anonymous | POST /auth/register | CR-2 |
| W04 | MFA enrollment (TOTP) | Pre-MFA | New customer | POST /auth/mfa/enroll/verify | CR-2, SR-1.3 |
| W05 | Account dashboard | Customer | CUSTOMER | GET /accounts/me, GET /transactions/history | UR-3, SR-3.3 |
| W06 | Frozen customer, transfer refused | Customer | CUSTOMER | POST /transfers → 403 | CR-3 |
| W07 | Transfer form on the grid | Customer | CUSTOMER | GET /accounts/me | CR-1 |
| W08 | Transfer confirmation modal | Customer | CUSTOMER | POST /transfers | CR-1, SR-2.3 |
| W09 | Overdraft warning modal | Customer | CUSTOMER | POST /transfers | CR-1, SR-2.1 |
| W10 | Error modal ERR_INSUFFICIENT_FUNDS | Customer | CUSTOMER | POST /transfers → 400 | CR-1, SR-2.1, SR-2.3, UR-5 |
| W11 | Transaction receipt | Customer | CUSTOMER | 201 TxReceipt | CR-1, SR-3.1 |
| W12 | Transaction history with filters | Customer | CUSTOMER | GET /transactions/history | UR-3, CR-1 |
| W13 | Admin customers and freeze confirmation | Admin | ADMIN | GET /admin/users, PATCH /admin/users/{id}/status | CR-3 |
| W14 | Admin audit log filtered by transaction ID | Admin | ADMIN, AUDITOR | GET /admin/audit-logs | CR-3, NFR 5.4 |
| W15 | Admin system parameter change | Admin | ADMIN | GET /admin/parameters, PUT /admin/parameters/{key} | CR-3 |
| W16 | Dashboard on a phone | Customer | CUSTOMER | GET /accounts/me | WCAG 1.4.10 |

All paths are under `/api/v1` and every call after login carries `Authorization: Bearer <JWT>` (section 5).

## 3.6 Authentication screens

### W01 Log in, error state

![W01 Log in, error state](wireframes/w01-login.png)

The login form is the only entry point for every role. A wrong email and a wrong password give the same message, so the screen does not reveal which accounts exist. The password check is step 1 of 2; no account data is reachable until step 2 (W02) succeeds. Three failures within 5 minutes lock the user for 15 minutes (SR-1.2).

### W02 Two-factor prompt, ERR_INVALID_MFA

![W02 Two-factor prompt with ERR_INVALID_MFA](wireframes/w02-mfa.png)

The pre-MFA state holds only a short-lived `mfaToken` that can call nothing but the verification endpoint. After three wrong codes the pending login is cancelled. On success the access token is kept in memory only, never in browser storage (TEAM_CONTEXT 5.9), and the router opens the home screen of the user's role.

### W03 Registration, validation errors

![W03 Registration with validation errors](wireframes/w03-register.png)

Self-registration (CR-2) asks for name, email (the User ID), phone and a password that meets five rules shown live under the field. Errors are shown inline at each field and summarised in an ERR_VALIDATION banner; the focus moves to the first wrong field.

### W04 MFA enrollment (TOTP)

![W04 MFA enrollment](wireframes/w04-mfa-enrollment.png)

The second factor is enrolled before the account can be used: the customer adds the TOTP key to an authenticator app (or receives an SMS code) and confirms one code. Only then is the session token issued and a Current account opened.

## 3.7 Customer screens

### W05 Account dashboard

![W05 Account dashboard](wireframes/w05-dashboard.png)

Separate cards for the Current and the Savings account show the balance, the overdraft limit or minimum balance, and the amount available. A negative balance is red, carries a minus sign and an "In overdraft" tag. Balances refresh every 30 seconds while the page is open; a changed balance is highlighted briefly.

### W06 Frozen customer: transfer refused

![W06 Frozen customer](wireframes/w06-frozen.png)

When an administrator freezes a customer (W13), the customer can still log in and read balances, but every money movement is refused by the server with 403 ERR_ACCOUNT_FROZEN. A warning banner explains the state on the dashboard and on the transfer page.

### W07 Transfer form on the 12-column grid

![W07 Transfer form with the layout grid](wireframes/w07-transfer-form.png)

The form offers three destinations: the customer's other account, another customer of the bank by 10-digit account number, and another bank, which is shown disabled because inter-bank transfers are future scope (CR-1). The availability line under the source account updates when the source changes.

### W08 Transfer confirmation modal

![W08 Transfer confirmation](wireframes/w08-transfer-confirm.png)

Every transfer is confirmed in a modal that shows the balance after the transfer. The send button is disabled after one click, and one `Idempotency-Key` is used per confirmed transfer, so a double click or a retry cannot move money twice.

### W09 Overdraft warning modal

![W09 Overdraft warning](wireframes/w09-overdraft-warning.png)

If a transfer from a Current account takes the balance below $0.00 but stays within balance + $500.00, the warning modal states how much of the overdraft is used and asks for an explicit "Use overdraft and send".

### W10 Error modal ERR_INSUFFICIENT_FUNDS

![W10 ERR_INSUFFICIENT_FUNDS](wireframes/w10-insufficient-funds.png)

If the amount exceeds balance + overdraft limit (Current) or would leave less than $100.00 (Savings), the error modal shows the code, the numbers behind the decision and the most the customer can send. The client checks first; the server checks again under the row lock and returns the same code if the balance changed in between (SR-3.1).

### W11 Transaction receipt

![W11 Transaction receipt](wireframes/w11-receipt.png)

The receipt renders the `201 TxReceipt` response: transaction ID, time, type, accounts, amount, status and the new balances. It can be printed; the print style hides navigation and buttons.

### W12 Transaction history with filters

![W12 Transaction history](wireframes/w12-history.png)

The history lists every deposit, withdrawal and transfer on the customer's accounts, including rejected attempts, filtered by account, type and date range, with pagination.

## 3.8 Administrator screens

### W13 Admin: customers and freeze confirmation

![W13 Freeze confirmation](wireframes/w13-admin-freeze.png)

Freezing is a destructive action, so it needs a confirmation modal and a reason. The reason and the admin's identity are written to the audit log (USER_FROZEN, USER_UNFROZEN).

### W14 Admin: audit log filtered by transaction ID

![W14 Audit log](wireframes/w14-admin-audit.png)

The audit log is read-only for administrators and auditors: it can be filtered by time range, transaction ID and event type, but never edited or deleted. Every admin action appears in it as well (TEAM_CONTEXT 5.9).

### W15 Admin: system parameter change

![W15 Parameter change](wireframes/w15-admin-parameters.png)

System parameters (default overdraft limit, Savings minimum balance, interest rate, lockout values, session timeout) can only be changed inside the limits of the SRS, after a confirmation modal; each change is audited as PARAMETER_CHANGED.

## 3.9 Responsive layout

### W16 Dashboard on a phone (390 px)

![W16 Mobile dashboard](wireframes/w16-mobile.png)

Below 760 px every block spans the full width: the header wraps, the account cards stack and wide tables scroll inside their own box, so the page itself never scrolls sideways.
