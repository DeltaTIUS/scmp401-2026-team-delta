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
  return async (method, path, { token, body, cookie, keepCodes = false, key = crypto.randomUUID() } = {}) => {
    // Each code works once, but the tests log in more often than every 30 seconds: forget used codes (version 8 ids).
    if (body?.code && !keepCodes) await ctx.pool.query("DELETE FROM auth.revoked_tokens WHERE substr(token_id::text, 15, 1) = '8'");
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

// A new customer with $5,000 in Current.
async function newCustomer(n) {
  const email = `extra${n}@test.bank`;
  const reg = await live('POST', '/auth/register', { body: { fullName: 'Extra Test', email, phone: `+96475000008${n}`, password: 'Strong@123' } });
  const secret = secretOf(reg.body.mfaSetup.otpauthUri);
  const { body } = await live('POST', '/auth/mfa/enroll/verify', { body: { mfaToken: reg.body.mfaToken, code: totp.currentCode(secret) } });
  const token = body.accessToken;
  const [account] = (await live('GET', '/accounts/me', { token })).body;
  await live('POST', '/transactions/deposit', { token, body: { accountId: account.accountId, amount: 5000 } });
  const balance = async () => (await live('GET', '/accounts/me', { token })).body[0].balance;
  return { email, secret, token, account, balance };
}

test('withdrawals stop at $2,000 in 24 hours, also when they arrive together', async () => {
  const c = await newCustomer(10);
  const take = (amount) => live('POST', '/transactions/withdraw', { token: c.token, body: { accountId: c.account.accountId, amount } });
  const results = await Promise.all([take(900), take(900), take(900)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 400]);
  assert.equal(results.find((r) => r.status === 400).body.error.code, 'ERR_LIMIT_EXCEEDED');
  assert.equal((await take('200.01')).status, 400);
  assert.equal((await live('GET', '/accounts/me', { token: c.token })).body[0].cashLeft, 200);
  assert.match((await take(500)).body.error.message, /\$2,000\.00 .* \$200\.00 left/);
  assert.equal((await take(200)).status, 201);
  assert.equal((await live('GET', '/accounts/me', { token: c.token })).body[0].cashLeft, 0);
  assert.equal(await c.balance(), 3000);
});

test('another bank (demo): money leaves once, and history shows the bank', async () => {
  const c = await newCustomer(11);
  const body = { fromAccountId: c.account.accountId, toBank: 'Beta Demo Bank', toAccountNumber: 'ab12 3456 7890', amount: 100 };
  const key = crypto.randomUUID();
  const sent = await live('POST', '/transfers', { token: c.token, body, key });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.type, 'TRANSFER_EXTERNAL');
  assert.equal(sent.body.toBank, 'Beta Demo Bank');
  assert.equal((await live('POST', '/transfers', { token: c.token, body, key })).status, 409);
  assert.equal(await c.balance(), 4900);
  assert.equal((await live('POST', '/transfers', { token: c.token, body: { ...body, toBank: 'Unknown' } })).status, 400);
  assert.equal((await live('POST', '/transfers', { token: c.token, body: { ...body, toAccountNumber: '12' } })).status, 400);
  assert.equal((await live('POST', '/transfers', { token: c.token, body: { ...body, amount: 5400.01 } })).body.error.code, 'ERR_INSUFFICIENT_FUNDS');
  assert.equal(await c.balance(), 4900);
  const { items } = (await live('GET', '/transactions/history?type=TRANSFER_EXTERNAL', { token: c.token })).body;
  const done = items.find((t) => t.status === 'COMPLETED');
  assert.deepEqual([done.to, done.toBank, done.direction], ['AB1234567890', 'Beta Demo Bank', 'OUT']);
  const refused = items.find((t) => t.status === 'FAILED');
  assert.deepEqual([refused.to, refused.toBank, refused.failureCode], ['AB1234567890', 'Beta Demo Bank', 'ERR_INSUFFICIENT_FUNDS']);
});

test('my card: valid number, always the same, different for each customer', async () => {
  const a = await newCustomer(12);
  const b = await newCustomer(13);
  const card = (await live('GET', '/me/card', { token: a.token })).body;
  assert.match(card.number, /^9999\d{12}$/);
  assert.match(card.cvc, /^\d{3}$/);
  assert.match(card.expires, /^(0[1-9]|1[0-2])\/\d{2}$/);
  assert.equal(require('../profile').luhnDigit(card.number.slice(0, 15)), card.number[15]);
  assert.deepEqual((await other('GET', '/me/card', { token: a.token })).body, card);
  assert.notEqual((await live('GET', '/me/card', { token: b.token })).body.number, card.number);
  assert.equal((await live('GET', '/me/card')).status, 401);
});

