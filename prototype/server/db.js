'use strict';

// SQLite version of the Milestone 3 schema (docs/database/sql/schema.sql).
// Same table and column names, but SQLite has no schemas, so there are no
// prefixes (auth.users -> users). SQLite has no DECIMAL either: money columns
// (balance, overdraft_limit, amount) hold integer cents.

const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const BCRYPT_COST = 12;
const NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  user_id            TEXT PRIMARY KEY,
  full_name          TEXT NOT NULL CHECK (length(full_name) BETWEEN 1 AND 100),
  email              TEXT NOT NULL UNIQUE CHECK (length(email) <= 254),
  phone              TEXT NOT NULL UNIQUE CHECK (length(phone) <= 20),
  password_hash      TEXT NOT NULL CHECK (length(password_hash) = 60),
  role               TEXT NOT NULL CHECK (role IN ('CUSTOMER','ADMIN','AUDITOR')),
  status             TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','LOCKED','FROZEN')),
  failed_login_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0),
  locked_until       TEXT,
  created_at         TEXT NOT NULL DEFAULT ${NOW}
);

CREATE TABLE IF NOT EXISTS mfa_factors (
  factor_id   TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE RESTRICT,
  method      TEXT NOT NULL CHECK (method IN ('TOTP','SMS')),
  secret_enc  BLOB,
  is_verified INTEGER NOT NULL DEFAULT 0 CHECK (is_verified IN (0,1)),
  created_at  TEXT NOT NULL DEFAULT ${NOW}
);

CREATE TABLE IF NOT EXISTS accounts (
  account_id      TEXT PRIMARY KEY,
  account_number  TEXT NOT NULL UNIQUE
                  CHECK (length(account_number) = 10 AND account_number NOT GLOB '*[^0-9]*'),
  user_id         TEXT NOT NULL REFERENCES users(user_id) ON DELETE RESTRICT,
  account_type    TEXT NOT NULL CHECK (account_type IN ('CURRENT','SAVINGS')),
  currency        TEXT NOT NULL DEFAULT 'USD' CHECK (length(currency) = 3),
  balance         INTEGER NOT NULL DEFAULT 0,
  overdraft_limit INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','FROZEN','CLOSED')),
  created_at      TEXT NOT NULL DEFAULT ${NOW},
  CHECK (balance + overdraft_limit >= 0),
  CHECK (overdraft_limit BETWEEN 0 AND 50000),
  CHECK (account_type = 'CURRENT' OR (overdraft_limit = 0 AND balance >= 10000))
);

CREATE TABLE IF NOT EXISTS transactions (
  transaction_id    TEXT PRIMARY KEY,
  source_account_id TEXT REFERENCES accounts(account_id) ON DELETE RESTRICT,
  target_account_id TEXT REFERENCES accounts(account_id) ON DELETE RESTRICT,
  amount            INTEGER NOT NULL CHECK (amount > 0),
  tx_type           TEXT NOT NULL CHECK (tx_type IN
                    ('DEPOSIT','WITHDRAWAL','TRANSFER_INTERNAL','TRANSFER_EXTERNAL','INTEREST')),
  status            TEXT NOT NULL CHECK (status IN ('PENDING','COMPLETED','FAILED')),
  failure_code      TEXT CHECK (failure_code IS NULL OR length(failure_code) <= 40),
  request_id        TEXT NOT NULL UNIQUE,
  initiated_by      TEXT NOT NULL REFERENCES users(user_id) ON DELETE RESTRICT,
  created_at        TEXT NOT NULL DEFAULT ${NOW},
  CHECK (source_account_id IS NOT NULL OR target_account_id IS NOT NULL),
  CHECK (source_account_id IS NULL OR target_account_id IS NULL
         OR source_account_id <> target_account_id)
);

-- No foreign keys on purpose (M2 4.3): the trail stays independent of the
-- tables it describes.
CREATE TABLE IF NOT EXISTS audit_logs (
  log_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id       TEXT NOT NULL UNIQUE,
  occurred_at    TEXT NOT NULL,
  logged_at      TEXT NOT NULL DEFAULT ${NOW},
  actor_user_id  TEXT,
  event_type     TEXT NOT NULL,
  account_id     TEXT,
  transaction_id TEXT,
  amount         INTEGER,
  result         TEXT NOT NULL CHECK (result IN ('SUCCESS','FAILURE')),
  ip_address     TEXT,
  details        TEXT
);

CREATE TABLE IF NOT EXISTS system_parameters (
  param_key   TEXT PRIMARY KEY CHECK (length(param_key) <= 50),
  param_value TEXT NOT NULL CHECK (length(param_value) <= 100),
  description TEXT,
  updated_by  TEXT REFERENCES users(user_id) ON DELETE RESTRICT,
  updated_at  TEXT NOT NULL DEFAULT ${NOW}
);

