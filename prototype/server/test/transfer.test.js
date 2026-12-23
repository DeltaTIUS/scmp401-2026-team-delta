'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const rules = require('../rules');
const { createApp } = require('../app');
const { freshDatabase, skipReason } = require('./db-helper');

// ---- Pure rule tests -------------------------------------------------------

test('toCents parses money without floating point errors', () => {
  assert.equal(rules.toCents('12.34'), 1234);
  assert.equal(rules.toCents(0.1), 10);
  assert.equal(rules.toCents(1700), 170000);
  for (const bad of [0, -5, '1.234', 'abc', '', null, undefined, '1e3']) {
    assert.equal(rules.toCents(bad), null, `should reject ${bad}`);
  }
});

test('Current account allows overdraft up to $500, not one cent more', () => {
  const current = { account_type: 'CURRENT', balance: 120000, overdraft_limit: 50000 };
  assert.equal(rules.checkDebit(current, 170000, 10000), null);
  assert.equal(rules.checkDebit(current, 170001, 10000).code, 'ERR_INSUFFICIENT_FUNDS');
});

test('Savings account must keep the $100 minimum', () => {
  const savings = { account_type: 'SAVINGS', balance: 300000, overdraft_limit: 0 };
  assert.equal(rules.checkDebit(savings, 290000, 10000), null);
  assert.equal(rules.checkDebit(savings, 290001, 10000).code, 'ERR_INSUFFICIENT_FUNDS');
});

// ---- API tests against a fresh PostgreSQL database --------------------------

if (skipReason) {
  test('API tests', { skip: skipReason }, () => {});
  return;
}

let server;
let base;
let ctx;

