'use strict';

// Database setup for the PostgreSQL version of the prototype.
//
// The tables come from the team's Milestone 3 schema, docs/database/sql/schema.sql,
// run as it is. Only its last part, the database roles and grants,
// is skipped: on a hosted database the app connects with the one user the host gives.
// EXTRA_SQL adds what a hosted server needs on top of it.
//
// Run once against an empty database: `npm run db:setup` (see README).

const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const totp = require('./totp');
const { seedDemoHistory } = require('./demo-data');

const BCRYPT_COST = 12;
const SCHEMA_FILE = path.join(__dirname, '..', '..', 'docs', 'database', 'sql', 'schema.sql');
const ROLES_MARKER = '-- Database roles and privileges';

const EXTRA_SQL = `
-- The prototype writes a short reason with admin actions (for example the freeze reason).
ALTER TABLE audit.audit_logs ADD COLUMN IF NOT EXISTS details VARCHAR(300) NULL;

-- A serverless host keeps nothing in memory between requests, so these live here.
-- Tokens that were logged out or used up (MFA tokens work once).
CREATE TABLE IF NOT EXISTS auth.revoked_tokens (
    token_id    UUID        NOT NULL PRIMARY KEY,
    expires_at  TIMESTAMPTZ NOT NULL
);
-- Requests per client IP and minute for login, register and the code check (429 above the limit).
CREATE TABLE IF NOT EXISTS auth.rate_limits (
    bucket       VARCHAR(80) NOT NULL,
    window_start TIMESTAMPTZ NOT NULL,
    hits         INTEGER     NOT NULL DEFAULT 1,
    PRIMARY KEY (bucket, window_start)
);
-- Wrong one-time codes per MFA token: the third cancels the login (contract 5.5).
CREATE TABLE IF NOT EXISTS auth.mfa_attempts (
    token_id    UUID        NOT NULL PRIMARY KEY,
    wrong_codes SMALLINT    NOT NULL DEFAULT 0,
    expires_at  TIMESTAMPTZ NOT NULL
);
`;

const PARAMETERS = [
  ['OVERDRAFT_LIMIT_DEFAULT', '500.00', 'Overdraft limit L_max for new Current accounts (USD)'],
  ['SAVINGS_MIN_BALANCE', '100.00', 'Minimum balance B_min for Savings accounts (USD)'],
  ['SAVINGS_INTEREST_RATE', '0.025', 'Annual Savings interest rate r'],
  ['MAX_FAILED_LOGINS', '3', 'Failed logins before the account is locked'],
  ['LOCKOUT_MINUTES', '15', 'Lock duration after too many failed logins'],
  ['SESSION_IDLE_MINUTES', '15', 'Session idle timeout'],
];

// Fake people and fake money. The passwords come from the environment
// (DEMO_PASSWORD, ADMIN_PASSWORD), because the old ones are public on GitHub.
const DEMO_USERS = [
  {
    fullName: 'Sara Ahmed', email: 'sara@demo.bank', phone: '+9647500000001', role: 'CUSTOMER',
    accounts: [['1000000001', 'CURRENT', '1200.00', '500.00'], ['1000000002', 'SAVINGS', '3000.00', '0.00']],
  },
  {
    fullName: 'Omar Karim', email: 'omar@demo.bank', phone: '+9647500000002', role: 'CUSTOMER',
    accounts: [['1000000003', 'CURRENT', '250.00', '500.00'], ['1000000004', 'SAVINGS', '800.00', '0.00']],
  },
  {
    fullName: 'Admin User', email: 'admin@demo.bank', phone: '+9647500000099', role: 'ADMIN', accounts: [],
  },
];

function schemaSql() {
  const sql = fs.readFileSync(SCHEMA_FILE, 'utf8');
  const cut = sql.indexOf(ROLES_MARKER);
  if (cut < 0) throw new Error(`schema.sql changed: "${ROLES_MARKER}" not found.`);
  return sql.slice(0, sql.lastIndexOf('\n', cut));
}

async function createSchema(pool) {
  await pool.query(schemaSql());
  await pool.query(EXTRA_SQL);
}

// Returns { links, history }: the otpauth:// links of newly added demo users (for an
// authenticator app; never save them in the repo) and how many demo history rows
// were added. Safe to run again: existing users and history rows are skipped.
async function seed(pool, { demoPassword, adminPassword, key } = {}) {
  if (!demoPassword || !adminPassword) throw new Error('DEMO_PASSWORD and ADMIN_PASSWORD are required.');
  const links = [];
  let history = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [k, value, description] of PARAMETERS) {
      await client.query(`INSERT INTO config.system_parameters (param_key, param_value, description)
        VALUES ($1, $2, $3) ON CONFLICT (param_key) DO NOTHING`, [k, value, description]);
    }
    for (const u of DEMO_USERS) {
      const hash = await bcrypt.hash(u.role === 'ADMIN' ? adminPassword : demoPassword, BCRYPT_COST);
      const { rows } = await client.query(`INSERT INTO auth.users (full_name, email, phone, password_hash, role)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT (email) DO NOTHING RETURNING user_id`,
      [u.fullName, u.email, u.phone, hash, u.role]);
      if (!rows.length) continue; // already seeded
      const userId = rows[0].user_id;
      const secret = totp.newSecret();
      await client.query(`INSERT INTO auth.mfa_factors (user_id, method, secret_enc, is_verified)
        VALUES ($1, 'TOTP', $2, TRUE)`, [userId, totp.encryptSecret(secret, key)]);
      links.push({ email: u.email, otpauthUri: totp.otpauthUri(secret, u.email) });
      for (const [number, type, balance, overdraft] of u.accounts) {
        await client.query(`INSERT INTO account.accounts
          (account_number, user_id, account_type, balance, overdraft_limit) VALUES ($1, $2, $3, $4, $5)`,
        [number, userId, type, balance, overdraft]);
      }
    }
    // About 30 days of history for Sara and Omar (server/demo-data.js), so the chart has data.
    history = await seedDemoHistory(client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { links, history };
}

// Tests only: wipe every table by dropping the schemas, then build them again.
async function resetForTests(pool, opts) {
  await pool.query(`DROP SCHEMA IF EXISTS auth, account, ledger, audit, outbox, config CASCADE`);
  await createSchema(pool);
  return seed(pool, opts);
}

module.exports = { createSchema, seed, resetForTests, BCRYPT_COST, DEMO_USERS };