-- Ledger and audit trail are append-only, like the PostgreSQL triggers.
CREATE TRIGGER IF NOT EXISTS trg_transactions_no_update BEFORE UPDATE ON transactions
BEGIN SELECT RAISE(ABORT, 'transactions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_transactions_no_delete BEFORE DELETE ON transactions
BEGIN SELECT RAISE(ABORT, 'transactions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_update BEFORE UPDATE ON audit_logs
BEGIN SELECT RAISE(ABORT, 'audit_logs is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_delete BEFORE DELETE ON audit_logs
BEGIN SELECT RAISE(ABORT, 'audit_logs is append-only'); END;

CREATE INDEX IF NOT EXISTS ix_accounts_user_id        ON accounts(user_id);
CREATE INDEX IF NOT EXISTS ix_transactions_source_time ON transactions(source_account_id, created_at);
CREATE INDEX IF NOT EXISTS ix_transactions_target_time ON transactions(target_account_id, created_at);
CREATE INDEX IF NOT EXISTS ix_audit_logs_occurred_at   ON audit_logs(occurred_at);
CREATE INDEX IF NOT EXISTS ix_audit_logs_transaction   ON audit_logs(transaction_id);
CREATE INDEX IF NOT EXISTS ix_audit_logs_type_time     ON audit_logs(event_type, occurred_at);
`;

const PARAMETERS = [
  ['OVERDRAFT_LIMIT_DEFAULT', '500.00', 'Overdraft limit L_max for new Current accounts (USD)'],
  ['SAVINGS_MIN_BALANCE', '100.00', 'Minimum balance B_min for Savings accounts (USD)'],
  ['SAVINGS_INTEREST_RATE', '0.025', 'Annual Savings interest rate r'],
  ['MAX_FAILED_LOGINS', '3', 'Failed logins before the account is locked'],
  ['LOCKOUT_MINUTES', '15', 'Lock duration after too many failed logins'],
  ['SESSION_IDLE_MINUTES', '15', 'Session idle timeout'],
];

// Fake demo data (TEAM_CONTEXT 5.6). Passwords are stored as BCrypt hashes.
const DEMO_USERS = [
  {
    fullName: 'Sara Ahmed', email: 'sara@demo.bank', phone: '+9647500000001',
    password: 'Demo@1234', role: 'CUSTOMER',
    accounts: [['1000000001', 'CURRENT', 120000, 50000], ['1000000002', 'SAVINGS', 300000, 0]],
  },
  {
    fullName: 'Omar Karim', email: 'omar@demo.bank', phone: '+9647500000002',
    password: 'Demo@1234', role: 'CUSTOMER',
    accounts: [['1000000003', 'CURRENT', 50000, 50000], ['1000000004', 'SAVINGS', 150000, 0]],
  },
  {
    fullName: 'Admin User', email: 'admin@demo.bank', phone: '+9647500000099',
    password: 'Admin@1234', role: 'ADMIN', accounts: [],
  },
];

function seed(db) {
  const insertUser = db.prepare(`INSERT INTO users (user_id, full_name, email, phone, password_hash, role)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const insertFactor = db.prepare(`INSERT INTO mfa_factors (factor_id, user_id, method, is_verified)
    VALUES (?, ?, 'SMS', 1)`);
  const insertAccount = db.prepare(`INSERT INTO accounts
    (account_id, account_number, user_id, account_type, balance, overdraft_limit) VALUES (?, ?, ?, ?, ?, ?)`);
  const insertParam = db.prepare(`INSERT INTO system_parameters (param_key, param_value, description)
    VALUES (?, ?, ?)`);

  const hashed = DEMO_USERS.map((u) => ({ ...u, hash: bcrypt.hashSync(u.password, BCRYPT_COST) }));
  db.transaction(() => {
    for (const [key, value, description] of PARAMETERS) insertParam.run(key, value, description);
    for (const u of hashed) {
      const userId = crypto.randomUUID();
      insertUser.run(userId, u.fullName, u.email, u.phone, u.hash, u.role);
      insertFactor.run(crypto.randomUUID(), userId);
      for (const [number, type, balance, overdraft] of u.accounts) {
        insertAccount.run(crypto.randomUUID(), number, userId, type, balance, overdraft);
      }
    }
  })();
}

function openDb(file = ':memory:') {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 3000'); // like lock_timeout 3s in PostgreSQL
  if (file !== ':memory:') db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM users').get();
  if (n === 0) seed(db);
  return db;
}

module.exports = { openDb, BCRYPT_COST };
