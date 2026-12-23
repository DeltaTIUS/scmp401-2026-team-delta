'use strict';

// What the hosted version adds: real authenticator codes, sessions kept in the
// database (so every server instance sees a logout), row locks that stop two
// transfers at once from overdrawing, and opening a Savings account.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const totp = require('../totp');
const { createApp } = require('../app');
const { freshDatabase, skipReason } = require('./db-helper');

if (skipReason) {
  test('live server tests', { skip: skipReason }, () => {});
  return;
}

let ctx;
const servers = [];

async function start(options) {
  const { app } = createApp({ pool: ctx.pool, jwtSecret: 'test-secret', mfaKey: ctx.mfaKey, ...options });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  return async (method, path, { token, body, cookie, key = crypto.randomUUID() } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(cookie && { Cookie: cookie }),
      },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
}

const secretOf = (otpauthUri) => totp.base32Decode(new URL(otpauthUri).searchParams.get('secret'));
const seededSecret = (email) => secretOf(ctx.links.find((l) => l.email === email).otpauthUri);

// A code that is surely wrong: not valid in the previous, current or next 30 s step.
function wrongCode(secret) {
  const valid = [-30000, 0, 30000].map((d) => totp.currentCode(secret, Date.now() + d));
  return ['000000', '111111', '222222', '333333'].find((c) => !valid.includes(c));
}

let live; // no test code: like the server on Vercel
let other; // a second instance on the same database, like a second Vercel function

test.before(async () => {
  ctx = await freshDatabase();
  live = await start({ devCode: undefined });
  other = await start({ devCode: undefined });
});

test.after(async () => {
  for (const s of servers) s.close();
  await ctx.drop();
});

async function login(email, password, call = live) {
  const step1 = await call('POST', '/auth/login', { body: { email, password } });
  assert.equal(step1.status, 200);
  const code = totp.currentCode(seededSecret(email));
  const step2 = await call('POST', '/auth/mfa/verify', { body: { mfaToken: step1.body.mfaToken, code } });
  assert.equal(step2.status, 200);
  return step2.body.accessToken;
}

test('TOTP: the RFC 6238 test vector gives the right code', () => {
  const secret = Buffer.from('12345678901234567890');
  assert.equal(totp.currentCode(secret, 59 * 1000), '287082'); // RFC 6238 appendix B, last 6 digits
  assert.ok(totp.verifyCode(secret, '287082', 59 * 1000 + 30000)); // one step late still works
  assert.ok(!totp.verifyCode(secret, '287082', 59 * 1000 + 90000)); // three steps late does not
});

test('the TOTP secret is stored encrypted, not in plain text', async () => {
  const { rows } = await ctx.pool.query(`SELECT f.secret_enc FROM auth.mfa_factors f
    JOIN auth.users u USING (user_id) WHERE u.email = 'sara@demo.bank'`);
  const stored = rows[0].secret_enc;
  const secret = seededSecret('sara@demo.bank');
  assert.equal(stored.includes(secret), false);
  assert.deepEqual(totp.decryptSecret(stored, Buffer.from(ctx.mfaKey, 'hex')), secret);
});

test('login needs the real authenticator code; the old test code does not work', async () => {
  const step1 = await live('POST', '/auth/login', { body: { email: 'sara@demo.bank', password: 'Demo@1234' } });
  const wrong = wrongCode(seededSecret('sara@demo.bank'));
  const bad = await live('POST', '/auth/mfa/verify', { body: { mfaToken: step1.body.mfaToken, code: wrong } });
  assert.equal(bad.status, 401);
  const good = await live('POST', '/auth/mfa/verify', {
    body: { mfaToken: step1.body.mfaToken, code: totp.currentCode(seededSecret('sara@demo.bank')) },
  });
  assert.equal(good.status, 200);
});