test.before(async () => {
  ctx = await freshDatabase();
  const { app } = createApp({ pool: ctx.pool, jwtSecret: 'test-secret', mfaKey: ctx.mfaKey, devCode: '123456' });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

test.after(async () => {
  server.close();
  await ctx.drop();
});

async function call(method, path, { token, body, key } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(email, password) {
  const step1 = await call('POST', '/auth/login', { body: { email, password } });
  assert.equal(step1.status, 200);
  assert.equal(step1.body.mfaRequired, true);
  const step2 = await call('POST', '/auth/mfa/verify', { body: { mfaToken: step1.body.mfaToken, code: '123456' } });
  assert.equal(step2.status, 200);
  return step2.body.accessToken;
}

async function accountsOf(token) {
  const res = await call('GET', '/accounts/me', { token });
  assert.equal(res.status, 200);
  return Object.fromEntries(res.body.map((a) => [a.type, a]));
}

test('wrong MFA code is rejected', async () => {
  const step1 = await call('POST', '/auth/login', { body: { email: 'sara@demo.bank', password: 'Demo@1234' } });
  const res = await call('POST', '/auth/mfa/verify', { body: { mfaToken: step1.body.mfaToken, code: '000000' } });
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'ERR_INVALID_MFA');
});

test('transfer over balance + overdraft fails and changes nothing', async () => {
  const token = await login('sara@demo.bank', 'Demo@1234');
  const before = await accountsOf(token);
  assert.equal(before.CURRENT.balance, 1200);
  assert.equal(before.CURRENT.available, 1700);

  const key = crypto.randomUUID();
  const res = await call('POST', '/transfers', {
    token, key,
    body: { fromAccountId: before.CURRENT.accountId, toAccountId: before.SAVINGS.accountId, amount: 1700.01 },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'ERR_INSUFFICIENT_FUNDS');

  const after = await accountsOf(token);
  assert.equal(after.CURRENT.balance, 1200);
  assert.equal(after.SAVINGS.balance, 3000);
  const { rows: [failed] } = await ctx.pool.query(
    'SELECT status, failure_code FROM ledger.transactions WHERE request_id = $1', [key]);
  assert.deepEqual(failed, { status: 'FAILED', failure_code: 'ERR_INSUFFICIENT_FUNDS' });
});

test('internal transfer moves money atomically, retry with same key is rejected', async () => {
  const token = await login('sara@demo.bank', 'Demo@1234');
  const acc = await accountsOf(token);
  const key = crypto.randomUUID();
  const body = { fromAccountId: acc.CURRENT.accountId, toAccountId: acc.SAVINGS.accountId, amount: '250.50' };

  const res = await call('POST', '/transfers', { token, key, body });
  assert.equal(res.status, 201);
  assert.equal(res.body.type, 'TRANSFER_INTERNAL');
  assert.equal(res.body.amount, 250.5);
  const after = Object.fromEntries(res.body.balancesAfter.map((b) => [b.accountId, b.balance]));
  assert.equal(after[acc.CURRENT.accountId], 949.5);
  assert.equal(after[acc.SAVINGS.accountId], 3250.5);

  const retry = await call('POST', '/transfers', { token, key, body });
  assert.equal(retry.status, 409);
  assert.equal(retry.body.error.code, 'ERR_DUPLICATE_REQUEST');
  assert.equal((await accountsOf(token)).CURRENT.balance, 949.5);
});

test('external transfer by account number reaches another customer', async () => {
  const token = await login('sara@demo.bank', 'Demo@1234');
  const acc = await accountsOf(token);
  const res = await call('POST', '/transfers', {
    token, key: crypto.randomUUID(),
    body: { fromAccountId: acc.CURRENT.accountId, toAccountNumber: '1000000003', amount: 100 },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.type, 'TRANSFER_EXTERNAL');
  assert.equal(res.body.balancesAfter.length, 1); // never shows the other customer's balance
  const omar = await accountsOf(await login('omar@demo.bank', 'Demo@1234'));
  assert.equal(omar.CURRENT.balance, 350);
});

test('frozen customer gets 403 and the admin actions are audited', async () => {
  const admin = await login('admin@demo.bank', 'Admin@1234');
  const users = await call('GET', '/admin/users?query=omar', { token: admin });
  const omarId = users.body.items[0].userId;

  const freeze = await call('PATCH', `/admin/users/${omarId}/status`, {
    token: admin, body: { status: 'FROZEN', reason: 'test' },
  });
  assert.equal(freeze.status, 200);

  const omar = await login('omar@demo.bank', 'Demo@1234'); // can still log in and see balances
  const acc = await accountsOf(omar);
  const res = await call('POST', '/transfers', {
    token: omar, key: crypto.randomUUID(),
    body: { fromAccountId: acc.CURRENT.accountId, toAccountId: acc.SAVINGS.accountId, amount: 10 },
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'ERR_ACCOUNT_FROZEN');

  const logs = await call('GET', '/admin/audit-logs?eventType=USER_FROZEN', { token: admin });
  assert.equal(logs.status, 200);
  assert.equal(logs.body.total, 1);
  const logins = await call('GET', '/admin/audit-logs?eventType=ADMIN_LOGIN', { token: admin });
  assert.ok(logins.body.total >= 1);
});

test('nobody can send money to a frozen customer until they are unfrozen', async () => {
  const admin = await login('admin@demo.bank', 'Admin@1234');
  const users = await call('GET', '/admin/users?query=omar', { token: admin });
  const setStatus = (status) => call('PATCH', `/admin/users/${users.body.items[0].userId}/status`, {
    token: admin, body: { status, reason: 'test' },
  });
  if (users.body.items[0].status !== 'FROZEN') assert.equal((await setStatus('FROZEN')).status, 200);

  const sara = await login('sara@demo.bank', 'Demo@1234');
  const before = (await accountsOf(sara)).CURRENT;
  const send = () => call('POST', '/transfers', {
    token: sara, key: crypto.randomUUID(),
    body: { fromAccountId: before.accountId, toAccountNumber: '1000000003', amount: 10 },
  });

  const refused = await send();
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'ERR_ACCOUNT_FROZEN');
  assert.equal((await accountsOf(sara)).CURRENT.balance, before.balance);

  assert.equal((await setStatus('ACTIVE')).status, 200);
  assert.equal((await send()).status, 201);
});

test('customers cannot use admin endpoints', async () => {
  const token = await login('sara@demo.bank', 'Demo@1234');
  const res = await call('GET', '/admin/audit-logs', { token });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'ERR_FORBIDDEN');
});

test('ledger and audit log are append-only', async () => {
  await assert.rejects(ctx.pool.query('DELETE FROM audit.audit_logs'), /append-only/);
  await assert.rejects(ctx.pool.query("UPDATE ledger.transactions SET status = 'FAILED'"), /append-only/);
});
