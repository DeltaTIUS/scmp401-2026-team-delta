# SecureBank prototype v1.0

Interactive prototype of the Secure Web-Based Banking System for Milestone 3 (brief option B: HTML/CSS/JavaScript front end with a Node.js/Express back end). The data is in PostgreSQL, built from the team's schema in `docs/database/sql/schema.sql`. The hosted version runs on Vercel with the database on Neon.

This prototype demonstrates the flows and rules; the full production design is the Milestone 2 architecture (Spring Boot, PostgreSQL, Redis, RabbitMQ) in `docs/architecture/`.

## Run it

Needs Node.js 22 or newer and a PostgreSQL database (Neon, or a local one).

```bash
cd prototype
npm install
cp .env.example .env     # then fill in DATABASE_URL, the two keys and the demo passwords
npm run db:setup         # once: tables from schema.sql + demo data
npm start
```

Open http://localhost:3000. `npm run db:setup` saves each demo user's authenticator link (an `otpauth://` URI) to the file named by `TOTP_LINKS_FILE`; keep that file outside the repo and add the links to an authenticator app (Google Authenticator, Microsoft Authenticator). For a local run only, `MFA_DEV_CODE` sets a fixed code that also passes; it is ignored on Vercel.

Tests need a throwaway PostgreSQL (each test file creates its own database and drops it). They refuse a Neon address.

```bash
docker run -d --name delta-pg-test -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine
TEST_DATABASE_URL=postgresql://postgres:test@localhost:55432/postgres npm test
```

Without `TEST_DATABASE_URL` only the money rule tests run.

### Hosting (Vercel + Neon)

`api/index.js` is the Vercel function for every `/api/v1/*` request; the screens in `public/` are static files. Set these in the Vercel project's Environment Variables, never in the repo: `DATABASE_URL` (Neon, the pooled connection string), `JWT_SECRET` and `MFA_ENCRYPTION_KEY` (64 hex characters each). The server refuses to start on Vercel without `JWT_SECRET`.

## Demo logins (fake data)

| User | Role | Accounts |
|---|---|---|
| sara@demo.bank | CUSTOMER | Current 1000 0000 01 ($1,200.00), Savings 1000 0000 02 ($3,000.00) |
| omar@demo.bank | CUSTOMER | Current 1000 0000 03 ($250.00), Savings 1000 0000 04 ($800.00) |
| admin@demo.bank | ADMIN | none |

The passwords are set by `npm run db:setup` from `DEMO_PASSWORD` and `ADMIN_PASSWORD`, so they are not in the repo. The second factor is a real 6-digit TOTP code (RFC 6238) from an authenticator app.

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
├── .env.example         the settings, with no values
├── api/index.js         Vercel entry: the same Express app as a serverless function
├── server/
│   ├── index.js         local start on port 3000
│   ├── app.js           Express app: API under /api/v1 (see docs/ui-ux/5-api-contract.md), JWT sessions, TOTP, audit rows
│   ├── pg.js            PostgreSQL pool and one-transaction helper (BEGIN ... COMMIT on one connection)
│   ├── money.js         transfers, deposit, withdraw and open Savings (registerMoneyRoutes)
│   ├── demo-data.js     about 30 days of demo history that adds up to the balances
│   ├── db.js            runs docs/database/sql/schema.sql (without its roles part) plus 3 small tables, and the demo data
│   ├── setup-db.js      npm run db:setup
│   ├── totp.js          6-digit codes (RFC 6238), secret stored with AES-256-GCM
│   ├── rules.js         money rules: $500 overdraft on Current, $100 minimum on Savings
│   └── test/            node --test against a fresh PostgreSQL database per file
└── public/              front end: index.html, css/, js/ (no build step)
```

- **Money** is `DECIMAL(15,2)` in the database, as in `docs/database/`. The server turns each value into integer cents when it reads it and writes cents back as `cents / 100` in SQL, so no amount goes through floating point.
- **Locking.** A transfer locks both account rows with `SELECT ... FOR UPDATE`, in account_id order, inside one transaction, and waits at most 3 seconds for a lock (`lock_timeout`). A second transfer from the same account waits for the first to commit, then checks the rule again on the new balance. A test sends 5 transfers at once from a $750 limit: exactly 3 go through.
- **Sessions on a serverless host.** Nothing is kept in server memory between requests: logged-out tokens, used MFA tokens and wrong-code counts are rows in `auth.revoked_tokens` and `auth.mfa_attempts`, so every server instance sees them. The failed-login count is raised in one SQL statement, so two requests at once cannot both miss a failure.
- **Last safety net.** The `accounts` table has `CHECK (balance + overdraft_limit >= 0)` and the Savings minimum, so even a bug in the application check cannot overdraw an account.
- **Idempotency.** The browser sends a new `Idempotency-Key` (UUID) with each confirmed transfer; the same key is refused with `409 ERR_DUPLICATE_REQUEST`, so a double click or a retry cannot send the money twice.
- **Security.** Passwords are BCrypt hashes (cost 12). Every API call except login and register needs `Authorization: Bearer <JWT>`. The front end inserts text from the server as text nodes, never as HTML, and keeps the token in memory only.

Still simpler than production: sessions are database rows (Redis in production), tokens are signed with HS256 (RS256 in production), there is no SMS sender (TOTP only), and audit rows are written directly instead of through the outbox and RabbitMQ.
