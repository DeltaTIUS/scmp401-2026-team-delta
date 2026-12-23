'use strict';

// API server: the contract in docs/ui-ux (base path /api/v1), on PostgreSQL.
// It runs locally (npm start) or as a Vercel function (api/index.js), with the
// database on Neon. The full production design is the Milestone 2 architecture.

const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { BCRYPT_COST } = require('./db');
const { inTransaction } = require('./pg');
const totp = require('./totp');
const rules = require('./rules');

const ACCESS_TTL_SECONDS = 15 * 60;
const MFA_TTL_SECONDS = 5 * 60;
const MFA_MAX_ATTEMPTS = 3; // wrong codes before the mfaToken is cancelled
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9]{7,15}$/;
const STRONG_PASSWORD_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,72}$/;
const TX_TYPES = ['DEPOSIT', 'WITHDRAWAL', 'TRANSFER_INTERNAL', 'TRANSFER_EXTERNAL', 'INTEREST'];

const PARAM_RULES = {
  OVERDRAFT_LIMIT_DEFAULT: { min: 0, max: 500 },
  SAVINGS_MIN_BALANCE: { min: 100, max: 100000 }, // DB CHECK keeps Savings >= 100.00
  SAVINGS_INTEREST_RATE: { min: 0, max: 1 },
  MAX_FAILED_LOGINS: { min: 1, max: 10, integer: true },
  LOCKOUT_MINUTES: { min: 1, max: 1440, integer: true },
  SESSION_IDLE_MINUTES: { min: 1, max: 60, integer: true },
};

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const dollars = rules.toDollars;

function pageParams(query) {
  const page = query.page === undefined ? 0 : Number(query.page);
  const size = query.size === undefined ? 20 : Number(query.size);
  if (!Number.isInteger(page) || page < 0 || !Number.isInteger(size) || size < 1 || size > 100) {
    throw new ApiError(400, 'ERR_VALIDATION', 'page must be >= 0 and size between 1 and 100.');
  }
  return { page, size };
}

