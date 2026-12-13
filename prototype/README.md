# SecureBank prototype v1.0

Interactive prototype of the Secure Web-Based Banking System for Milestone 3 (brief option B: HTML/CSS/JavaScript front end with a Node.js/Express back end and a local SQLite database).

This prototype demonstrates the flows and rules; the production design is the Milestone 2 architecture (Spring Boot, PostgreSQL, Redis, RabbitMQ) in `docs/architecture/`.

## Run it

Needs Node.js 20 or newer.

```bash
cd prototype
npm install
npm start
```

Open http://localhost:3000. The first start creates `prototype/bank.db` with demo data. Delete that file to start again from fresh demo data. `npm test` runs the transfer tests.

## Demo logins (fake data)

| User | Password | Role | Accounts |
|---|---|---|---|
| sara@demo.bank | Demo@1234 | CUSTOMER | Current 1000 0000 01 ($1,200.00), Savings 1000 0000 02 ($3,000.00) |
| omar@demo.bank | Demo@1234 | CUSTOMER | Current 1000 0000 03 ($250.00), Savings 1000 0000 04 ($800.00) |
| admin@demo.bank | Admin@1234 | ADMIN | none |

The second factor is a mock: the test code is always **123456**.

## What it shows

| Brief 4.1 | Where |
|---|---|
| Authentication and MFA mock | Log in → 2FA prompt → dashboard. Too many wrong passwords lock the user for a while (SR-1.2); the limit and the lock time are system parameters. Registration with TOTP or SMS enrollment (CR-2). |
| Dashboard and account rendering | Separate Current and Savings cards: balance, overdraft limit, available amount. Balances refresh every 30 seconds and a changed balance is highlighted. |
| Transfer and overdraft simulation | Transfer form → confirmation modal → **overdraft warning modal** when a Current account goes below $0.00 → **ERR_INSUFFICIENT_FUNDS error modal** when the amount is more than balance + $500.00 → receipt and updated balances. Checked in the browser and again on the server. |
| Audit log view | Customers: Transactions page filtered by account, type and date. Admin: Audit log filtered by date, transaction ID and event type. |
| Admin (CR-3) | Freeze / unfreeze a customer with a confirmation modal and a reason, change system parameters with a confirmation modal. |

Add `?grid=1` to the URL (for example http://localhost:3000/?grid=1#/login) to show the 12-column layout grid.

## How it is built

```
prototype/
├── package.json
├── server/
│   ├── index.js         starts the server on port 3000 and opens bank.db
│   ├── app.js           Express app: API under /api/v1 (see docs/ui-ux/5-api-contract.md), JWT sessions, MFA mock, audit rows
│   ├── db.js            SQLite version of docs/database/sql/schema.sql: tables, CHECK constraints, indexes, seed data
│   ├── rules.js         money rules: $500 overdraft on Current, $100 minimum on Savings
│   └── test/            node --test: transfer rules
└── public/              front end: index.html, css/, js/ (no build step)
```

- **Money** is stored as integer cents in SQLite (`balance`, `amount`), because SQLite has no exact DECIMAL type. The production design uses PostgreSQL `DECIMAL(15,2)` (`docs/database/`).
- **Locking.** SQLite has no row locks. `BEGIN IMMEDIATE` takes the database write lock before the balances are read, so a second transfer waits until the first commits or rolls back. PostgreSQL in production uses `SELECT ... FOR UPDATE` on the two account rows, in account_id order.
- **Last safety net.** The `accounts` table has `CHECK (balance + overdraft_limit >= 0)` and the Savings minimum, so even a bug in the application check cannot overdraw an account.
- **Idempotency.** The browser sends a new `Idempotency-Key` (UUID) with each confirmed transfer; the same key is refused with `409 ERR_DUPLICATE_REQUEST`, so a double click or a retry cannot send the money twice.
- **Security.** Passwords are BCrypt hashes (cost 12). Every API call except login and register needs `Authorization: Bearer <JWT>`. The front end inserts text from the server as text nodes, never as HTML, and keeps the token in memory only.

Prototype only: the MFA code is fixed, sessions are kept in memory (Redis in production), tokens are signed with HS256 (RS256 in production), and it runs over plain HTTP on localhost (TLS 1.3 in production).
