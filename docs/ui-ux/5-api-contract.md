# 5. RESTful API Contract

This section is the contract between the web front end and the back end. Both sides build against it, so the UI can be developed before the server is finished. The machine-readable version is [`api/openapi.yaml`](api/openapi.yaml) (OpenAPI 3.0.3; it validates in https://editor.swagger.io). This page is the readable version.

## 5.1 General rules

| Rule | Value |
|---|---|
| Base path and versioning | Every path starts with **`/api/v1`**. A change that breaks clients gets `/api/v2`; `/api/v1` keeps working until clients move. Adding an optional field is not a breaking change. |
| Format | JSON in and out, `Content-Type: application/json`, UTF-8. Money is a number with two decimals (stored as `DECIMAL(15,2)`), currency USD. Times are ISO 8601 UTC. |
| Authentication | `Authorization: Bearer <accessToken>` on every endpoint except register, login, the two MFA verify calls and `/auth/session`. The token is an RS256 JWT that lives 15 minutes and is re-issued while the session is active (M2 section 4.1). |
| Token storage | The front end keeps the token **in memory only** (a JavaScript variable), never in `localStorage`, `sessionStorage` or a readable cookie. A script injected by XSS therefore finds no token in storage. After a page reload, `POST /auth/session` gives a new token. It needs an `HttpOnly`, `SameSite=Strict` cookie that page scripts cannot read, valid for 15 minutes after the last request. |
| Idempotency | Money-moving POSTs (`/transfers`, `/transactions/deposit`, `/transactions/withdraw`) need an **`Idempotency-Key`** header: a UUID the client makes once per money movement. The server stores it as `ledger.transactions.request_id` (UNIQUE). A repeat gets `409 ERR_DUPLICATE_REQUEST` and moves no money. |
| Refusals | With `onlyRefusal: true`, `/transfers` and `/transactions/withdraw` save the refusal of an amount that is too high and never move money (`409 ERR_BALANCE_CHANGED` if it is possible now). |
| Errors | Every error has the same body (section 5.4). The message is safe to show to the user and never contains a stack trace or SQL. |
| Roles | `CUSTOMER` sees only their own accounts. `ADMIN` uses `/admin/*`. `AUDITOR` can only read the audit log. A wrong role gets `403 ERR_FORBIDDEN`. |
| Transport | HTTPS with TLS 1.3 only (M2 section 3.1). The prototype runs on `http://localhost:3000` for the demo. |

**"External" transfer** means a transfer to **another customer's account in our bank**, by its 10-digit account number (CR-1). Real transfers to other banks need a payment network (for example SWIFT or a national clearing system) and are **future scope**. The app has a **demo** of them: `/transfers` with `toBank` (one of four made-up banks) and `toAccountNumber` (8 to 34 letters and digits). The money leaves the customer's account under the same rules, the bank is kept in the audit row, and no real bank is contacted.

## 5.2 Summary of all endpoints

| Method | Path | Role | Purpose | Success | Errors |
|---|---|---|---|---|---|
| POST | `/auth/register` | public | Register a customer, start MFA enrollment (CR-2) | 201 | 400, 409, 429 |
| POST | `/auth/mfa/enroll/verify` | public | Confirm the first code, finish registration; 3 wrong codes end the step | 200 | 400, 401 |
| POST | `/auth/login` | public | Email and password, first factor (SR-1.1, SR-1.2). If the authenticator setup was not finished, the answer has `mfaSetup` again and the next step is `/auth/mfa/enroll/verify` | 200 | 400, 401, 403, 429 |
| POST | `/auth/mfa/verify` | public (needs `mfaToken`) | One-time code, second factor (SR-1.3); opens the session. Each code works once, then `401 ERR_CODE_USED` | 200 | 400, 401, 429 |
| POST | `/auth/session` | public (needs the session cookie) | Continue the login after a page reload: `{sessionId}` | 200 | 401 |
| POST | `/auth/logout` | any | End the session, with all its tokens and its cookie | 204 | 401 |
| GET / PATCH | `/me` | any | Read the own profile, or change the name: `{fullName}` | 200 | 400, 401 |
| POST | `/me/password` | any | Change the password: `{currentPassword, newPassword, code}`; the third wrong try ends the login, and a change logs out every other device | 204 | 400, 401, 429 |
| GET | `/me/card` | CUSTOMER | The demo card of the Current account; its number and CVC are calculated, not stored | 200 | 401, 403, 404 |
| GET | `/accounts/lookup/{number}` | CUSTOMER | Who owns this account number: `{name}`, first name and one letter, shown before a transfer is confirmed | 200 | 401, 403, 404, 429 |
| GET | `/accounts/me` | CUSTOMER | Own accounts, balances, overdraft, what is left of the cash limit, and `frozen` with the status of this moment: then `available` and `cashLeft` are 0 (UC-04) | 200 | 401, 403 |
| POST | `/accounts` | CUSTOMER | Open the Savings account: `{type: "SAVINGS", fromAccountId, amount}`, at least $100.00 moved from the own Current balance (not the overdraft); one per customer | 201 | 400, 401, 403, 404, 409 |
| POST | `/transfers` | CUSTOMER | Atomic internal or external transfer (CR-1) | 201 | 400, 401, 403, 404, 409, 500, 503 |
| POST | `/transactions/deposit` | CUSTOMER | Deposit (UC-05, from M2) | 201 | 400, 401, 403, 404, 409, 500, 503 |
| POST | `/transactions/withdraw` | CUSTOMER | Withdrawal (UC-03, from M2); at most $2,000.00 from one account in 24 hours, else `400 ERR_LIMIT_EXCEEDED` | 201 | 400, 401, 403, 404, 409, 500, 503 |
| GET | `/transactions/history` | CUSTOMER | Paginated history with filters | 200 | 400, 401, 403, 404 |
| GET | `/admin/users?query` | ADMIN | Search customers | 200 | 401, 403 |
| PATCH | `/admin/users/{userId}/status` | ADMIN | Freeze or unfreeze a customer (CR-3) | 200 | 400, 401, 403, 404, 409 |
| GET | `/admin/audit-logs` | ADMIN, AUDITOR | **Read** and filter the audit log | 200 | 400, 401, 403 |
| GET | `/admin/parameters` | ADMIN | List system parameters | 200 | 401, 403 |
| GET / PUT | `/admin/parameters/{key}` | ADMIN | Read or change one parameter | 200 | 400, 401, 403, 404 |

**The audit log is read-only through the API.** `/admin/audit-logs` has only `GET`; there is no `POST`, `PUT`, `PATCH` or `DELETE` for audit rows. The `transactionId` filter takes the full ID or its first characters. Every admin action is itself written to the audit log: admin login, `USER_FROZEN`, `USER_UNFROZEN`, `PARAMETER_CHANGED` (Product Owner condition D1a). The database enforces the same rule with the append-only trigger, so it holds even if the code were wrong.

## 5.3 The four endpoints from the brief, in full

### POST /api/v1/auth/login

Checks the first factor. It never returns an access token by itself: a correct password returns a short-lived `mfaToken` that can only be used to call `/auth/mfa/verify`.

Headers: `Content-Type: application/json`

Request:

```json
{ "email": "sara@demo.bank", "password": "Demo@1234" }
```

Response `200 OK`:

```json
{ "mfaRequired": true, "mfaToken": "mfa.4f9c2e..." }
```

Then `POST /api/v1/auth/mfa/verify` with `{ "mfaToken": "mfa.4f9c2e...", "code": "123456" }` returns `200 OK`:

```json
{
  "accessToken": "eyJhbGciOiJSUzI1NiJ9...",
  "expiresIn": 900,
  "user": { "userId": "7b1d2c1e-...", "fullName": "Sara Ahmed", "role": "CUSTOMER", "status": "ACTIVE" }
}
```

| Status | Code | When |
|---|---|---|
| 400 | `ERR_VALIDATION` | Email or password missing or badly formed |
| 401 | `ERR_INVALID_CREDENTIALS` | Unknown email **or** wrong password. Same message and same response time for both, so the response does not reveal which emails exist. Increments `failed_login_count` |
| 403 | `ERR_ACCOUNT_LOCKED` | 3 failed logins within 5 minutes; locked for 15 minutes even with the right password (SR-1.2) |
| 401 | `ERR_INVALID_MFA` | (on `/auth/mfa/verify`) wrong or expired code, or expired `mfaToken` |
| 429 | `ERR_RATE_LIMITED` | More than 5 login or verify requests per minute from one IP (M2 gateway rule) |

A **frozen** customer can still log in (`status: "FROZEN"` in the response) and see balances with a banner; only money movements are refused.

### GET /api/v1/accounts/me

Returns the caller's own accounts. The user ID comes from the token, never from the URL, so a customer cannot ask for someone else's accounts. Each call is audited as `BALANCE_INQUIRY`, and balances are read from the primary database, never from a standby.

Headers: `Authorization: Bearer <accessToken>`

Response `200 OK`:

```json
[
  { "accountId": "1f0e4b2a-...", "accountNumber": "1000000001", "type": "CURRENT",
    "balance": 1200.00, "overdraftLimit": 500.00, "available": 1700.00, "currency": "USD", "status": "ACTIVE" },
  { "accountId": "2a9b8c7d-...", "accountNumber": "1000000002", "type": "SAVINGS",
    "balance": 3000.00, "overdraftLimit": 0.00, "available": 2900.00, "currency": "USD", "status": "ACTIVE" }
]
```

`available` is what the customer can move right now: Current `balance + overdraftLimit`; Savings `balance - 100.00` (B_min).

| Status | Code | When |
|---|---|---|
| 401 | `ERR_UNAUTHORIZED` | Token missing or invalid |
| 401 | `ERR_SESSION_EXPIRED` | Token expired, or the session ended (15 minutes idle or logout) |
| 403 | `ERR_FORBIDDEN` | The caller is not a `CUSTOMER` (for example an ADMIN token) |

### POST /api/v1/transfers

Moves money between two accounts in **one database transaction**: both balances change or neither does (SR-3.1, CR-1).

Headers: `Authorization: Bearer <accessToken>`, `Idempotency-Key: <uuid>`, `Content-Type: application/json`

Request, internal (own Current to own Savings):

```json
{ "fromAccountId": "1f0e4b2a-...", "toAccountId": "2a9b8c7d-...", "amount": 250.00, "description": "Monthly saving" }
```

Request, external (another customer in our bank, by account number):

```json
{ "fromAccountId": "1f0e4b2a-...", "toAccountNumber": "1000000003", "amount": 75.50 }
```

Exactly one of `toAccountId` and `toAccountNumber` is given. The source must be the caller's own account.

Response `201 Created` (TxReceipt):

```json
{
  "transactionId": "9c3e6a1b-0d2f-4e5a-8b7c-1d2e3f4a5b6c",
  "type": "TRANSFER_INTERNAL",
  "from": "1000000001",
  "to": "1000000002",
  "amount": 250.00,
  "description": "Monthly saving",
  "status": "COMPLETED",
  "createdAt": "2026-12-13T20:15:04Z",
  "balancesAfter": [
    { "accountId": "1f0e4b2a-...", "accountNumber": "1000000001", "balance": 950.00 },
    { "accountId": "2a9b8c7d-...", "accountNumber": "1000000002", "balance": 3250.00 }
  ]
}
```

`balancesAfter` lists only the caller's own accounts. For an external transfer `type` is `TRANSFER_EXTERNAL` and only the source account is listed: a customer never sees another customer's balance. `description` is the optional text from the request (at most 140 characters). It is only on this receipt; the ledger does not store it.

What the server does (M3 database section 4, the atomic transfer):

1. `BEGIN`; reject the request if its `Idempotency-Key` is already in `request_id`.
2. Lock both account rows with `SELECT ... FOR UPDATE`, **always in `account_id` order**, so two opposite transfers cannot deadlock.
3. Check: both accounts `ACTIVE`, source owned by the caller, caller not `FROZEN`.
4. Check the rule of the source type: Current `balance + overdraft_limit >= A` (limit $500.00); Savings `balance - A >= 100.00`.
5. Update both balances, insert the `COMPLETED` ledger row and the outbox audit event, `COMMIT`.
6. Any failure: `ROLLBACK`, then a separate small transaction records the `FAILED` row and its audit event.

| Status | Code | When |
|---|---|---|
| 400 | `ERR_VALIDATION` | Missing field, both or neither target given, missing `Idempotency-Key` |
| 400 | `ERR_INVALID_AMOUNT` | Amount ≤ 0 or more than two decimals |
| 400 | `ERR_SAME_ACCOUNT` | Source and target are the same account |
| 400 | `ERR_INSUFFICIENT_FUNDS` | Current: amount > balance + overdraft limit. Savings: balance − amount < $100.00 |
| 401 | `ERR_SESSION_EXPIRED` | No valid session |
| 403 | `ERR_ACCOUNT_FROZEN` | The customer, or the source or target account, is frozen |
| 404 | `ERR_ACCOUNT_NOT_FOUND` | No account with that ID or account number, or the source account is not the caller's (404, not 403, so the response does not reveal that the account exists) |
| 409 | `ERR_DUPLICATE_REQUEST` | The same `Idempotency-Key` was already used (for example a double click on Send) |
| 500 | `ERR_INTERNAL` | Unexpected failure; the transaction was rolled back and no money moved |
| 503 | `ERR_SERVICE_UNAVAILABLE` | The account rows stayed locked for more than 3 s (`lock_timeout`); rolled back, safe to retry with the same key |

`ERR_INSUFFICIENT_FUNDS` is **400**, as in the brief's table. Milestone 2 used 422; this is a recorded change.

**Worked example (Sara's Current account, balance $1,200.00, overdraft limit $500.00):** a transfer of $1,700.00 is allowed and leaves the balance at −$500.00. The UI first shows the overdraft warning ("This uses $500.00 of your $500 overdraft. Continue?"). A transfer of $1,700.01 returns `400 ERR_INSUFFICIENT_FUNDS`.

### GET /api/v1/transactions/history

Returns one page of the caller's transactions, newest first, for one of their accounts or for all of them.

Headers: `Authorization: Bearer <accessToken>`

Query (all optional): `accountId` (one of the caller's accounts; without it, all of them), `type` (`DEPOSIT`, `WITHDRAWAL`, `TRANSFER_INTERNAL`, `TRANSFER_EXTERNAL`, `INTEREST`), `from`, `to` (ISO 8601), `page` (from 0, default 0), `size` (1 to 100, default 20).

Example: `GET /api/v1/transactions/history?accountId=1f0e4b2a-...&type=TRANSFER_INTERNAL&page=0&size=20`

Response `200 OK`:

```json
{
  "items": [
    { "transactionId": "9c3e6a1b-...", "type": "TRANSFER_INTERNAL", "from": "1000000001", "to": "1000000002",
      "amount": 250.00, "status": "COMPLETED", "createdAt": "2026-12-13T20:15:04Z" }
  ],
  "page": 0,
  "size": 20,
  "total": 1
}
```

The query uses the indexes `transactions(source_account_id, created_at)` and `transactions(target_account_id, created_at)`.

| Status | Code | When |
|---|---|---|
| 400 | `ERR_VALIDATION` | Bad date, unknown type, `size` over 100, `from` after `to` |
| 401 | `ERR_SESSION_EXPIRED` | No valid session |
| 404 | `ERR_ACCOUNT_NOT_FOUND` | No such account, or it is not the caller's |

## 5.4 Error body and error code catalogue

Every error, on every endpoint, has this body:

```json
{
  "error": {
    "code": "ERR_INSUFFICIENT_FUNDS",
    "message": "Amount exceeds your balance plus overdraft limit.",
    "requestId": "3f2c8a10-6b1e-4c2d-9e7f-0a1b2c3d4e5f"
  }
}
```

The front end decides what to show from `code`, never from `message`. `requestId` links the error to the server log and the audit trail.

| HTTP | Code | Meaning | UI reaction |
|---|---|---|---|
| 400 | `ERR_VALIDATION` | A field is missing or badly formed | Mark the field |
| 400 | `ERR_WEAK_PASSWORD` | Password does not meet the policy (8+ characters, upper and lower case, digit, symbol) | Show the policy |
| 400 | `ERR_INVALID_AMOUNT` | Amount ≤ 0 or more than two decimals | Mark the amount field |
| 400 | `ERR_SAME_ACCOUNT` | Source equals target | Mark the target field |
| 400 | `ERR_INSUFFICIENT_FUNDS` | Over balance + overdraft (Current) or below $100 (Savings) | Error modal |
| 401 | `ERR_INVALID_CREDENTIALS` | Wrong email or password | Generic message on the login form |
| 401 | `ERR_INVALID_MFA` | Wrong or expired one-time code | Message on the MFA prompt |
| 401 | `ERR_UNAUTHORIZED` | Token missing or invalid | Back to login |
| 401 | `ERR_SESSION_EXPIRED` | Session expired | Back to login |
| 403 | `ERR_ACCOUNT_LOCKED` | Locked for 15 minutes after 3 failures | Lock message |
| 403 | `ERR_ACCOUNT_FROZEN` | Frozen by an admin; no money movement | Frozen banner |
| 403 | `ERR_FORBIDDEN` | Wrong role | Generic "not allowed" |
| 404 | `ERR_ACCOUNT_NOT_FOUND` | No such account, or not the caller's | Mark the field |
| 404 | `ERR_USER_NOT_FOUND` | No such user (admin) | Banner |
| 404 | `ERR_PARAMETER_NOT_FOUND` | No such parameter (admin) | Banner |
| 404 | `ERR_NOT_FOUND` | No such endpoint | Banner |
| 409 | `ERR_DUPLICATE_REQUEST` | `Idempotency-Key` already used | Show the first receipt or "already sent" |
| 409 | `ERR_EMAIL_TAKEN` | Email already registered | Mark the email field |
| 409 | `ERR_PHONE_TAKEN` | Phone number already registered | Mark the phone field |
| 409 | `ERR_ALREADY_IN_STATE` | Freeze an already frozen user (or unfreeze an active one) | Banner |
| 409 | `ERR_SAVINGS_EXISTS` | The customer already has a Savings account | Show the existing account |
| 429 | `ERR_RATE_LIMITED` | Too many requests | "Try again in a minute" |
| 500 | `ERR_INTERNAL` | Unexpected failure; nothing was changed | "Something went wrong. No money was moved." |
| 503 | `ERR_SERVICE_UNAVAILABLE` | Busy (lock wait over 3 s) or a dependency is down (for example the SMS gateway); nothing was changed | "Try again later" |

## 5.5 Authentication flow (mfaToken → accessToken)

1. `POST /auth/login` with email and password. Correct → `200 {mfaRequired: true, mfaToken}`. The `mfaToken` lives 5 minutes and is accepted **only** by `/auth/mfa/verify`; every other endpoint rejects it with 401.
2. The UI shows the MFA prompt. The customer types the code from the authenticator app (TOTP) or the SMS.
3. `POST /auth/mfa/verify` with `mfaToken` and `code`. Correct → `200 {accessToken, expiresIn: 900, user}`. Three wrong codes cancel the `mfaToken`; the customer starts again from step 1.
4. The UI keeps `accessToken` in memory and sends it as `Authorization: Bearer ...` on every call. While the customer is active, the server re-issues the token; after 15 minutes without a request the session ends and the next call gets `401 ERR_SESSION_EXPIRED`.
5. `POST /auth/logout` ends the session at once on the server, so the token stops working even before it expires.

Registration works the same way: `POST /auth/register` → `201 {userId, mfaSetup, mfaToken}` (for TOTP the UI shows `otpauthUri` as a QR code) → `POST /auth/mfa/enroll/verify` with that `mfaToken` and the first code → `200 {accessToken, expiresIn}`. The enrollment `mfaToken` is what proves the caller just registered; a bare `userId` would let anyone guess codes for any user.

The prototype checks real TOTP codes (RFC 6238: 6 digits, a new code every 30 seconds, one step of clock difference accepted). The TOTP secret is stored AES-256-GCM encrypted in `auth.mfa_factors.secret_enc`, with the key outside the database. The prototype has no SMS sender, so it offers TOTP only.

## 5.6 Trace to the Milestone 2 modules

The API is the driving adapter (REST controller) of the Milestone 2 hexagonal design. Each endpoint calls one module's use case:

| Endpoints | M2 module | Use case / port | Audit events |
|---|---|---|---|
| `/auth/register`, `/auth/mfa/enroll/verify`, `/auth/login`, `/auth/mfa/verify`, `/auth/logout` | **Auth Module** | `RegisterUseCase`, `LoginUseCase`, `VerifyMfaUseCase`, `SessionStore`, `OtpSender` | `LOGIN_SUCCESS`, `LOGIN_FAILED`, `ACCOUNT_LOCKED`, `MFA_FAILED`, `LOGOUT` |
| `/accounts/me`, `POST /accounts` | **Account Engine** | `GetBalanceUseCase`, `OpenAccountUseCase`, `AccountRepository` | `BALANCE_INQUIRY`, `ACCOUNT_OPENED` |
| `/transfers`, `/transactions/deposit`, `/transactions/withdraw`, `/transactions/history` | **Transaction Processor** (with the Account Engine's `AccountLockPort` for row locks) | `TransferUseCase`, `DepositUseCase`, `WithdrawUseCase`, `LedgerRepository` | `TRANSFER_INTERNAL`, `TRANSFER_EXTERNAL`, `DEPOSIT`, `WITHDRAWAL`; on failure `TRANSFER_FAILED`, `DEPOSIT_FAILED`, `WITHDRAWAL_FAILED` |
| `/admin/users`, `/admin/users/{userId}/status`, `/admin/parameters` | Auth Module (users, status) and configuration | `FreezeUserUseCase`, `ParameterRepository` | `USER_FROZEN`, `USER_UNFROZEN`, `PARAMETER_CHANGED`, `ADMIN_LOGIN` |
| `/admin/audit-logs` | **Audit Logger** (read side) | `AuditQueryUseCase` (read-only) | none (reading changes nothing) |

Every audit event is written to `outbox.audit_event` in the same transaction as the action, then relayed to the Audit Logger (M2 C2). In the Node.js prototype, the modules are folders in `prototype/server/` and the audit row is written directly in the same SQLite transaction.

## 5.7 Defense scenarios

| Scenario | What happens |
|---|---|
| Two transfers from the same account at the same moment | Both lock the rows in `account_id` order. The second waits until the first commits, then reads the **new** balance and checks the rule again. It cannot spend money that is already gone. (The SQLite prototype uses `BEGIN IMMEDIATE`, which serialises writers.) |
| Double click on Send | Both requests carry the same `Idempotency-Key`. The first moves the money; the second hits the UNIQUE `request_id` and gets `409 ERR_DUPLICATE_REQUEST`. Money moves once. |
| Transfer of exactly balance + $500 from Current | Allowed; the balance becomes −$500.00. One cent more → `400 ERR_INSUFFICIENT_FUNDS`. |
| Savings transfer that would leave $99.99 | `400 ERR_INSUFFICIENT_FUNDS` (B_min = $100.00). |
| Frozen customer | Can log in and see balances with a banner; every money movement → `403 ERR_ACCOUNT_FROZEN`. |
| Admin tries to delete an audit row | There is no endpoint for it, and the database trigger refuses UPDATE and DELETE anyway. |