function dateParam(value, name) {
  if (value === undefined || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ApiError(400, 'ERR_VALIDATION', `${name} must be an ISO date.`);
  return d.toISOString();
}

function createApp({
  pool,
  jwtSecret = process.env.JWT_SECRET,
  mfaKey = process.env.MFA_ENCRYPTION_KEY,
  // Local development and tests only: a fixed code that also passes the second factor.
  // Ignored on Vercel, so the live site always needs a real authenticator code.
  devCode = process.env.VERCEL ? undefined : process.env.MFA_DEV_CODE,
} = {}) {
  if (!pool) throw new Error('createApp needs a PostgreSQL pool.');
  if (!jwtSecret && process.env.VERCEL) throw new Error('JWT_SECRET is not set.');
  // Without JWT_SECRET (local only) a random one is made at start.
  const secret = jwtSecret || crypto.randomBytes(32).toString('hex');
  const key = mfaKey ? Buffer.from(mfaKey, 'hex') : undefined;
  const dummyHash = bcrypt.hashSync('not-a-real-password', BCRYPT_COST);

  const rows = async (sql, args = [], c = pool) => (await c.query(sql, args)).rows;
  const one = async (sql, args = [], c = pool) => (await c.query(sql, args)).rows[0];

  const param = async (k, c) => (await one('SELECT param_value FROM config.system_parameters WHERE param_key = $1', [k], c)).param_value;
  const savingsMinCents = async (c) => rules.toCents(await param('SAVINGS_MIN_BALANCE', c));

  // cents -> DECIMAL(15,2) in SQL: $n::numeric / 100 keeps it exact.
  async function audit(c, { req, actor = null, type, accountId = null, txId = null, amount = null,
    result = 'SUCCESS', details = null }) {
    await c.query(`INSERT INTO audit.audit_logs (event_id, occurred_at, actor_user_id, event_type,
      account_id, transaction_id, amount, result, ip_address, details)
      VALUES ($1, now(), $2, $3, $4, $5, $6::numeric / 100, $7, $8, $9)`,
    [crypto.randomUUID(), actor, type, accountId, txId, amount, result, clientIp(req), details]);
  }

  function clientIp(req) {
    const ip = req && req.ip;
    return ip && net.isIP(ip.replace(/^::ffff:/, '')) ? ip : null;
  }

  // Logged-out and used-up tokens (a serverless host has no shared memory).
  const isRevoked = async (jti) => Boolean(await one('SELECT 1 FROM auth.revoked_tokens WHERE token_id = $1', [jti]));
  async function revoke(jti, exp, c = pool) {
    await c.query(`INSERT INTO auth.revoked_tokens (token_id, expires_at) VALUES ($1, to_timestamp($2))
      ON CONFLICT (token_id) DO NOTHING`, [jti, exp]);
  }

  function signAccess(user) {
    return jwt.sign({ sub: user.user_id, role: user.role, stage: 'access' }, secret,
      { algorithm: 'HS256', expiresIn: ACCESS_TTL_SECONDS, jwtid: crypto.randomUUID() });
  }

  function signStage(user, stage) {
    return jwt.sign({ sub: user.user_id, stage }, secret,
      { algorithm: 'HS256', expiresIn: MFA_TTL_SECONDS, jwtid: crypto.randomUUID() });
  }

  async function readStageToken(token, stage) {
    let claims;
    try {
      claims = jwt.verify(String(token || ''), secret, { algorithms: ['HS256'] });
    } catch (e) {
      if (e.name === 'TokenExpiredError') {
        throw new ApiError(401, 'ERR_SESSION_EXPIRED', 'The verification step expired. Please log in again.');
      }
    }
    if (claims && claims.stage === stage && !(await isRevoked(claims.jti))) return claims;
    throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
  }

  const getUser = (userId, c) => (isUuid(userId) ? one('SELECT * FROM auth.users WHERE user_id = $1', [userId], c) : null);

  async function codeIsValid(userId, code) {
    if (devCode && String(code) === devCode) return true;
    const factor = await one(`SELECT * FROM auth.mfa_factors WHERE user_id = $1 AND method = 'TOTP'
      ORDER BY is_verified DESC, created_at DESC LIMIT 1`, [userId]);
    if (!factor || !factor.secret_enc) return false;
    return totp.verifyCode(totp.decryptSecret(factor.secret_enc, key), code);
  }

  const publicUser = (u) => ({ userId: u.user_id, fullName: u.full_name, role: u.role, status: u.status });

  function sessionResponse(user) {
    return { accessToken: signAccess(user), expiresIn: ACCESS_TTL_SECONDS, user: publicUser(user) };
  }

  // Authorization: Bearer <JWT>. While the session is used, a fresh token is
  // returned in the X-Access-Token header (sliding 15 minute session).
  async function auth(req, res, next) {
    const match = /^Bearer (\S+)$/.exec(req.get('Authorization') || '');
    if (!match) throw new ApiError(401, 'ERR_UNAUTHORIZED', 'Missing bearer token.');
    let claims;
    try {
      claims = jwt.verify(match[1], secret, { algorithms: ['HS256'] });
    } catch (e) {
      if (e.name === 'TokenExpiredError') {
        throw new ApiError(401, 'ERR_SESSION_EXPIRED', 'Your session expired. Please log in again.');
      }
      throw new ApiError(401, 'ERR_UNAUTHORIZED', 'Invalid token.');
    }
    if (claims.stage !== 'access' || await isRevoked(claims.jti)) {
      throw new ApiError(401, 'ERR_UNAUTHORIZED', 'Invalid token.');
    }
    const user = await getUser(claims.sub);
    if (!user) throw new ApiError(401, 'ERR_UNAUTHORIZED', 'Invalid token.');
    req.user = user;
    req.claims = claims;
    res.set('X-Access-Token', signAccess(user));
    next();
  }

  const requireRole = (...roles) => (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      throw new ApiError(403, 'ERR_FORBIDDEN', 'You do not have access to this resource.');
    }
    next();
  };

  const accountView = (a, minCents) => ({
    accountId: a.account_id,
    accountNumber: a.account_number,
    type: a.account_type,
    balance: dollars(a.balance),
    overdraftLimit: dollars(a.overdraft_limit),
    available: dollars(rules.availableCents(a, minCents)),
    currency: a.currency,
    status: a.status,
  });

  async function newAccountNumber(c) {
    for (;;) {
      const number = String(crypto.randomInt(1000000000, 10000000000));
      if (!(await one('SELECT 1 FROM account.accounts WHERE account_number = $1', [number], c))) return number;
    }
  }

  // ---- Money movement: one PostgreSQL transaction per request -----------------
  //
  // Both account rows are locked with SELECT ... FOR UPDATE, always in account_id
  // order, so two opposite transfers queue instead of deadlocking. A second
  // transfer from the same account waits for the first COMMIT, then reads the new
  // balance and checks the rule again (M3 database section 4).

  async function runMovement(c, p, ctx) {
    if (await one('SELECT 1 FROM ledger.transactions WHERE request_id = $1', [p.requestId], c)) {
      throw new ApiError(409, 'ERR_DUPLICATE_REQUEST', 'This request was already processed.');
    }
    const user = await getUser(p.userId, c);

    let srcId = null;
    if (p.sourceId !== undefined) {
      if (!isUuid(p.sourceId)) throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Source account not found.');
      srcId = p.sourceId.toLowerCase();
    }
    let dstId = null;
    if (p.targetId !== undefined || p.targetNumber !== undefined) {
      if (isUuid(p.targetId)) dstId = p.targetId.toLowerCase();
      else if (typeof p.targetNumber === 'string' && /^\d{10}$/.test(p.targetNumber)) {
        dstId = (await one('SELECT account_id FROM account.accounts WHERE account_number = $1', [p.targetNumber], c))?.account_id ?? null;
      }
      if (!dstId) throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Target account not found.');
    }

    const locked = await rows(`SELECT * FROM account.accounts WHERE account_id = ANY($1::uuid[])
      ORDER BY account_id FOR UPDATE`, [[srcId, dstId].filter(Boolean)], c);
    const src = srcId ? locked.find((a) => a.account_id === srcId) : null;
    const dst = dstId ? locked.find((a) => a.account_id === dstId) : null;
    if (srcId && (!src || src.user_id !== user.user_id || src.status === 'CLOSED')) {
      throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Source account not found.');
    }
    if (dstId && (!dst || dst.status === 'CLOSED' || (p.ownTargetOnly && dst.user_id !== user.user_id))) {
      throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Target account not found.');
    }
    if (src && dst && src.account_id === dst.account_id) {
      throw new ApiError(400, 'ERR_SAME_ACCOUNT', 'Source and target must be different accounts.');
    }
    ctx.src = src;
    ctx.dst = dst;

    if (user.status === 'FROZEN' || (src && src.status === 'FROZEN')) {
      throw new ApiError(403, 'ERR_ACCOUNT_FROZEN', 'This account is frozen. Please contact the bank.');
    }
    // Freezing sets the status of the customer, not of their accounts, so check the recipient's owner too.
    const dstOwner = dst && await getUser(dst.user_id, c);
    if (dst && (dst.status === 'FROZEN' || dstOwner.status === 'FROZEN')) {
      throw new ApiError(403, 'ERR_ACCOUNT_FROZEN', 'The recipient account cannot receive money right now.');
    }
    if (src) {
      const err = rules.checkDebit(src, p.amount, await savingsMinCents(c));
      if (err) throw new ApiError(400, err.code, err.message);
    }
    const moveBalance = (accountId, cents) => c.query(
      'UPDATE account.accounts SET balance = balance + $1::numeric / 100 WHERE account_id = $2', [cents, accountId]);
    if (src) await moveBalance(src.account_id, -p.amount);
    if (dst) await moveBalance(dst.account_id, p.amount);

    let txType = p.kind;
    if (p.kind === 'TRANSFER') txType = dst.user_id === user.user_id ? 'TRANSFER_INTERNAL' : 'TRANSFER_EXTERNAL';
    const tx = await one(`INSERT INTO ledger.transactions (source_account_id, target_account_id, amount,
      tx_type, status, request_id, initiated_by) VALUES ($1, $2, $3::numeric / 100, $4, 'COMPLETED', $5, $6)
      RETURNING transaction_id, created_at`,
    [src?.account_id ?? null, dst?.account_id ?? null, p.amount, txType, p.requestId, user.user_id], c);
    // Audit row in the same transaction (like the M2 outbox): both or neither.
    await audit(c, { req: p.req, actor: user.user_id, type: txType, accountId: (src ?? dst).account_id,
      txId: tx.transaction_id, amount: p.amount });

    const own = [src, dst].filter((a) => a && a.user_id === user.user_id);
    const after = await rows('SELECT account_id, account_number, balance FROM account.accounts WHERE account_id = ANY($1::uuid[])',
      [own.map((a) => a.account_id)], c);
    return {
      transactionId: tx.transaction_id,
      type: txType,
      from: src ? src.account_number : null,
      to: dst ? dst.account_number : null,
      amount: dollars(p.amount),
      status: 'COMPLETED',
      createdAt: tx.created_at,
      balancesAfter: own.map((a) => {
        const b = after.find((x) => x.account_id === a.account_id);
        return { accountId: a.account_id, accountNumber: a.account_number, balance: dollars(b.balance) };
      }),
    };
  }

  // After a rollback, a separate small transaction records the FAILED attempt.
  async function recordFailure(p, ctx, err) {
    await inTransaction(pool, async (c) => {
      let txId = null;
      const exists = await one('SELECT 1 FROM ledger.transactions WHERE request_id = $1', [p.requestId], c);
      if ((ctx.src || ctx.dst) && !exists) {
        const txType = p.kind === 'TRANSFER'
          ? (ctx.dst && ctx.dst.user_id !== p.userId ? 'TRANSFER_EXTERNAL' : 'TRANSFER_INTERNAL')
          : p.kind;
        txId = (await one(`INSERT INTO ledger.transactions (source_account_id, target_account_id, amount,
          tx_type, status, failure_code, request_id, initiated_by)
          VALUES ($1, $2, $3::numeric / 100, $4, 'FAILED', $5, $6, $7) RETURNING transaction_id`,
        [ctx.src?.account_id ?? null, ctx.dst?.account_id ?? null, p.amount, txType, err.code, p.requestId, p.userId], c))
          .transaction_id;
      }
      await audit(c, { req: p.req, actor: p.userId, type: `${p.kind}_FAILED`,
        accountId: (ctx.src ?? ctx.dst)?.account_id ?? null, txId, amount: p.amount,
        result: 'FAILURE', details: err.code });
    }).catch((e) => console.error('could not record the failed attempt', e.message));
  }

  function idempotencyKey(req) {
    const requestId = req.get('Idempotency-Key');
    if (!requestId || !UUID_RE.test(requestId)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'Idempotency-Key header (UUID) is required.');
    }
    return requestId.toLowerCase();
  }

  async function moveMoney(req, p) {
    const requestId = idempotencyKey(req);
    const amount = rules.toCents(req.body?.amount);
    if (amount === null) {
      throw new ApiError(400, 'ERR_INVALID_AMOUNT', 'Amount must be a positive value with at most 2 decimals.');
    }
    const params = { ...p, req, requestId, amount, userId: req.user.user_id };
    const ctx = {};
    try {
      return await inTransaction(pool, (c) => runMovement(c, params, ctx));
    } catch (err) {
      const e = toApiError(err);
      if (e instanceof ApiError && e.code !== 'ERR_DUPLICATE_REQUEST') await recordFailure(params, ctx, e);
      throw e;
    }
  }

  // ---- Routes --------------------------------------------------------------

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.VERCEL ? true : 'loopback');
  app.use(express.json({ limit: '10kb' }));
  app.use((req, res, next) => {
    req.requestId = crypto.randomUUID();
    res.set('X-Request-Id', req.requestId);
    next();
  });
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const api = express.Router();

  api.post('/auth/register', async (req, res) => {
    const { fullName, email, phone, password, mfaMethod = 'TOTP' } = req.body ?? {};
    if (typeof fullName !== 'string' || !fullName.trim() || fullName.length > 100
      || typeof email !== 'string' || !EMAIL_RE.test(email) || email.length > 254
      || typeof phone !== 'string' || !PHONE_RE.test(phone)
      || !['TOTP', 'SMS'].includes(mfaMethod) || typeof password !== 'string') {
      throw new ApiError(400, 'ERR_VALIDATION', 'Please check your name, email, phone and MFA method.');
    }
    if (mfaMethod === 'SMS' && !devCode) {
      throw new ApiError(400, 'ERR_VALIDATION', 'SMS codes are not available. Please use an authenticator app.');
    }
    if (!STRONG_PASSWORD_RE.test(password)) {
      throw new ApiError(400, 'ERR_WEAK_PASSWORD',
        'Password needs 8+ characters with upper and lower case, a digit and a symbol.');
    }
    const normEmail = email.trim().toLowerCase();
    if (await one('SELECT 1 FROM auth.users WHERE email = $1', [normEmail])) {
      throw new ApiError(409, 'ERR_EMAIL_TAKEN', 'An account with this email already exists.');
    }
    if (await one('SELECT 1 FROM auth.users WHERE phone = $1', [phone])) {
      throw new ApiError(409, 'ERR_PHONE_TAKEN', 'An account with this phone number already exists.');
    }
    const hash = await bcrypt.hash(password, BCRYPT_COST);
    const secretBytes = mfaMethod === 'TOTP' ? totp.newSecret() : null;

    const userId = await inTransaction(pool, async (c) => {
      const { user_id: id } = await one(`INSERT INTO auth.users (full_name, email, phone, password_hash, role)
        VALUES ($1, $2, $3, $4, 'CUSTOMER') RETURNING user_id`, [fullName.trim(), normEmail, phone, hash], c);
      await c.query(`INSERT INTO auth.mfa_factors (user_id, method, secret_enc, is_verified)
        VALUES ($1, $2, $3, FALSE)`, [id, mfaMethod, secretBytes && totp.encryptSecret(secretBytes, key)]);
      const overdraft = rules.toCents(await param('OVERDRAFT_LIMIT_DEFAULT', c)) ?? 0;
      await c.query(`INSERT INTO account.accounts (account_number, user_id, account_type, balance, overdraft_limit)
        VALUES ($1, $2, 'CURRENT', 0, $3::numeric / 100)`, [await newAccountNumber(c), id, overdraft]);
      await audit(c, { req, actor: id, type: 'USER_REGISTERED' });
      return id;
    });

    res.status(201).json({
      userId,
      mfaSetup: { method: mfaMethod, otpauthUri: secretBytes ? totp.otpauthUri(secretBytes, normEmail) : null },
      mfaToken: signStage({ user_id: userId }, 'enroll'),
    });
  });

  api.post('/auth/mfa/enroll/verify', async (req, res) => {
    const { mfaToken, code } = req.body ?? {};
    const claims = await readStageToken(mfaToken, 'enroll');
    const user = await getUser(claims.sub);
    if (!user) throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
    if (!(await codeIsValid(user.user_id, code))) {
      await audit(pool, { req, actor: user.user_id, type: 'MFA_ENROLL_FAILED', result: 'FAILURE' });
      throw new ApiError(401, 'ERR_INVALID_MFA', 'The verification code is not correct.');
    }
    await inTransaction(pool, async (c) => {
      await c.query('UPDATE auth.mfa_factors SET is_verified = TRUE WHERE user_id = $1', [user.user_id]);
      await revoke(claims.jti, claims.exp, c);
      await audit(c, { req, actor: user.user_id, type: 'MFA_ENROLLED' });
    });
    res.json(sessionResponse(user));
  });

  api.post('/auth/login', async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string') {
      throw new ApiError(400, 'ERR_VALIDATION', 'Email and password are required.');
    }
    const user = await one('SELECT * FROM auth.users WHERE email = $1', [email.trim().toLowerCase()]);
    if (!user) {
      await bcrypt.compare(password, dummyHash); // same timing as a real user
      await audit(pool, { req, type: 'LOGIN_FAILED', result: 'FAILURE', details: 'unknown email' });
      throw new ApiError(401, 'ERR_INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    if (user.locked_until && user.locked_until > new Date()) {
      await audit(pool, { req, actor: user.user_id, type: 'LOGIN_BLOCKED', result: 'FAILURE' });
      throw new ApiError(403, 'ERR_ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
    }
    if (!(await bcrypt.compare(password, user.password_hash))) {
      // Counted in the database in one statement, so two requests at once can't both miss a failure.
      const { failed_login_count: failed } = await one(`UPDATE auth.users
        SET failed_login_count = failed_login_count + 1 WHERE user_id = $1 RETURNING failed_login_count`, [user.user_id]);
      if (failed >= Number(await param('MAX_FAILED_LOGINS'))) {
        await pool.query(`UPDATE auth.users SET failed_login_count = 0,
          locked_until = now() + make_interval(mins => $1::int),
          status = CASE status WHEN 'ACTIVE' THEN 'LOCKED' ELSE status END WHERE user_id = $2`,
        [Number(await param('LOCKOUT_MINUTES')), user.user_id]);
        await audit(pool, { req, actor: user.user_id, type: 'ACCOUNT_LOCKED', result: 'FAILURE' });
        throw new ApiError(403, 'ERR_ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
      }
      await audit(pool, { req, actor: user.user_id, type: 'LOGIN_FAILED', result: 'FAILURE' });
      throw new ApiError(401, 'ERR_INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    await pool.query(`UPDATE auth.users SET failed_login_count = 0, locked_until = NULL,
      status = CASE status WHEN 'LOCKED' THEN 'ACTIVE' ELSE status END WHERE user_id = $1`, [user.user_id]);
    res.json({ mfaRequired: true, mfaToken: signStage(user, 'mfa') });
  });

  api.post('/auth/mfa/verify', async (req, res) => {
    const { mfaToken, code } = req.body ?? {};
    const claims = await readStageToken(mfaToken, 'mfa');
    const user = await getUser(claims.sub);
    if (!user) throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
    if (!(await codeIsValid(user.user_id, code))) {
      await audit(pool, { req, actor: user.user_id, type: 'MFA_FAILED', result: 'FAILURE' });
      const { wrong_codes: wrong } = await one(`INSERT INTO auth.mfa_attempts (token_id, wrong_codes, expires_at)
        VALUES ($1, 1, to_timestamp($2)) ON CONFLICT (token_id)
        DO UPDATE SET wrong_codes = auth.mfa_attempts.wrong_codes + 1 RETURNING wrong_codes`, [claims.jti, claims.exp]);
      if (wrong >= MFA_MAX_ATTEMPTS) {
        await revoke(claims.jti, claims.exp); // contract 5.5: start again from the login
        throw new ApiError(401, 'ERR_INVALID_MFA', 'Too many wrong codes. Please log in again.');
      }
      throw new ApiError(401, 'ERR_INVALID_MFA', 'The verification code is not correct.');
    }
    // The MFA token works once. Revoking it first means two requests with the same token can't both log in.
    const { rowCount } = await pool.query(`INSERT INTO auth.revoked_tokens (token_id, expires_at)
      VALUES ($1, to_timestamp($2)) ON CONFLICT (token_id) DO NOTHING`, [claims.jti, claims.exp]);
    if (rowCount === 0) throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
    await audit(pool, { req, actor: user.user_id, type: user.role === 'ADMIN' ? 'ADMIN_LOGIN' : 'LOGIN_SUCCESS' });
    res.json(sessionResponse(user));
  });

  api.post('/auth/logout', auth, async (req, res) => {
    await revoke(req.claims.jti, req.claims.exp);
    // Keep the two session tables small: expired rows are no longer needed.
    await pool.query('DELETE FROM auth.revoked_tokens WHERE expires_at < now()');
    await pool.query('DELETE FROM auth.mfa_attempts WHERE expires_at < now()');
    await audit(pool, { req, actor: req.user.user_id, type: 'LOGOUT' });
    res.removeHeader('X-Access-Token');
    res.status(204).end();
  });

  api.get('/accounts/me', auth, requireRole('CUSTOMER'), async (req, res) => {
    const minCents = await savingsMinCents();
    const accounts = await rows(`SELECT * FROM account.accounts WHERE user_id = $1 AND status <> 'CLOSED'
      ORDER BY account_type, account_number`, [req.user.user_id]);
    await audit(pool, { req, actor: req.user.user_id, type: 'BALANCE_INQUIRY' });
    res.json(accounts.map((a) => accountView(a, minCents)));
  });

  // Open a second account. Body: { type: 'SAVINGS' | 'CURRENT', openingDeposit }.
  // Savings needs an opening deposit of at least B_min ($100.00, SR-2.3); it is
  // recorded as a DEPOSIT in the ledger. One account of each type per customer.
  api.post('/accounts', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { type, openingDeposit } = req.body ?? {};
    if (!['SAVINGS', 'CURRENT'].includes(type)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'type must be SAVINGS or CURRENT.');
    }
    const requestId = idempotencyKey(req);
    const deposit = openingDeposit === undefined || openingDeposit === 0 || openingDeposit === '0'
      ? 0 : rules.toCents(openingDeposit);
    if (deposit === null) {
      throw new ApiError(400, 'ERR_INVALID_AMOUNT', 'Amount must be a positive value with at most 2 decimals.');
    }
    const result = await inTransaction(pool, async (c) => {
      if (await one('SELECT 1 FROM ledger.transactions WHERE request_id = $1', [requestId], c)) {
        throw new ApiError(409, 'ERR_DUPLICATE_REQUEST', 'This request was already processed.');
      }
      // Lock the customer row, so two requests at once can't both open the same type.
      const user = await one('SELECT * FROM auth.users WHERE user_id = $1 FOR UPDATE', [req.user.user_id], c);
      if (user.status === 'FROZEN') {
        throw new ApiError(403, 'ERR_ACCOUNT_FROZEN', 'This account is frozen. Please contact the bank.');
      }
      if (await one(`SELECT 1 FROM account.accounts WHERE user_id = $1 AND account_type = $2 AND status <> 'CLOSED'`,
        [user.user_id, type], c)) {
        throw new ApiError(409, 'ERR_ACCOUNT_EXISTS', `You already have a ${type === 'SAVINGS' ? 'Savings' : 'Current'} account.`);
      }
      const minCents = await savingsMinCents(c);
      if (type === 'SAVINGS' && deposit < minCents) {
        throw new ApiError(400, 'ERR_INVALID_AMOUNT',
          `A Savings account needs an opening deposit of at least $${(minCents / 100).toFixed(2)}.`);
      }
      const overdraft = type === 'CURRENT' ? rules.toCents(await param('OVERDRAFT_LIMIT_DEFAULT', c)) ?? 0 : 0;
      const account = await one(`INSERT INTO account.accounts (account_number, user_id, account_type, balance, overdraft_limit)
        VALUES ($1, $2, $3, $4::numeric / 100, $5::numeric / 100) RETURNING *`,
      [await newAccountNumber(c), user.user_id, type, deposit, overdraft], c);
      await audit(c, { req, actor: user.user_id, type: 'ACCOUNT_OPENED', accountId: account.account_id });
      if (deposit > 0) {
        const tx = await one(`INSERT INTO ledger.transactions (target_account_id, amount, tx_type, status,
          request_id, initiated_by) VALUES ($1, $2::numeric / 100, 'DEPOSIT', 'COMPLETED', $3, $4) RETURNING transaction_id`,
        [account.account_id, deposit, requestId, user.user_id], c);
        await audit(c, { req, actor: user.user_id, type: 'DEPOSIT', accountId: account.account_id,
          txId: tx.transaction_id, amount: deposit });
      }
      return accountView(account, minCents);
    });
    res.status(201).json(result);
  });

  // Body: { fromAccountId, toAccountId | toAccountNumber, amount, description? }
  // toAccountId = internal (own accounts), toAccountNumber = external (CR-1).
  api.post('/transfers', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { fromAccountId, toAccountId, toAccountNumber, description } = req.body ?? {};
    if (typeof fromAccountId !== 'string' || (toAccountId === undefined && toAccountNumber === undefined)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'fromAccountId and toAccountId or toAccountNumber are required.');
    }
    if (description !== undefined && (typeof description !== 'string' || description.length > 140)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'description must be text of at most 140 characters.');
    }
    const receipt = await moveMoney(req, {
      kind: 'TRANSFER', sourceId: fromAccountId,
      targetId: toAccountId, targetNumber: toAccountId === undefined ? toAccountNumber : undefined,
    });
    // Shown on the receipt only; the ledger table has no description column.
    res.status(201).json(description ? { ...receipt, description } : receipt);
  });

  // M2 endpoints kept: { accountId, amount }
  api.post('/transactions/deposit', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { accountId } = req.body ?? {};
    if (typeof accountId !== 'string') throw new ApiError(400, 'ERR_VALIDATION', 'accountId is required.');
    res.status(201).json(await moveMoney(req, { kind: 'DEPOSIT', targetId: accountId, ownTargetOnly: true }));
  });

  api.post('/transactions/withdraw', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { accountId } = req.body ?? {};
    if (typeof accountId !== 'string') throw new ApiError(400, 'ERR_VALIDATION', 'accountId is required.');
    res.status(201).json(await moveMoney(req, { kind: 'WITHDRAWAL', sourceId: accountId }));
  });

  api.get('/transactions/history', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { accountId, type } = req.query;
    const { page, size } = pageParams(req.query);
    const from = dateParam(req.query.from, 'from');
    const to = dateParam(req.query.to, 'to');
    if (type !== undefined && !TX_TYPES.includes(type)) {
      throw new ApiError(400, 'ERR_VALIDATION', `type must be one of ${TX_TYPES.join(', ')}.`);
    }
    const ownIds = (await rows('SELECT account_id FROM account.accounts WHERE user_id = $1', [req.user.user_id]))
      .map((a) => a.account_id);
    let ids = ownIds;
    if (accountId !== undefined) {
      const wanted = String(accountId).toLowerCase();
      if (!ownIds.includes(wanted)) throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Account not found.');
      ids = [wanted];
    }
    if (ids.length === 0) return res.json({ items: [], page, size, total: 0 });

    const args = [ids];
    const where = ['(t.source_account_id = ANY($1::uuid[]) OR t.target_account_id = ANY($1::uuid[]))'];
    if (type) { args.push(type); where.push(`t.tx_type = $${args.length}`); }
    if (from) { args.push(from); where.push(`t.created_at >= $${args.length}`); }
    if (to) { args.push(to); where.push(`t.created_at <= $${args.length}`); }
    const sqlWhere = where.join(' AND ');
    const { total } = await one(`SELECT COUNT(*) AS total FROM ledger.transactions t WHERE ${sqlWhere}`, args);
    const items = await rows(`SELECT t.*, s.account_number AS src_number, s.user_id AS src_user,
        d.account_number AS dst_number, d.user_id AS dst_user
      FROM ledger.transactions t
      LEFT JOIN account.accounts s ON s.account_id = t.source_account_id
      LEFT JOIN account.accounts d ON d.account_id = t.target_account_id
      WHERE ${sqlWhere} ORDER BY t.created_at DESC, t.transaction_id
      LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args, size, page * size]);
    const me = req.user.user_id;
    res.json({
      items: items.map((t) => ({
        transactionId: t.transaction_id,
        type: t.tx_type,
        from: t.src_number,
        to: t.dst_number,
        amount: dollars(t.amount),
        direction: t.src_user === me && t.dst_user === me ? 'INTERNAL' : (t.src_user === me ? 'OUT' : 'IN'),
        status: t.status,
        failureCode: t.failure_code,
        createdAt: t.created_at,
      })),
      page, size, total,
    });
  });

  // ---- Admin (CR-3). Every admin action is audited (PO condition D1a). ----

  api.get('/admin/users', auth, requireRole('ADMIN'), async (req, res) => {
    const q = `%${String(req.query.query ?? '').trim().toLowerCase()}%`;
    const users = await rows(`SELECT * FROM auth.users WHERE lower(full_name) LIKE $1 OR email LIKE $1
      ORDER BY full_name LIMIT 100`, [q]);
    res.json({
      items: users.map((u) => ({ ...publicUser(u), email: u.email, phone: u.phone, createdAt: u.created_at })),
    });
  });

  api.patch('/admin/users/:userId/status', auth, requireRole('ADMIN'), async (req, res) => {
    const { status, reason = null } = req.body ?? {};
    if (!['FROZEN', 'ACTIVE'].includes(status) || (reason !== null && typeof reason !== 'string')
      || (reason && reason.length > 200)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'status must be FROZEN or ACTIVE; reason max 200 characters.');
    }
    const target = await getUser(req.params.userId);
    if (!target) throw new ApiError(404, 'ERR_USER_NOT_FOUND', 'User not found.');
    if (target.role !== 'CUSTOMER') throw new ApiError(400, 'ERR_VALIDATION', 'Only customers can be frozen.');
    if (target.status === status) {
      throw new ApiError(409, 'ERR_ALREADY_IN_STATE', `User is already ${status}.`);
    }
    await inTransaction(pool, async (c) => {
      await c.query('UPDATE auth.users SET status = $1 WHERE user_id = $2', [status, target.user_id]);
      await audit(c, { req, actor: req.user.user_id, type: status === 'FROZEN' ? 'USER_FROZEN' : 'USER_UNFROZEN',
        details: `user=${target.user_id}${reason ? `; reason=${reason}` : ''}` });
    });
    res.json(publicUser({ ...target, status }));
  });

  // Read only: there is no endpoint that edits or deletes audit rows, and the
  // table triggers reject UPDATE/DELETE anyway.
  api.get('/admin/audit-logs', auth, requireRole('ADMIN', 'AUDITOR'), async (req, res) => {
    const { page, size } = pageParams(req.query);
    const from = dateParam(req.query.from, 'from');
    const to = dateParam(req.query.to, 'to');
    const where = ['TRUE'];
    const args = [];
    if (from) { args.push(from); where.push(`occurred_at >= $${args.length}`); }
    if (to) { args.push(to); where.push(`occurred_at <= $${args.length}`); }
    if (req.query.transactionId) { // the full ID or its first characters (wireframe W14)
      const prefix = String(req.query.transactionId).toLowerCase();
      args.push(prefix.length, prefix);
      where.push(`substr(transaction_id::text, 1, $${args.length - 1}) = $${args.length}`);
    }
    for (const [k, column] of [['eventType', 'event_type'], ['accountId', 'account_id::text']]) {
      if (req.query[k]) { args.push(String(req.query[k])); where.push(`${column} = $${args.length}`); }
    }
    const sqlWhere = where.join(' AND ');
    const { total } = await one(`SELECT COUNT(*) AS total FROM audit.audit_logs WHERE ${sqlWhere}`, args);
    const items = await rows(`SELECT * FROM audit.audit_logs WHERE ${sqlWhere}
      ORDER BY occurred_at DESC, log_id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
    [...args, size, page * size]);
    res.json({
      items: items.map((r) => ({
        logId: r.log_id,
        eventId: r.event_id,
        occurredAt: r.occurred_at,
        actorUserId: r.actor_user_id,
        eventType: r.event_type,
        accountId: r.account_id,
        transactionId: r.transaction_id,
        amount: r.amount === null ? null : dollars(r.amount),
        result: r.result,
        ipAddress: r.ip_address,
        details: r.details,
      })),
      page, size, total,
    });
  });

  const paramView = (p) => ({
    key: p.param_key, value: p.param_value, description: p.description,
    updatedBy: p.updated_by, updatedAt: p.updated_at,
  });

  api.get('/admin/parameters', auth, requireRole('ADMIN'), async (req, res) => {
    res.json((await rows('SELECT * FROM config.system_parameters ORDER BY param_key')).map(paramView));
  });

  api.get('/admin/parameters/:key', auth, requireRole('ADMIN'), async (req, res) => {
    const p = await one('SELECT * FROM config.system_parameters WHERE param_key = $1', [req.params.key]);
    if (!p) throw new ApiError(404, 'ERR_PARAMETER_NOT_FOUND', 'Parameter not found.');
    res.json(paramView(p));
  });

  api.put('/admin/parameters/:key', auth, requireRole('ADMIN'), async (req, res) => {
    const rule = PARAM_RULES[req.params.key];
    const old = await one('SELECT * FROM config.system_parameters WHERE param_key = $1', [req.params.key]);
    if (!rule || !old) throw new ApiError(404, 'ERR_PARAMETER_NOT_FOUND', 'Parameter not found.');
    const raw = req.body?.value;
    const value = Number(raw);
    if ((typeof raw !== 'number' && typeof raw !== 'string') || String(raw).trim() === ''
      || !Number.isFinite(value) || value < rule.min || value > rule.max
      || (rule.integer && !Number.isInteger(value))) {
      throw new ApiError(400, 'ERR_VALIDATION', `value must be between ${rule.min} and ${rule.max}.`);
    }
    const text = String(raw).trim();
    const updated = await inTransaction(pool, async (c) => {
      const p = await one(`UPDATE config.system_parameters SET param_value = $1, updated_by = $2, updated_at = now()
        WHERE param_key = $3 RETURNING *`, [text, req.user.user_id, old.param_key], c);
      await audit(c, { req, actor: req.user.user_id, type: 'PARAMETER_CHANGED',
        details: `${old.param_key}: ${old.param_value} -> ${text}` });
      return p;
    });
    res.json(paramView(updated));
  });

  api.use(() => {
    throw new ApiError(404, 'ERR_NOT_FOUND', 'Endpoint not found.');
  });

  app.use('/api/v1', api);

  // Every error uses the contract body: { error: { code, message, requestId } }
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let e = err.type === 'entity.parse.failed' ? new ApiError(400, 'ERR_VALIDATION', 'Malformed JSON body.') : toApiError(err);
    if (!(e instanceof ApiError)) {
      console.error(err);
      e = new ApiError(500, 'ERR_INTERNAL', 'Something went wrong. Please try again.');
    }
    res.status(e.status).json({ error: { code: e.code, message: e.message, requestId: req.requestId } });
  });

  return { app, pool };
}

// PostgreSQL errors that have a meaning in the contract.
function toApiError(err) {
  if (err instanceof ApiError) return err;
  if (err.code === '55P03' || err.code === '40P01') { // lock wait over 3 s, deadlock: rolled back
    return new ApiError(503, 'ERR_SERVICE_UNAVAILABLE', 'The system is busy. Please try again.');
  }
  if (err.code === '23505') { // a UNIQUE constraint caught two requests at the same moment
    if (err.constraint === 'uq_transactions_request') return new ApiError(409, 'ERR_DUPLICATE_REQUEST', 'This request was already processed.');
    if (err.constraint === 'uq_users_email') return new ApiError(409, 'ERR_EMAIL_TAKEN', 'An account with this email already exists.');
    if (err.constraint === 'uq_users_phone') return new ApiError(409, 'ERR_PHONE_TAKEN', 'An account with this phone number already exists.');
  }
  return err;
}

module.exports = { createApp, ApiError };