test('settings: change the name, and the password only with the old one and a code', async () => {
  const c = await newCustomer(14);
  assert.equal((await live('PATCH', '/me', { token: c.token, body: { fullName: '<b>x</b>' } })).status, 400);
  assert.equal((await live('PATCH', '/me', { token: c.token, body: { fullName: '  Ára  Exämple ' } })).body.fullName, 'Ára Exämple');
  assert.equal((await live('GET', '/me', { token: c.token })).body.fullName, 'Ára Exämple');
  const change = (currentPassword, newPassword, code) => live('POST', '/me/password', { token: c.token, body: { currentPassword, newPassword, code } });
  const good = () => totp.currentCode(c.secret);
  assert.equal((await change('Strong@123', 'weak', good())).body.error.code, 'ERR_WEAK_PASSWORD');
  assert.equal((await change('Wrong@123', 'Newer@456', good())).body.error.code, 'ERR_WRONG_DETAILS');
  assert.equal((await change('Strong@123', 'Newer@456', wrongCode(c.secret))).body.error.code, 'ERR_WRONG_DETAILS');
  const changed = await change('Strong@123', 'Newer@456', good());
  assert.equal(changed.status, 204);
  c.token = changed.headers.get('x-access-token');
  const signIn = (password) => live('POST', '/auth/login', { body: { email: c.email, password } });
  assert.equal((await signIn('Strong@123')).status, 401);
  assert.equal((await signIn('Newer@456')).status, 200);
  // The count started again after the change: three new tries, and the message says how many are left.
  assert.match((await change('Wrong@123', 'Other@789', good())).body.error.message, /2 tries left/);
  assert.match((await change('Wrong@123', 'Other@789', good())).body.error.message, /1 try left/);
  assert.match((await change('Wrong@123', 'Other@789', good())).body.error.message, /Too many wrong tries/);
  assert.equal((await live('GET', '/me', { token: c.token })).status, 401);
});

test('an authenticator code works once, and trying it again is not a wrong code', async () => {
  const start1 = (body) => live('POST', '/auth/login', { body });
  const user = { email: 'omar@demo.bank', password: 'Demo@1234' };
  const code = totp.currentCode(seededSecret(user.email));
  const verify = async (keepCodes) => live('POST', '/auth/mfa/verify', { keepCodes, body: { mfaToken: (await start1(user)).body.mfaToken, code } });
  assert.equal((await verify(false)).status, 200);
  const { body: { mfaToken } } = await start1(user);
  for (let i = 0; i < 4; i += 1) {
    const again = await other('POST', '/auth/mfa/verify', { keepCodes: true, body: { mfaToken, code } });
    assert.deepEqual([again.status, again.body.error.code], [401, 'ERR_CODE_USED']);
  }
  const next = totp.currentCode(seededSecret(user.email), Date.now() + 30000);
  assert.equal((await live('POST', '/auth/mfa/verify', { keepCodes: true, body: { mfaToken, code: next } })).status, 200);
});

test('a password change logs out every other device, this one continues', async () => {
  const c = await newCustomer(15);
  const signIn = async (password) => {
    const { body } = await live('POST', '/auth/login', { body: { email: c.email, password } });
    return live('POST', '/auth/mfa/verify', { body: { mfaToken: body.mfaToken, code: totp.currentCode(c.secret) } });
  };
  const phone = await signIn('Strong@123');
  const waiting = await live('POST', '/auth/login', { body: { email: c.email, password: 'Strong@123' } }); // old password, code not entered yet
  const changed = await live('POST', '/me/password', { token: c.token, body: { currentPassword: 'Strong@123', newPassword: 'Newer@456', code: totp.currentCode(c.secret) } });
  assert.equal(changed.status, 204);
  assert.equal((await live('GET', '/me', { token: changed.headers.get('x-access-token') })).status, 200);
  assert.equal((await other('GET', '/me', { token: phone.body.accessToken })).body.error.code, 'ERR_SESSION_EXPIRED');
  assert.equal((await other('POST', '/auth/session', { body: { sessionId: phone.body.sessionId }, cookie: phone.headers.get('set-cookie').split(';')[0] })).status, 401);
  assert.equal((await live('POST', '/auth/mfa/verify', { body: { mfaToken: waiting.body.mfaToken, code: totp.currentCode(c.secret) } })).status, 401);
  assert.equal((await signIn('Newer@456')).status, 200);
});

