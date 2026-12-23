'use strict';

// Money tests. The first ones need no database. The PostgreSQL ones run when
// TEST_DATABASE_URL points at a server where we may create a database, e.g.
//   docker run --rm -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16-alpine
//   TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres npm test
// They create a fresh database, load docs/database/sql/schema.sql and seed.sql,
// and drop it at the end.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { centsFromDb, centsToDb } = require('../money');
const { buildDemoHistory, FINAL_BALANCES } = require('../demo-data');

// ---- No database -------------------------------------------------------------

test('DECIMAL text converts to cents and back exactly', () => {
  assert.equal(centsFromDb('1200.00'), 120000);
  assert.equal(centsFromDb('0.1'), 10);
  assert.equal(centsFromDb('-35.75'), -3575);
  assert.equal(centsFromDb(250), 25000);
  assert.equal(centsToDb(120000), '1200.00');
  assert.equal(centsToDb(5), '0.05');
  assert.equal(centsToDb(-3575), '-35.75');
});

test('demo history adds up to the seeded balances and never breaks a money rule', () => {
  const rows = buildDemoHistory(new Date('2026-12-23T20:00:00Z'));
  const balance = Object.fromEntries(Object.keys(FINAL_BALANCES).map((k) => [k, 0]));
  rows.forEach((r, i) => {
    assert.ok(r.cents > 0 && Number.isInteger(r.cents));
    if (r.from) balance[r.from] -= r.cents;
    if (r.to) balance[r.to] += r.cents;
    if (i < 4) return; // the four opening deposits
    for (const [key, cents] of Object.entries(balance)) {
      const floor = key.endsWith('Savings') ? 10000 : -50000; // B_min $100, L_max $500
      assert.ok(cents >= floor, `${key} at ${cents} after ${r.name}`);
    }
  });
  assert.deepEqual(balance, FINAL_BALANCES);
  const ids = rows.map((r) => r.requestId);
  assert.equal(new Set(ids).size, ids.length, 'request_ids are unique');
  const oldest = Math.min(...rows.map((r) => r.createdAt.getTime()));
  assert.ok(Date.parse('2026-12-23T20:00:00Z') - oldest <= 31 * 86400000);
});

// ---- PostgreSQL --------------------------------------------------------------

const URL_ = process.env.TEST_DATABASE_URL;
let pg = null;
try { pg = require('pg'); } catch { /* pg not installed: skip */ }
const skip = !URL_ || !pg ? 'set TEST_DATABASE_URL (and install pg) to run' : false;

const SARA = '11111111-1111-4111-8111-111111111111';
const OMAR = '22222222-2222-4222-8222-222222222222';
const SARA_CUR = 'aaaaaaa1-0000-4000-8000-000000000001';
const SARA_SAV = 'aaaaaaa1-0000-4000-8000-000000000002';
const OMAR_CUR = 'aaaaaaa2-0000-4000-8000-000000000003';
const OMAR_SAV = 'aaaaaaa2-0000-4000-8000-000000000004';