test('with VERCEL set, MFA_DEV_CODE is ignored', async () => {
  process.env.VERCEL = '1';
  process.env.MFA_DEV_CODE = '424242';
  try {
    const onVercel = await start({});
    const step1 = await onVercel('POST', '/auth/login', { body: { email: 'omar@demo.bank', password: 'Demo@1234' } });
    const secret = seededSecret('omar@demo.bank');
    if ([-30000, 0, 30000].some((d) => totp.currentCode(secret, Date.now() + d) === '424242')) return; // 1 in 300 000
    const res = await onVercel('POST', '/auth/mfa/verify', { body: { mfaToken: step1.body.mfaToken, code: '424242' } });
    assert.equal(res.status, 401);
  } finally {
    delete process.env.VERCEL;
    delete process.env.MFA_DEV_CODE;
  }
});

test('register with an authenticator app, then enroll with a real code', async () => {
  const reg = await live('POST', '/auth/register', {
    body: { fullName: 'Lana Test', email: 'lana@test.bank', phone: '+9647500000777', password: 'Strong@123' },
  });
  assert.equal(reg.status, 201);
  const secret = secretOf(reg.body.mfaSetup.otpauthUri);
  const done = await live('POST', '/auth/mfa/enroll/verify', {
    body: { mfaToken: reg.body.mfaToken, code: totp.currentCode(secret) },
  });
  assert.equal(done.status, 200);
  assert.equal(done.body.user.fullName, 'Lana Test');

  const sms = await live('POST', '/auth/register', {
    body: { fullName: 'Sms Test', email: 'sms@test.bank', phone: '+9647500000778', password: 'Strong@123', mfaMethod: 'SMS' },
  });
  assert.equal(sms.status, 400); // no SMS sender on the live site
});

test('an MFA token works once, even if two requests use it at the same moment', async () => {
  const step1 = await live('POST', '/auth/login', { body: { email: 'sara@demo.bank', password: 'Demo@1234' } });
  const body = { mfaToken: step1.body.mfaToken, code: totp.currentCode(seededSecret('sara@demo.bank')) };
  const results = await Promise.all([live('POST', '/auth/mfa/verify', { body }), other('POST', '/auth/mfa/verify', { body })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
});

test('logout on one server instance is seen by every other instance', async () => {
  const token = await login('sara@demo.bank', 'Demo@1234');
  assert.equal((await other('GET', '/accounts/me', { token })).status, 200);
  assert.equal((await live('POST', '/auth/logout', { token })).status, 204);
  assert.equal((await other('GET', '/accounts/me', { token })).status, 401);
});

test('API replies are never kept by the browser, so an old token cannot come back', async () => {
  const token = await login('sara@demo.bank', 'Demo@1234');
  const res = await live('GET', '/accounts/me', { token });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('etag'), null);
});

test('a page reload keeps the login, a logout ends it everywhere', async () => {
  const step1 = await live('POST', '/auth/login', { body: { email: 'omar@demo.bank', password: 'Demo@1234' } });
  const step2 = await live('POST', '/auth/mfa/verify', {
    body: { mfaToken: step1.body.mfaToken, code: totp.currentCode(seededSecret('omar@demo.bank')) },
  });
  assert.equal(step2.status, 200);
  const { sessionId, accessToken } = step2.body;
  const setCookie = step2.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const cookie = setCookie.split(';')[0];

  const reloaded = await other('POST', '/auth/session', { body: { sessionId }, cookie });
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.user.fullName, step2.body.user.fullName);
  assert.equal((await live('GET', '/accounts/me', { token: reloaded.body.accessToken })).status, 200);

  // The id alone, another login's id, or the cookie used as an access token: all refused.
  assert.equal((await live('POST', '/auth/session', { body: { sessionId } })).status, 401);
  assert.equal((await live('POST', '/auth/session', { body: { sessionId: crypto.randomUUID() }, cookie })).status, 401);
  assert.equal((await live('GET', '/accounts/me', { token: cookie.split('=')[1] })).status, 401);

  // Logging out with the newest token also ends the older token and the cookie.
  assert.equal((await live('POST', '/auth/logout', { token: reloaded.body.accessToken })).status, 204);
  assert.equal((await other('GET', '/accounts/me', { token: accessToken })).status, 401);
  assert.equal((await other('POST', '/auth/session', { body: { sessionId }, cookie })).status, 401);
});