test('strange input is refused politely, and every answer has the browser protections', async () => {
  const reg = (fullName) => live('POST', '/auth/register', { body: { fullName, email: 'odd@test.bank', phone: '+9647500000899', password: 'Strong@123' } });
  assert.equal((await reg('<img src=x>')).status, 400);
  assert.equal((await reg('A\0b')).status, 400);
  assert.equal((await live('POST', '/auth/login', { body: { email: 'a\0@x.bank', password: 'x' } })).status, 400);
  const headers = require('../security-headers');
  const res = await live('GET', '/transactions/history?type=%00');
  assert.equal(res.status, 400);
  for (const [name, value] of Object.entries(headers)) assert.equal(res.headers.get(name), value);
  const onVercel = require('../../vercel.json').headers[0].headers;
  assert.deepEqual(Object.fromEntries(onVercel.map((x) => [x.key, x.value])), headers);
});

test('setup left unfinished: login shows the same QR code again, and 3 wrong codes end the step', async () => {
  const user = { email: 'left@test.bank', password: 'Strong@123' };
  const reg = await live('POST', '/auth/register', { body: { fullName: 'Left Early', phone: '+9647500000898', ...user } });
  const secret = secretOf(reg.body.mfaSetup.otpauthUri);
  assert.equal((await live('POST', '/auth/login', { body: { ...user, password: 'Wrong@123' } })).body.mfaSetup, undefined);
  const first = (await live('POST', '/auth/login', { body: user })).body;
  assert.equal(first.mfaSetup.otpauthUri, reg.body.mfaSetup.otpauthUri);
  const verify = (path, mfaToken, code) => live('POST', path, { body: { mfaToken, code } });
  assert.equal((await verify('/auth/mfa/verify', first.mfaToken, totp.currentCode(secret))).status, 401); // the setup step cannot be skipped
  const codes = [];
  for (let i = 0; i < 3; i += 1) codes.push((await verify('/auth/mfa/enroll/verify', first.mfaToken, wrongCode(secret))).body.error.code);
  assert.deepEqual(codes, ['ERR_INVALID_MFA', 'ERR_INVALID_MFA', 'ERR_SESSION_EXPIRED']);
  assert.equal((await verify('/auth/mfa/enroll/verify', first.mfaToken, totp.currentCode(secret))).status, 401);
  const again = (await live('POST', '/auth/login', { body: user })).body;
  assert.equal((await verify('/auth/mfa/enroll/verify', again.mfaToken, totp.currentCode(secret))).status, 200);
  assert.equal((await live('POST', '/auth/login', { body: user })).body.mfaSetup, undefined); // finished: the secret is never shown again
});

test('account lookup shows a short name only, and onlyRefusal saves a refusal but never moves money', async () => {
  const c = await newCustomer(16);
  const find = (number, token = c.token) => live('GET', `/accounts/lookup/${number}`, { token });
  assert.deepEqual((await find('1000000001')).body, { name: 'Sara A.' });
  assert.equal((await find('0000000000')).status, 404);
  assert.equal((await find('abc')).status, 404);
  assert.equal((await live('GET', '/accounts/lookup/1000000001')).status, 401);
  const send = (path, body) => live('POST', path, { token: c.token, body: { ...body, onlyRefusal: true } });
  const from = { fromAccountId: c.account.accountId, toAccountNumber: '1000000001' };
  assert.equal((await send('/transfers', { ...from, amount: 9000 })).body.error.code, 'ERR_INSUFFICIENT_FUNDS');
  assert.equal((await send('/transfers', { ...from, amount: 10 })).body.error.code, 'ERR_BALANCE_CHANGED');
  assert.equal((await send('/transactions/withdraw', { accountId: c.account.accountId, amount: 10 })).body.error.code, 'ERR_BALANCE_CHANGED');
  assert.equal((await send('/transactions/withdraw', { accountId: c.account.accountId, amount: 2500 })).body.error.code, 'ERR_LIMIT_EXCEEDED');
  assert.equal(await c.balance(), 5000);
  const { items } = (await live('GET', '/transactions/history', { token: c.token })).body;
  assert.deepEqual(items.filter((t) => t.status === 'FAILED').map((t) => t.failureCode).sort(), ['ERR_INSUFFICIENT_FUNDS', 'ERR_LIMIT_EXCEEDED']);
});

test('a freeze shows in a session that is already open, and an unfreeze too', async () => {
  const c = await newCustomer(17);
  const see = async () => (await live('GET', '/accounts/me', { token: c.token })).body[0];
  const set = (status) => ctx.pool.query('UPDATE auth.users SET status = $1 WHERE email = $2', [status, c.email]);
  const before = await see();
  assert.deepEqual([before.frozen, before.available, before.cashLeft], [false, 5500, 2000]);
  await set('FROZEN');
  const frozen = await see();
  assert.deepEqual([frozen.frozen, frozen.available, frozen.cashLeft, frozen.balance], [true, 0, 0, 5000]);
  await set('ACTIVE');
  assert.deepEqual(await see(), before);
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