test.describe('money routes on PostgreSQL', { skip }, () => {
  const dbName = `money_test_${crypto.randomBytes(4).toString('hex')}`;
  let admin;
  let pool;
  let server;
  let base;

  // Same interface as server/db.js: query() and withTx().
  const db = {
    query: (text, params) => pool.query(text, params),
    async withTx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
  };

  test.before(async () => {
    admin = new pg.Client({ connectionString: URL_ });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(URL_);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 5 }); // same as the live pool
    const sql = (f) => fs.readFileSync(path.join(__dirname, '..', '..', '..', 'docs', 'database', 'sql', f), 'utf8');
    await pool.query(sql('schema.sql'));
    await pool.query('ALTER TABLE audit.audit_logs ADD COLUMN IF NOT EXISTS details VARCHAR(200)');
    await pool.query(sql('seed.sql'));

    const express = require('express');
    const { registerMoneyRoutes } = require('../money');
    class ApiError extends Error {
      constructor(status, code, message) { super(message); this.status = status; this.code = code; }
    }
    // Test login: the user ID comes in a header. The real auth is in app.js.
    const auth = async (req, res, next) => {
      const { rows } = await pool.query('SELECT * FROM auth.users WHERE user_id = $1', [req.get('X-Test-User')]);
      if (!rows.length) throw new ApiError(401, 'ERR_UNAUTHORIZED', 'no user');
      req.user = rows[0];
      next();
    };
    const requireRole = (...roles) => (req, res, next) => {
      if (!roles.includes(req.user.role)) throw new ApiError(403, 'ERR_FORBIDDEN', 'no');
      next();
    };
    // Same as audit() in app.js: amount comes in cents.
    const audit = (client, { req, actor = null, type, accountId = null, txId = null, amount = null,
      result = 'SUCCESS', details = null }) => client.query(
      `INSERT INTO audit.audit_logs (event_id, occurred_at, actor_user_id, event_type, account_id,
         transaction_id, amount, result, ip_address, details)
       VALUES (gen_random_uuid(), now(), $1, $2, $3, $4, $5::numeric / 100, $6, $7, $8)`,
      [actor, type, accountId, txId, amount, result, req?.ip?.replace(/^::ffff:/, '') ?? null, details]);
    // Like app.js: runs on the given client, or takes a new pool connection.
    const param = async (key, c = pool) => (await c.query(
      'SELECT param_value FROM config.system_parameters WHERE param_key = $1', [key])).rows[0].param_value;

    const app = express();
    app.use(express.json());
    const api = express.Router();
    registerMoneyRoutes(api, { db, auth, requireRole, audit, param, ApiError });
    app.use('/api/v1', api);
    app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
      if (!(err instanceof ApiError)) { console.error(err); return res.status(500).json({ error: { code: 'ERR_INTERNAL' } }); }
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
    });
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  test.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) await pool.end();
    if (admin) {
      // Wait for the pool's connections to finish closing instead of cutting
      // them off (WITH (FORCE) made a closing connection throw on Node 26).
      for (let i = 0; ; i += 1) {
        try {
          await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
          break;
        } catch (err) {
          if (err.code !== '55006' || i >= 50) throw err; // 55006: database still in use
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      await admin.end();
    }
  });

  const post = async (p, user, body, key = crypto.randomUUID()) => {
    const res = await fetch(base + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Test-User': user, 'Idempotency-Key': key },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const balance = async (id) => centsFromDb(
    (await pool.query('SELECT balance FROM account.accounts WHERE account_id = $1', [id])).rows[0].balance);
  const setStatus = (user, status) => pool.query('UPDATE auth.users SET status = $2 WHERE user_id = $1', [user, status]);

  test('internal transfer moves whole cents and returns a receipt', async () => {
    const r = await post('/transfers', SARA, { fromAccountId: SARA_CUR, toAccountId: SARA_SAV, amount: '0.10' });
    assert.equal(r.status, 201);
    assert.equal(r.body.type, 'TRANSFER_INTERNAL');
    assert.equal(r.body.amount, 0.1);
    assert.deepEqual(r.body.balancesAfter.map((b) => b.balance).sort(), [1199.9, 3000.1]);
    assert.equal(await balance(SARA_CUR), 119990);
  });

  test('two transfers at the same time: the row lock lets only the one that fits pass', async () => {
    // Sara's Current can give 1199.90 + 500 = 1699.90. Two 1000.00 transfers
    // at once: without the lock both would see 1699.90 and both would pass.
    const before = await balance(SARA_CUR);
    const [a, b] = await Promise.all([
      post('/transfers', SARA, { fromAccountId: SARA_CUR, toAccountNumber: '1000000003', amount: 1000 }),
      post('/transfers', SARA, { fromAccountId: SARA_CUR, toAccountNumber: '1000000003', amount: 1000 }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 400]);
    assert.equal([a, b].find((x) => x.status === 400).body.error.code, 'ERR_INSUFFICIENT_FUNDS');
    assert.equal(await balance(SARA_CUR), before - 100000);
    // Put the money back so the other tests start from known numbers.
    const back = await post('/transfers', OMAR, { fromAccountId: OMAR_CUR, toAccountNumber: '1000000001', amount: 1000 });
    assert.equal(back.status, 201);
  });

  test('opposite transfers at the same time do not deadlock', async () => {
    const runs = [];
    for (let i = 0; i < 5; i += 1) {
      runs.push(post('/transfers', SARA, { fromAccountId: SARA_CUR, toAccountNumber: '1000000003', amount: 1 }));
      runs.push(post('/transfers', OMAR, { fromAccountId: OMAR_CUR, toAccountNumber: '1000000001', amount: 1 }));
    }
    const results = await Promise.all(runs);
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.body)));
  });

  test('10 withdrawals at once on a pool of 5 connections all finish', { timeout: 15000 }, async () => {
    const before = await balance(SARA_CUR);
    const results = await Promise.all(Array.from({ length: 10 }, () =>
      post('/transactions/withdraw', SARA, { accountId: SARA_CUR, amount: 1 })));
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.body)));
    assert.equal(await balance(SARA_CUR), before - 1000);
    await post('/transactions/deposit', SARA, { accountId: SARA_CUR, amount: 10 });
  });

  test('the same Idempotency-Key twice moves money once', async () => {
    const key = crypto.randomUUID();
    const before = await balance(SARA_CUR);
    const [a, b] = await Promise.all([
      post('/transactions/withdraw', SARA, { accountId: SARA_CUR, amount: 5 }, key),
      post('/transactions/withdraw', SARA, { accountId: SARA_CUR, amount: 5 }, key),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    const c = await post('/transactions/withdraw', SARA, { accountId: SARA_CUR, amount: 5 }, key);
    assert.equal(c.status, 409);
    assert.equal(c.body.error.code, 'ERR_DUPLICATE_REQUEST');
    assert.equal(await balance(SARA_CUR), before - 500);
  });

  test('over the limit: one cent more than balance + $500 fails and is recorded', async () => {
    const avail = (await balance(SARA_CUR)) + 50000;
    const key = crypto.randomUUID();
    const r = await post('/transactions/withdraw', SARA, { accountId: SARA_CUR, amount: centsToDb(avail + 1) }, key);
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'ERR_INSUFFICIENT_FUNDS');
    const { rows } = await pool.query('SELECT status, failure_code FROM ledger.transactions WHERE request_id = $1', [key]);
    assert.deepEqual(rows, [{ status: 'FAILED', failure_code: 'ERR_INSUFFICIENT_FUNDS' }]);
    const ok = await post('/transactions/withdraw', SARA, { accountId: SARA_CUR, amount: centsToDb(avail) });
    assert.equal(ok.status, 201);
    assert.equal(await balance(SARA_CUR), -50000);
    await post('/transactions/deposit', SARA, { accountId: SARA_CUR, amount: centsToDb(avail) });
  });

  test('Savings keeps its $100 minimum', async () => {
    const sav = await balance(SARA_SAV);
    const r = await post('/transactions/withdraw', SARA, { accountId: SARA_SAV, amount: centsToDb(sav - 10000 + 1) });
    assert.equal(r.body.error.code, 'ERR_INSUFFICIENT_FUNDS');
  });

  test('frozen sender cannot move money; frozen recipient cannot receive', async () => {
    await setStatus(SARA, 'FROZEN');
    const a = await post('/transfers', SARA, { fromAccountId: SARA_CUR, toAccountNumber: '1000000003', amount: 1 });
    const d = await post('/transactions/deposit', SARA, { accountId: SARA_CUR, amount: 1 });
    const b = await post('/transfers', OMAR, { fromAccountId: OMAR_CUR, toAccountNumber: '1000000001', amount: 1 });
    await setStatus(SARA, 'ACTIVE');
    for (const r of [a, d, b]) {
      assert.equal(r.status, 403);
      assert.equal(r.body.error.code, 'ERR_ACCOUNT_FROZEN');
    }
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM audit.audit_logs WHERE result = 'FAILURE' AND details = 'ERR_ACCOUNT_FROZEN'`);
    assert.equal(rows[0].n, 3);
  });

  test('wrong and foreign accounts give 404, same account gives 400', async () => {
    const a = await post('/transactions/withdraw', SARA, { accountId: OMAR_CUR, amount: 1 });
    assert.equal(a.body.error.code, 'ERR_ACCOUNT_NOT_FOUND');
    const b = await post('/transfers', SARA, { fromAccountId: SARA_CUR, toAccountNumber: '9999999999', amount: 1 });
    assert.equal(b.body.error.code, 'ERR_ACCOUNT_NOT_FOUND');
    const c = await post('/transfers', SARA, { fromAccountId: SARA_CUR, toAccountId: SARA_CUR, amount: 1 });
    assert.equal(c.body.error.code, 'ERR_SAME_ACCOUNT');
    const d = await post('/transfers', SARA, { fromAccountId: 'not-a-uuid', toAccountId: SARA_SAV, amount: 1 });
    assert.equal(d.status, 404);
  });

  test('open Savings: $100 minimum, money from Current, a second one is refused', async () => {
    // A new customer with only a Current account.
    const { rows: [u] } = await pool.query(
      `INSERT INTO auth.users (full_name, email, phone, password_hash)
       VALUES ('Test User', 'test@demo.bank', '+9647500000099', repeat('x', 60)) RETURNING user_id`);
    const { rows: [cur] } = await pool.query(
      `INSERT INTO account.accounts (account_number, user_id, account_type, balance, overdraft_limit)
       VALUES ('1000000099', $1, 'CURRENT', 150.00, 500.00) RETURNING account_id`, [u.user_id]);

    const low = await post('/accounts', u.user_id, { type: 'SAVINGS', fromAccountId: cur.account_id, amount: 99.99 });
    assert.equal(low.status, 400);
    assert.equal(low.body.error.code, 'ERR_INVALID_AMOUNT');

    // $150 in Current: $150.01 would need the overdraft, which is not allowed here.
    const over = await post('/accounts', u.user_id, { type: 'SAVINGS', fromAccountId: cur.account_id, amount: 150.01 });
    assert.equal(over.status, 400);
    assert.equal(over.body.error.code, 'ERR_INSUFFICIENT_FUNDS');

    const [a, b] = await Promise.all([
      post('/accounts', u.user_id, { type: 'SAVINGS', fromAccountId: cur.account_id, amount: 120 }),
      post('/accounts', u.user_id, { type: 'SAVINGS', fromAccountId: cur.account_id, amount: 120 }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    const made = [a, b].find((r) => r.status === 201).body;
    assert.equal(made.type, 'SAVINGS');
    assert.equal(made.balance, 120);
    assert.equal(made.available, 20);
    assert.match(made.accountNumber, /^[0-9]{10}$/);
    assert.equal([a, b].find((r) => r.status === 409).body.error.code, 'ERR_SAVINGS_EXISTS');
    assert.equal(await balance(cur.account_id), 3000);
    const { rows } = await pool.query(
      `SELECT tx_type FROM ledger.transactions WHERE target_account_id = $1`, [made.accountId]);
    assert.deepEqual(rows, [{ tx_type: 'TRANSFER_INTERNAL' }]);
  });

  test('demo history seeds once and sums to every balance', async () => {
    const { seedDemoHistory } = require('../demo-data');
    // Fresh copy of the seed balances, so the sums are checked from zero.
    await pool.query(`UPDATE account.accounts SET balance = v.b FROM (VALUES
      ($1::uuid, 1200.00), ($2::uuid, 3000.00), ($3::uuid, 250.00), ($4::uuid, 800.00)) v(id, b)
      WHERE account_id = v.id`, [SARA_CUR, SARA_SAV, OMAR_CUR, OMAR_SAV]);
    const first = await db.withTx((c) => seedDemoHistory(c));
    const again = await db.withTx((c) => seedDemoHistory(c));
    assert.equal(first, 28);
    assert.equal(again, 0);
    // After real spending, a new start must not throw (it used to compute a negative opening deposit).
    await pool.query(`UPDATE account.accounts SET balance = -400.00 WHERE account_id = $1`, [SARA_CUR]);
    assert.equal(await db.withTx((c) => seedDemoHistory(c)), 0);
    await pool.query(`UPDATE account.accounts SET balance = 1200.00 WHERE account_id = $1`, [SARA_CUR]);
    for (const id of [SARA_CUR, SARA_SAV, OMAR_CUR, OMAR_SAV]) {
      const { rows: [s] } = await pool.query(
        `SELECT coalesce(sum(CASE WHEN target_account_id = $1 THEN amount ELSE -amount END), 0) AS net
         FROM ledger.transactions WHERE status = 'COMPLETED' AND created_at < now() - interval '12 hours'
           AND (source_account_id = $1 OR target_account_id = $1)`, [id]);
      assert.equal(centsFromDb(s.net), await balance(id), `history of ${id}`);
    }
  });
});