test('five transfers at once cannot overdraw: row locks let only the ones that fit through', async () => {
  const token = await login('omar@demo.bank', 'Demo@1234');
  const accounts = (await live('GET', '/accounts/me', { token })).body;
  const current = accounts.find((a) => a.type === 'CURRENT');
  const savings = accounts.find((a) => a.type === 'SAVINGS');
  assert.equal(current.available, 750); // $250 balance + $500 overdraft

  const send = (i) => (i % 2 ? live : other)('POST', '/transfers', {
    token, body: { fromAccountId: current.accountId, toAccountId: savings.accountId, amount: 200 },
  });
  const results = await Promise.all([0, 1, 2, 3, 4].map(send));
  const codes = results.map((r) => r.status).sort();
  assert.deepEqual(codes, [201, 201, 201, 400, 400]);

  const after = (await live('GET', '/accounts/me', { token })).body;
  assert.equal(after.find((a) => a.type === 'CURRENT').balance, -350);
  assert.equal(after.find((a) => a.type === 'SAVINGS').balance, 1400);
});

test('open Savings from the Current account, through the real login (money.js wired in)', async () => {
  const reg = await live('POST', '/auth/register', {
    body: { fullName: 'Savi Test', email: 'savi@test.bank', phone: '+9647500000779', password: 'Strong@123' },
  });
  const enrolled = await live('POST', '/auth/mfa/enroll/verify', {
    body: { mfaToken: reg.body.mfaToken, code: totp.currentCode(secretOf(reg.body.mfaSetup.otpauthUri)) },
  });
  const token = enrolled.body.accessToken;
  const [current] = (await live('GET', '/accounts/me', { token })).body;
  assert.equal(current.type, 'CURRENT');
  assert.equal((await live('POST', '/transactions/deposit', { token, body: { accountId: current.accountId, amount: 300 } })).status, 201);

  const opened = await other('POST', '/accounts', { token, body: { type: 'SAVINGS', fromAccountId: current.accountId, amount: '150.00' } });
  assert.equal(opened.status, 201);
  assert.equal(opened.body.type, 'SAVINGS');
  assert.equal(opened.body.balance, 150);
  assert.equal(opened.body.available, 50);

  const second = await live('POST', '/accounts', { token, body: { type: 'SAVINGS', fromAccountId: current.accountId, amount: 100 } });
  assert.equal(second.status, 409);
  const after = Object.fromEntries((await live('GET', '/accounts/me', { token })).body.map((a) => [a.type, a.balance]));
  assert.deepEqual(after, { CURRENT: 150, SAVINGS: 150 });
});

test('the demo users have about 30 days of history for the chart', async () => {
  const token = await login('sara@demo.bank', 'Demo@1234');
  const history = (await live('GET', '/transactions/history?size=100', { token })).body;
  assert.ok(history.total >= 10, `only ${history.total} rows`);
  const oldest = new Date(history.items[history.items.length - 1].createdAt);
  const days = (Date.now() - oldest.getTime()) / 86400000;
  assert.ok(days > 25 && days < 32, `oldest row is ${days.toFixed(1)} days old`);
});

// Last in this file: it fills the login count for this minute.
test('above the limit of logins per minute from one IP: 429, counted across instances', async () => {
  const limited = await start({ devCode: undefined, rateLimits: { login: 3 } });
  // The count starts again every minute. Near the end of a minute, wait for the next one,
  // so the five logins below fall in the same minute.
  const second = new Date().getSeconds();
  if (second >= 55) await new Promise((r) => setTimeout(r, (61 - second) * 1000));
  const tryLogin = (call) => call('POST', '/auth/login', { body: { email: 'nobody@test.bank', password: 'x' } });
  let res;
  for (let i = 0; i < 4; i += 1) res = await tryLogin(other); // default limit (100): still a normal 401
  assert.equal(res.status, 401);
  res = await tryLogin(limited); // the other instance's 4 logins count here too
  assert.equal(res.status, 429);
  assert.equal(res.body.error.code, 'ERR_RATE_LIMITED');
});
