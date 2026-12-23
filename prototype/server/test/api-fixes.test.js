'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createApp } = require('../app');
const { freshDatabase, skipReason } = require('./db-helper');

if (skipReason) {
  test('API tests', { skip: skipReason }, () => {});
  return;
}

let server;
let base;
let ctx;

test.before(async () => {
  ctx = await freshDatabase();
  server = createApp({ pool: ctx.pool, jwtSecret: 'test-secret', mfaKey: ctx.mfaKey, devCode: '123456' }).app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

test.after(async () => {
  server.close();
  await ctx.drop();
});

async function call(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function mfaTokenFor(email, password) {
  return (await call('POST', '/auth/login', { body: { email, password } })).body.mfaToken;
}

const verify = (mfaToken, code) => call('POST', '/auth/mfa/verify', { body: { mfaToken, code } });

async function login(email, password) {
  return (await verify(await mfaTokenFor(email, password), '123456')).body.accessToken;
}

async function transfer(token, extra = {}) {
  const accounts = (await call('GET', '/accounts/me', { token })).body;
  const id = (type) => accounts.find((a) => a.type === type).accountId;
  return call('POST', '/transfers', {
    token, body: { fromAccountId: id('CURRENT'), toAccountId: id('SAVINGS'), amount: 10, ...extra },
  });
}

test('three wrong MFA codes cancel the login, even for the right code', async () => {
  const mfaToken = await mfaTokenFor('sara@demo.bank', 'Demo@1234');
  for (let i = 0; i < 3; i += 1) assert.equal((await verify(mfaToken, '000000')).status, 401);
  const late = await verify(mfaToken, '123456');
  assert.equal(late.status, 401);
  assert.equal(late.body.error.code, 'ERR_INVALID_MFA');
});

test('two wrong MFA codes still leave one try', async () => {
  const mfaToken = await mfaTokenFor('sara@demo.bank', 'Demo@1234');
  for (let i = 0; i < 2; i += 1) assert.equal((await verify(mfaToken, '000000')).status, 401);
  assert.equal((await verify(mfaToken, '123456')).status, 200);
});

test('the transfer description comes back on the receipt, up to 140 characters', async () => {
  const token = await login('sara@demo.bank', 'Demo@1234');
  const ok = await transfer(token, { description: 'Monthly saving' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.description, 'Monthly saving');
  const tooLong = await transfer(token, { description: 'x'.repeat(141) });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.error.code, 'ERR_VALIDATION');
});

test('audit log can be filtered by the first characters of a transaction ID', async () => {
  const { transactionId } = (await transfer(await login('sara@demo.bank', 'Demo@1234'))).body;
  const admin = await login('admin@demo.bank', 'Admin@1234');
  const find = async (id) => (await call('GET', `/admin/audit-logs?transactionId=${encodeURIComponent(id)}`, { token: admin })).body;
  for (const id of [transactionId, transactionId.slice(0, 8), transactionId.slice(0, 8).toUpperCase()]) {
    const found = await find(id);
    assert.equal(found.total, 1);
    assert.equal(found.items[0].transactionId, transactionId);
  }
  assert.equal((await find('%')).total, 0);
});
