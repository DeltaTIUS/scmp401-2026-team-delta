'use strict';

// API server: the contract in docs/ui-ux (base path /api/v1), on PostgreSQL.
// It runs locally (npm start) or as a Vercel function (api/index.js), with the
// database on Neon. The full production design is the Milestone 2 architecture.

const path = require('node:path');
const net = require('node:net');
const { AsyncLocalStorage } = require('node:async_hooks');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { BCRYPT_COST } = require('./db');
const { inTransaction } = require('./pg');
const { registerMoneyRoutes } = require('./money');
const { registerProfileRoutes, isValidName } = require('./profile');
const securityHeaders = require('./security-headers');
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

// Requests per client IP per minute (contract 5.2: 429 ERR_RATE_LIMITED). Counted in
// the database, so all server instances share the count. High on purpose: a whole
// class on one Wi-Fi shares one IP. The lockout after wrong passwords
// (MAX_FAILED_LOGINS) protects each account on top of this.
const RATE_LIMITS = { login: 100, mfa: 100, register: 40, lookup: 100 };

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
  rateLimits = RATE_LIMITS,
} = {}) {
  if (!pool) throw new Error('createApp needs a PostgreSQL pool.');
  if (!jwtSecret && process.env.VERCEL) throw new Error('JWT_SECRET is not set.');
  // Without JWT_SECRET (local only) a random one is made at start.
  const secret = jwtSecret || crypto.randomBytes(32).toString('hex');
  const key = mfaKey ? Buffer.from(mfaKey, 'hex') : undefined;
  const dummyHash = bcrypt.hashSync('not-a-real-password', BCRYPT_COST);

  // While a transaction is open, every query in it (also param() called from
  // money.js) uses that transaction's connection. Asking the pool for a second
  // connection there could wait forever when all connections are busy.
  const txClient = new AsyncLocalStorage();
  const current = () => txClient.getStore() ?? pool;
  const withTx = (fn) => inTransaction(pool, (c) => txClient.run(c, () => fn(c)));
  const rows = async (sql, args = [], c = current()) => (await c.query(sql, args)).rows;
  const one = async (sql, args = [], c = current()) => (await c.query(sql, args)).rows[0];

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

  async function rateLimit(req, action) {
    const limit = rateLimits[action];
    if (!limit) return;
    const { hits } = await one(`INSERT INTO auth.rate_limits (bucket, window_start, hits)
      VALUES ($1, date_trunc('minute', now()), 1) ON CONFLICT (bucket, window_start)
      DO UPDATE SET hits = auth.rate_limits.hits + 1 RETURNING hits`, [`${action}:${clientIp(req) ?? 'unknown'}`]);
    if (Math.random() < 0.02) await pool.query("DELETE FROM auth.rate_limits WHERE window_start < now() - interval '1 hour'");
    if (hits > limit) throw new ApiError(429, 'ERR_RATE_LIMITED', 'Too many requests. Please try again in a minute.');
  }

  // Logged-out and used-up tokens (a serverless host has no shared memory).
  const isRevoked = async (jti) => Boolean(await one('SELECT 1 FROM auth.revoked_tokens WHERE token_id = $1', [jti]));
  async function revoke(jti, exp, c = pool) {
    await c.query(`INSERT INTO auth.revoked_tokens (token_id, expires_at) VALUES ($1, to_timestamp($2))
      ON CONFLICT (token_id) DO NOTHING`, [jti, exp]);
  }

  // Changes when the password changes, so every older token of this user stops working.
  const passwordVersion = (user) => crypto.createHmac('sha256', secret).update(`pv:${user.password_hash}`).digest('base64url').slice(0, 16);

  // sid is the same in every token of one login, so a logout ends all of them at once.
  function signAccess(user, sid) {
    return jwt.sign({ sub: user.user_id, role: user.role, stage: 'access', sid, pv: passwordVersion(user) }, secret,
      { algorithm: 'HS256', expiresIn: ACCESS_TTL_SECONDS, jwtid: crypto.randomUUID() });
  }

  // Keeps the login after a page reload. The page's own code cannot read this cookie
  // (HttpOnly), other sites cannot send it (SameSite=Strict), and it only goes to
  // /auth/session. One cookie per login, so two tabs can hold two different users.
  const cookieName = (sid) => `delta_session_${sid}`;
  const cookieOptions = { httpOnly: true, sameSite: 'strict', secure: Boolean(process.env.VERCEL), path: '/api/v1/auth/session' };
  function setSessionCookie(res, user, sid) {
    const token = jwt.sign({ sub: user.user_id, stage: 'reload', sid, pv: passwordVersion(user) }, secret,
      { algorithm: 'HS256', expiresIn: ACCESS_TTL_SECONDS, jwtid: crypto.randomUUID() });
    res.cookie(cookieName(sid), token, { ...cookieOptions, maxAge: ACCESS_TTL_SECONDS * 1000 });
  }

  function signStage(user, stage) {
    return jwt.sign({ sub: user.user_id, stage, ...(user.password_hash && { pv: passwordVersion(user) }) }, secret,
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

  // Counts a wrong code for this step token. After MFA_MAX_ATTEMPTS the token stops working: returns true.
  async function tooManyWrongCodes(claims) {
    const { wrong_codes: wrong } = await one(`INSERT INTO auth.mfa_attempts (token_id, wrong_codes, expires_at)
      VALUES ($1, 1, to_timestamp($2)) ON CONFLICT (token_id)
      DO UPDATE SET wrong_codes = auth.mfa_attempts.wrong_codes + 1 RETURNING wrong_codes`, [claims.jti, claims.exp]);
    if (wrong < MFA_MAX_ATTEMPTS) return false;
    await revoke(claims.jti, claims.exp);
    return true;
  }

  // Returns null for a wrong code, otherwise the id to give to useCode().
  async function codeIsValid(userId, code) {
    if (devCode && String(code) === devCode) return crypto.randomUUID();
    const factor = await one(`SELECT * FROM auth.mfa_factors WHERE user_id = $1 AND method = 'TOTP'
      ORDER BY is_verified DESC, created_at DESC LIMIT 1`, [userId]);
    if (!factor || !factor.secret_enc) return null;
    const step = totp.matchingStep(totp.decryptSecret(factor.secret_enc, key), code);
    return step === null ? null : totp.usedCodeId(userId, step);
  }

  // Each code works once (RFC 6238, 5.2). Stored next to the ended sessions until it is too old to be valid.
  async function useCode(codeId, status = 401) {
    const { rowCount } = await current().query(`INSERT INTO auth.revoked_tokens (token_id, expires_at)
      VALUES ($1, now() + interval '2 minutes') ON CONFLICT (token_id) DO NOTHING`, [codeId]);
    if (rowCount === 0) {
      throw new ApiError(status, 'ERR_CODE_USED', 'This code was already used. Wait for the next code in your app (up to 30 seconds).');
    }
  }

  const publicUser = (u) => ({ userId: u.user_id, fullName: u.full_name, role: u.role, status: u.status });

  function sessionResponse(res, user, sid = crypto.randomUUID()) {
    setSessionCookie(res, user, sid);
    return { accessToken: signAccess(user, sid), expiresIn: ACCESS_TTL_SECONDS, sessionId: sid, user: publicUser(user) };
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
    if (claims.stage !== 'access' || !isUuid(claims.sid) || await isRevoked(claims.sid)) {
      throw new ApiError(401, 'ERR_UNAUTHORIZED', 'Invalid token.');
    }
    const user = await getUser(claims.sub);
    if (!user) throw new ApiError(401, 'ERR_UNAUTHORIZED', 'Invalid token.');
    if (claims.pv !== passwordVersion(user)) {
      throw new ApiError(401, 'ERR_SESSION_EXPIRED', 'Your password was changed. Please log in again.');
    }
    req.user = user;
    req.claims = claims;
    res.set('X-Access-Token', signAccess(user, claims.sid));
    setSessionCookie(res, user, claims.sid);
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

  // ---- Routes --------------------------------------------------------------

  const app = express();
  app.disable('x-powered-by');
  app.disable('etag'); // no "304 not changed" replies: see no-store below
  app.set('trust proxy', process.env.VERCEL ? true : 'loopback');
  app.use((req, res, next) => { res.set(securityHeaders); next(); });
  app.use(express.json({ limit: '10kb' }));
  // PostgreSQL text cannot hold a zero character, and no real form sends one.
  app.use((req, res, next) => {
    const zero = (v) => typeof v === 'string' && v.includes('\0');
    if (/%00/.test(req.originalUrl) || Object.values(req.body ?? {}).some(zero)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'The request has a character that is not allowed.');
    }
    next();
  });
  app.use((req, res, next) => {
    req.requestId = crypto.randomUUID();
    res.set('X-Request-Id', req.requestId);
    // Never keep an API reply in the browser. A saved reply also holds an old
    // X-Access-Token, and using that one again after a logout ends the new session.
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const api = express.Router();

  api.post('/auth/register', async (req, res) => {
    await rateLimit(req, 'register');
    const { fullName, email, phone, password, mfaMethod = 'TOTP' } = req.body ?? {};
    if (!isValidName(fullName)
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

    const userId = await withTx(async (c) => {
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
    await rateLimit(req, 'mfa');
    const { mfaToken, code } = req.body ?? {};
    const claims = await readStageToken(mfaToken, 'enroll');
    const user = await getUser(claims.sub);
    if (!user) throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
    const codeId = await codeIsValid(user.user_id, code);
    if (!codeId) {
      await audit(pool, { req, actor: user.user_id, type: 'MFA_ENROLL_FAILED', result: 'FAILURE' });
      if (await tooManyWrongCodes(claims)) {
        throw new ApiError(401, 'ERR_SESSION_EXPIRED', 'Too many wrong codes. Log in with your email and password to try the setup again.');
      }
      throw new ApiError(401, 'ERR_INVALID_MFA', 'The verification code is not correct.');
    }
    await useCode(codeId);
    await withTx(async (c) => {
      await c.query('UPDATE auth.mfa_factors SET is_verified = TRUE WHERE user_id = $1', [user.user_id]);
      await revoke(claims.jti, claims.exp, c);
      await audit(c, { req, actor: user.user_id, type: 'MFA_ENROLLED' });
    });
    res.json(sessionResponse(res, user));
  });

  api.post('/auth/login', async (req, res) => {
    await rateLimit(req, 'login');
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
    // Someone who left before finishing the authenticator setup continues it here, after the right password.
    const factor = await one(`SELECT method, secret_enc FROM auth.mfa_factors WHERE user_id = $1
      ORDER BY is_verified DESC, created_at DESC LIMIT 1`, [user.user_id]);
    const { verified } = await one('SELECT COALESCE(bool_or(is_verified), FALSE) AS verified FROM auth.mfa_factors WHERE user_id = $1', [user.user_id]);
    if (factor?.secret_enc && !verified) {
      return res.json({
        mfaRequired: true,
        mfaSetup: { method: factor.method, otpauthUri: totp.otpauthUri(totp.decryptSecret(factor.secret_enc, key), user.email) },
        mfaToken: signStage(user, 'enroll'),
      });
    }
    res.json({ mfaRequired: true, mfaToken: signStage(user, 'mfa') });
  });

  api.post('/auth/mfa/verify', async (req, res) => {
    await rateLimit(req, 'mfa');
    const { mfaToken, code } = req.body ?? {};
    const claims = await readStageToken(mfaToken, 'mfa');
    const user = await getUser(claims.sub);
    if (!user || claims.pv !== passwordVersion(user)) throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
    const codeId = await codeIsValid(user.user_id, code);
    if (!codeId) {
      await audit(pool, { req, actor: user.user_id, type: 'MFA_FAILED', result: 'FAILURE' });
      if (await tooManyWrongCodes(claims)) { // contract 5.5: start again from the login
        throw new ApiError(401, 'ERR_INVALID_MFA', 'Too many wrong codes. Please log in again.');
      }
      throw new ApiError(401, 'ERR_INVALID_MFA', 'The verification code is not correct.');
    }
    await useCode(codeId);
    // The MFA token works once. Revoking it first means two requests with the same token can't both log in.
    const { rowCount } = await pool.query(`INSERT INTO auth.revoked_tokens (token_id, expires_at)
      VALUES ($1, to_timestamp($2)) ON CONFLICT (token_id) DO NOTHING`, [claims.jti, claims.exp]);
    if (rowCount === 0) throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
    await audit(pool, { req, actor: user.user_id, type: user.role === 'ADMIN' ? 'ADMIN_LOGIN' : 'LOGIN_SUCCESS' });
    res.json(sessionResponse(res, user));
  });

  // After a page reload: the cookie of this login gives the page a new access token.
  api.post('/auth/session', async (req, res) => {
    const ended = () => new ApiError(401, 'ERR_SESSION_EXPIRED', 'Your session expired. Please log in again.');
    const { sessionId } = req.body ?? {};
    if (!isUuid(sessionId)) throw ended();
    const prefix = `${cookieName(sessionId)}=`;
    const cookie = (req.get('Cookie') || '').split('; ').find((c) => c.startsWith(prefix));
    let claims;
    try {
      claims = jwt.verify(cookie ? cookie.slice(prefix.length) : '', secret, { algorithms: ['HS256'] });
    } catch { throw ended(); }
    if (claims.stage !== 'reload' || claims.sid !== sessionId || await isRevoked(sessionId)) throw ended();
    const user = await getUser(claims.sub);
    if (!user || claims.pv !== passwordVersion(user)) throw ended();
    res.json(sessionResponse(res, user, sessionId));
  });

  async function endSession(req, res) {
    // Tokens made by other requests of this login can be a little newer: block them for a full lifetime.
    await revoke(req.claims.sid, Math.floor(Date.now() / 1000) + ACCESS_TTL_SECONDS + 60);
    res.clearCookie(cookieName(req.claims.sid), cookieOptions);
    res.removeHeader('X-Access-Token');
  }

  api.post('/auth/logout', auth, async (req, res) => {
    await endSession(req, res);
    // Keep the two session tables small: expired rows are no longer needed.
    await pool.query('DELETE FROM auth.revoked_tokens WHERE expires_at < now()');
    await pool.query('DELETE FROM auth.mfa_attempts WHERE expires_at < now()');
    await audit(pool, { req, actor: req.user.user_id, type: 'LOGOUT' });
    res.status(204).end();
  });

  api.get('/accounts/me', auth, requireRole('CUSTOMER'), async (req, res) => {
    const minCents = await savingsMinCents();
    const accounts = await rows(`SELECT * FROM account.accounts WHERE user_id = $1 AND status <> 'CLOSED'
      ORDER BY account_type, account_number`, [req.user.user_id]);
    await audit(pool, { req, actor: req.user.user_id, type: 'BALANCE_INQUIRY' });
    // What is left of the 24-hour cash limit, so the Withdraw page can show it before the customer tries.
    const taken = new Map((await rows(`SELECT source_account_id AS id, SUM(amount) AS sum FROM ledger.transactions
      WHERE source_account_id = ANY($1::uuid[]) AND tx_type = 'WITHDRAWAL' AND status = 'COMPLETED'
        AND created_at > now() - interval '24 hours' GROUP BY source_account_id`, [accounts.map((a) => a.account_id)]))
      .map((r) => [r.id, r.sum]));
    res.json(accounts.map((a) => {
      // Freezing changes the customer, not the accounts. req.user is read again for every request,
      // so an open page sees a freeze or unfreeze at its next refresh.
      const frozen = req.user.status === 'FROZEN' || a.status === 'FROZEN';
      const view = accountView(a, minCents);
      return {
        ...view,
        frozen,
        available: frozen ? 0 : view.available,
        cashLimit: dollars(rules.DAILY_WITHDRAWAL_CENTS),
        cashLeft: frozen ? 0 : dollars(Math.max(0, rules.DAILY_WITHDRAWAL_CENTS - (taken.get(a.account_id) ?? 0))),
      };
    }));
  });

  // Who gets the money? Shown before a transfer is confirmed: first name and one letter only.
  api.get('/accounts/lookup/:number', auth, requireRole('CUSTOMER'), async (req, res) => {
    await rateLimit(req, 'lookup');
    const found = /^[0-9]{10}$/.test(req.params.number) && await one(`SELECT u.full_name FROM account.accounts a
      JOIN auth.users u ON u.user_id = a.user_id WHERE a.account_number = $1 AND a.status <> 'CLOSED'`, [req.params.number]);
    if (!found) throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'No customer has this account number. Please check it.');
    const names = found.full_name.trim().split(/\s+/);
    res.json({ name: names.length > 1 ? `${names[0]} ${[...names.at(-1)][0]}.` : names[0] });
  });

  // Transfers, deposit, withdraw and open Savings: server/money.js (same
  // transaction rules: FOR UPDATE in account_id order, Idempotency-Key, cents).
  registerMoneyRoutes(api, {
    db: { query: (text, params) => current().query(text, params), withTx },
    auth, requireRole, audit, param, ApiError,
  });

  // After a password change: this device continues with new tokens, all others must log in again.
  async function renewSession(req, res) {
    const user = await getUser(req.user.user_id);
    res.removeHeader('Set-Cookie');
    setSessionCookie(res, user, req.claims.sid);
    res.set('X-Access-Token', signAccess(user, req.claims.sid));
  }

  registerProfileRoutes(api, {
    db: { query: (text, params) => current().query(text, params), withTx },
    auth, requireRole, audit, rateLimit, codeIsValid, useCode, endSession, renewSession, ApiError, secret,
    passwordRule: STRONG_PASSWORD_RE, bcryptCost: BCRYPT_COST,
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
        d.account_number AS dst_number, d.user_id AS dst_user,
        CASE WHEN t.tx_type = 'TRANSFER_EXTERNAL' AND t.target_account_id IS NULL THEN
          (SELECT l.details FROM audit.audit_logs l WHERE l.transaction_id = t.transaction_id
            AND l.details LIKE 'BANK:%' LIMIT 1) END AS other_bank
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
        to: t.dst_number ?? t.other_bank?.split(':')[2] ?? null,
        ...(t.other_bank && { toBank: t.other_bank.split(':')[1] }),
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
    await withTx(async (c) => {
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
    const updated = await withTx(async (c) => {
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
    if (e.status === 429) res.set('Retry-After', '60');
    res.status(e.status).json({ error: { code: e.code, message: e.message, requestId: req.requestId } });
  });

  return { app, pool };
}

// PostgreSQL errors that have a meaning in the contract.
function toApiError(err) {
  if (err instanceof ApiError) return err;
  if (err.code === '55P03' || err.code === '40P01' // lock wait over 3 s, deadlock: rolled back
    || /timeout exceeded when trying to connect/i.test(err.message)) { // every pool connection busy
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
