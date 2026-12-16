'use strict';

// Prototype API server: the contract in docs/ui-ux (base path /api/v1).
// Production design is the Milestone 2 architecture (Spring Boot, PostgreSQL,
// Redis, RabbitMQ); this server demonstrates the flows and the money rules.

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { openDb, BCRYPT_COST } = require('./db');
const rules = require('./rules');

const MFA_TEST_CODE = '123456'; // mock second factor for the prototype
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

const nowIso = () => new Date().toISOString();
const dollars = rules.toDollars;

function base32(buffer) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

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

function createApp({ dbFile = process.env.DB_FILE || ':memory:', jwtSecret = process.env.JWT_SECRET } = {}) {
  const db = openDb(dbFile);
  // No secret in the repo: without JWT_SECRET a random one is made at start.
  const secret = jwtSecret || crypto.randomBytes(32).toString('hex');
  const revokedTokenIds = new Set(); // logged-out tokens
  const wrongMfaCodes = new Map(); // mfaToken id -> wrong codes so far
  const dummyHash = bcrypt.hashSync('not-a-real-password', BCRYPT_COST);

  const param = (key) => db.prepare('SELECT param_value FROM system_parameters WHERE param_key = ?')
    .get(key).param_value;
  const savingsMinCents = () => rules.toCents(param('SAVINGS_MIN_BALANCE'));

  function audit({ req, actor = null, type, accountId = null, txId = null, amount = null,
    result = 'SUCCESS', details = null }) {
    const t = nowIso();
    db.prepare(`INSERT INTO audit_logs (event_id, occurred_at, logged_at, actor_user_id, event_type,
      account_id, transaction_id, amount, result, ip_address, details)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(crypto.randomUUID(), t, t, actor, type, accountId, txId, amount, result,
        req ? req.ip : null, details);
  }

  function signAccess(user) {
    return jwt.sign({ sub: user.user_id, role: user.role, stage: 'access' }, secret,
      { algorithm: 'HS256', expiresIn: ACCESS_TTL_SECONDS, jwtid: crypto.randomUUID() });
  }

  function signStage(user, stage) {
    return jwt.sign({ sub: user.user_id, stage }, secret,
      { algorithm: 'HS256', expiresIn: MFA_TTL_SECONDS, jwtid: crypto.randomUUID() });
  }

  function readStageToken(token, stage) {
    try {
      const claims = jwt.verify(String(token || ''), secret, { algorithms: ['HS256'] });
      if (claims.stage === stage && !revokedTokenIds.has(claims.jti)) return claims;
    } catch (e) {
      if (e.name === 'TokenExpiredError') {
        throw new ApiError(401, 'ERR_SESSION_EXPIRED', 'The verification step expired. Please log in again.');
      }
    }
    throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
  }

  const publicUser = (u) => ({ userId: u.user_id, fullName: u.full_name, role: u.role, status: u.status });

  function sessionResponse(user) {
    return { accessToken: signAccess(user), expiresIn: ACCESS_TTL_SECONDS, user: publicUser(user) };
  }

  // Authorization: Bearer <JWT>. While the session is used, a fresh token is
  // returned in the X-Access-Token header (sliding 15 minute session).
  function auth(req, res, next) {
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
    if (claims.stage !== 'access' || revokedTokenIds.has(claims.jti)) {
      throw new ApiError(401, 'ERR_UNAUTHORIZED', 'Invalid token.');
    }
    const user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(claims.sub);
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

  // ---- Money movement: one SQLite transaction per request -----------------
  //
  // BEGIN IMMEDIATE takes the database write lock before the first read, so
  // two transfers cannot interleave (SQLite has no row locks). PostgreSQL in
  // production uses SELECT ... FOR UPDATE in account_id order instead.

  const getAccount = db.prepare('SELECT * FROM accounts WHERE account_id = ?');
  const getAccountByNumber = db.prepare('SELECT * FROM accounts WHERE account_number = ?');
  const addToBalance = db.prepare('UPDATE accounts SET balance = balance + ? WHERE account_id = ?');
  const insertTx = db.prepare(`INSERT INTO transactions (transaction_id, source_account_id,
    target_account_id, amount, tx_type, status, failure_code, request_id, initiated_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  const runMovement = db.transaction((p, ctx) => {
    if (db.prepare('SELECT 1 FROM transactions WHERE request_id = ?').get(p.requestId)) {
      throw new ApiError(409, 'ERR_DUPLICATE_REQUEST', 'This request was already processed.');
    }
    const user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(p.userId);

    let src = null;
    if (p.sourceId !== undefined) {
      src = typeof p.sourceId === 'string' ? getAccount.get(p.sourceId) : null;
      if (!src || src.user_id !== user.user_id || src.status === 'CLOSED') {
        throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Source account not found.');
      }
    }
    let dst = null;
    if (p.targetId !== undefined || p.targetNumber !== undefined) {
      if (typeof p.targetId === 'string') dst = getAccount.get(p.targetId);
      else if (typeof p.targetNumber === 'string') dst = getAccountByNumber.get(p.targetNumber);
      if (!dst || dst.status === 'CLOSED' || (p.ownTargetOnly && dst.user_id !== user.user_id)) {
        throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Target account not found.');
      }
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
    const dstOwner = dst && db.prepare('SELECT status FROM users WHERE user_id = ?').get(dst.user_id);
    if (dst && (dst.status === 'FROZEN' || dstOwner.status === 'FROZEN')) {
      throw new ApiError(403, 'ERR_ACCOUNT_FROZEN', 'The recipient account cannot receive money right now.');
    }
    if (src) {
      const err = rules.checkDebit(src, p.amount, savingsMinCents());
      if (err) throw new ApiError(400, err.code, err.message);
      addToBalance.run(-p.amount, src.account_id);
    }
    if (dst) addToBalance.run(p.amount, dst.account_id);

    let txType = p.kind;
    if (p.kind === 'TRANSFER') txType = dst.user_id === user.user_id ? 'TRANSFER_INTERNAL' : 'TRANSFER_EXTERNAL';
    const txId = crypto.randomUUID();
    const createdAt = nowIso();
    insertTx.run(txId, src?.account_id ?? null, dst?.account_id ?? null, p.amount, txType,
      'COMPLETED', null, p.requestId, user.user_id, createdAt);
    // Audit row in the same transaction (like the M2 outbox): both or neither.
    audit({ req: p.req, actor: user.user_id, type: txType, accountId: (src ?? dst).account_id,
      txId, amount: p.amount });

    const own = [src, dst].filter((a) => a && a.user_id === user.user_id);
    return {
      transactionId: txId,
      type: txType,
      from: src ? src.account_number : null,
      to: dst ? dst.account_number : null,
      amount: dollars(p.amount),
      status: 'COMPLETED',
      createdAt,
      balancesAfter: own.map((a) => ({
        accountId: a.account_id,
        accountNumber: a.account_number,
        balance: dollars(getAccount.get(a.account_id).balance),
      })),
    };
  });

  // After a rollback, a separate small transaction records the FAILED attempt.
  const recordFailure = db.transaction((p, ctx, err) => {
    let txId = null;
    const exists = db.prepare('SELECT 1 FROM transactions WHERE request_id = ?').get(p.requestId);
    if ((ctx.src || ctx.dst) && !exists) {
      txId = crypto.randomUUID();
      const txType = p.kind === 'TRANSFER'
        ? (ctx.dst && ctx.dst.user_id !== p.userId ? 'TRANSFER_EXTERNAL' : 'TRANSFER_INTERNAL')
        : p.kind;
      insertTx.run(txId, ctx.src?.account_id ?? null, ctx.dst?.account_id ?? null, p.amount, txType,
        'FAILED', err.code, p.requestId, p.userId, nowIso());
    }
    audit({ req: p.req, actor: p.userId, type: `${p.kind}_FAILED`,
      accountId: (ctx.src ?? ctx.dst)?.account_id ?? null, txId, amount: p.amount,
      result: 'FAILURE', details: err.code });
  });

  function moveMoney(req, p) {
    const requestId = req.get('Idempotency-Key');
    if (!requestId || !UUID_RE.test(requestId)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'Idempotency-Key header (UUID) is required.');
    }
    const amount = rules.toCents(req.body?.amount);
    if (amount === null) {
      throw new ApiError(400, 'ERR_INVALID_AMOUNT', 'Amount must be a positive value with at most 2 decimals.');
    }
    const params = { ...p, req, requestId: requestId.toLowerCase(), amount, userId: req.user.user_id };
    const ctx = {};
    try {
      return runMovement.immediate(params, ctx);
    } catch (err) {
      if (err instanceof ApiError && err.code !== 'ERR_DUPLICATE_REQUEST') recordFailure(params, ctx, err);
      throw err;
    }
  }

  // ---- Routes --------------------------------------------------------------

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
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
    if (!STRONG_PASSWORD_RE.test(password)) {
      throw new ApiError(400, 'ERR_WEAK_PASSWORD',
        'Password needs 8+ characters with upper and lower case, a digit and a symbol.');
    }
    const normEmail = email.trim().toLowerCase();
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(normEmail)) {
      throw new ApiError(409, 'ERR_EMAIL_TAKEN', 'An account with this email already exists.');
    }
    if (db.prepare('SELECT 1 FROM users WHERE phone = ?').get(phone)) {
      throw new ApiError(409, 'ERR_PHONE_TAKEN', 'An account with this phone number already exists.');
    }
    const hash = await bcrypt.hash(password, BCRYPT_COST);
    const userId = crypto.randomUUID();
    const secretBytes = mfaMethod === 'TOTP' ? crypto.randomBytes(20) : null;

    db.transaction(() => {
      db.prepare(`INSERT INTO users (user_id, full_name, email, phone, password_hash, role)
        VALUES (?, ?, ?, ?, ?, 'CUSTOMER')`).run(userId, fullName.trim(), normEmail, phone, hash);
      // Prototype only: production encrypts the TOTP secret with AES-256.
      db.prepare(`INSERT INTO mfa_factors (factor_id, user_id, method, secret_enc, is_verified)
        VALUES (?, ?, ?, ?, 0)`).run(crypto.randomUUID(), userId, mfaMethod, secretBytes);
      let number;
      do {
        number = String(crypto.randomInt(1000000000, 10000000000));
      } while (getAccountByNumber.get(number));
      const overdraft = rules.toCents(param('OVERDRAFT_LIMIT_DEFAULT')) ?? 0;
      db.prepare(`INSERT INTO accounts (account_id, account_number, user_id, account_type, balance,
        overdraft_limit) VALUES (?, ?, ?, 'CURRENT', 0, ?)`).run(crypto.randomUUID(), number, userId, overdraft);
      audit({ req, actor: userId, type: 'USER_REGISTERED' });
    })();

    const otpauthUri = secretBytes
      ? `otpauth://totp/DeltaBank:${encodeURIComponent(normEmail)}?secret=${base32(secretBytes)}&issuer=DeltaBank`
      : null;
    res.status(201).json({
      userId,
      mfaSetup: { method: mfaMethod, otpauthUri },
      mfaToken: signStage({ user_id: userId }, 'enroll'),
    });
  });

  api.post('/auth/mfa/enroll/verify', (req, res) => {
    const { mfaToken, code } = req.body ?? {};
    const claims = readStageToken(mfaToken, 'enroll');
    const user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(claims.sub);
    if (!user) throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
    if (String(code) !== MFA_TEST_CODE) {
      audit({ req, actor: user.user_id, type: 'MFA_ENROLL_FAILED', result: 'FAILURE' });
      throw new ApiError(401, 'ERR_INVALID_MFA', 'The verification code is not correct.');
    }
    db.prepare('UPDATE mfa_factors SET is_verified = 1 WHERE user_id = ?').run(user.user_id);
    revokedTokenIds.add(claims.jti);
    audit({ req, actor: user.user_id, type: 'MFA_ENROLLED' });
    res.json(sessionResponse(user));
  });

  api.post('/auth/login', async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string') {
      throw new ApiError(400, 'ERR_VALIDATION', 'Email and password are required.');
    }
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
    if (!user) {
      await bcrypt.compare(password, dummyHash); // same timing as a real user
      audit({ req, type: 'LOGIN_FAILED', result: 'FAILURE', details: 'unknown email' });
      throw new ApiError(401, 'ERR_INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    if (user.locked_until && user.locked_until > nowIso()) {
      audit({ req, actor: user.user_id, type: 'LOGIN_BLOCKED', result: 'FAILURE' });
      throw new ApiError(403, 'ERR_ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
    }
    if (!(await bcrypt.compare(password, user.password_hash))) {
      const failed = user.failed_login_count + 1;
      if (failed >= Number(param('MAX_FAILED_LOGINS'))) {
        const until = new Date(Date.now() + Number(param('LOCKOUT_MINUTES')) * 60000).toISOString();
        db.prepare(`UPDATE users SET failed_login_count = 0, locked_until = ?,
          status = CASE status WHEN 'ACTIVE' THEN 'LOCKED' ELSE status END WHERE user_id = ?`)
          .run(until, user.user_id);
        audit({ req, actor: user.user_id, type: 'ACCOUNT_LOCKED', result: 'FAILURE' });
        throw new ApiError(403, 'ERR_ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
      }
      db.prepare('UPDATE users SET failed_login_count = ? WHERE user_id = ?').run(failed, user.user_id);
      audit({ req, actor: user.user_id, type: 'LOGIN_FAILED', result: 'FAILURE' });
      throw new ApiError(401, 'ERR_INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    db.prepare(`UPDATE users SET failed_login_count = 0, locked_until = NULL,
      status = CASE status WHEN 'LOCKED' THEN 'ACTIVE' ELSE status END WHERE user_id = ?`).run(user.user_id);
    res.json({ mfaRequired: true, mfaToken: signStage(user, 'mfa') });
  });

  api.post('/auth/mfa/verify', (req, res) => {
    const { mfaToken, code } = req.body ?? {};
    const claims = readStageToken(mfaToken, 'mfa');
    const user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(claims.sub);
    if (!user) throw new ApiError(401, 'ERR_INVALID_MFA', 'Invalid or expired verification token.');
    if (String(code) !== MFA_TEST_CODE) {
      audit({ req, actor: user.user_id, type: 'MFA_FAILED', result: 'FAILURE' });
      const wrong = (wrongMfaCodes.get(claims.jti) ?? 0) + 1;
      wrongMfaCodes.set(claims.jti, wrong);
      if (wrong >= MFA_MAX_ATTEMPTS) {
        wrongMfaCodes.delete(claims.jti);
        revokedTokenIds.add(claims.jti); // contract 5.5: start again from the login
        throw new ApiError(401, 'ERR_INVALID_MFA', 'Too many wrong codes. Please log in again.');
      }
      throw new ApiError(401, 'ERR_INVALID_MFA', 'The verification code is not correct.');
    }
    wrongMfaCodes.delete(claims.jti);
    revokedTokenIds.add(claims.jti); // the MFA token works once
    audit({ req, actor: user.user_id, type: user.role === 'ADMIN' ? 'ADMIN_LOGIN' : 'LOGIN_SUCCESS' });
    res.json(sessionResponse(user));
  });

  api.post('/auth/logout', auth, (req, res) => {
    revokedTokenIds.add(req.claims.jti);
    audit({ req, actor: req.user.user_id, type: 'LOGOUT' });
    res.removeHeader('X-Access-Token');
    res.status(204).end();
  });

  api.get('/accounts/me', auth, requireRole('CUSTOMER'), (req, res) => {
    const minCents = savingsMinCents();
    const accounts = db.prepare(`SELECT * FROM accounts WHERE user_id = ? AND status <> 'CLOSED'
      ORDER BY account_type, account_number`).all(req.user.user_id);
    audit({ req, actor: req.user.user_id, type: 'BALANCE_INQUIRY' });
    res.json(accounts.map((a) => accountView(a, minCents)));
  });

  // Body: { fromAccountId, toAccountId | toAccountNumber, amount, description? }
  // toAccountId = internal (own accounts), toAccountNumber = external (CR-1).
  api.post('/transfers', auth, requireRole('CUSTOMER'), (req, res) => {
    const { fromAccountId, toAccountId, toAccountNumber, description } = req.body ?? {};
    if (typeof fromAccountId !== 'string' || (toAccountId === undefined && toAccountNumber === undefined)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'fromAccountId and toAccountId or toAccountNumber are required.');
    }
    if (description !== undefined && (typeof description !== 'string' || description.length > 140)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'description must be text of at most 140 characters.');
    }
    const receipt = moveMoney(req, {
      kind: 'TRANSFER', sourceId: fromAccountId,
      targetId: toAccountId, targetNumber: toAccountId === undefined ? toAccountNumber : undefined,
    });
    // Shown on the receipt only; the ledger table has no description column.
    res.status(201).json(description ? { ...receipt, description } : receipt);
  });

  // M2 endpoints kept: { accountId, amount }
  api.post('/transactions/deposit', auth, requireRole('CUSTOMER'), (req, res) => {
    const { accountId } = req.body ?? {};
    if (typeof accountId !== 'string') throw new ApiError(400, 'ERR_VALIDATION', 'accountId is required.');
    res.status(201).json(moveMoney(req, { kind: 'DEPOSIT', targetId: accountId, ownTargetOnly: true }));
  });

  api.post('/transactions/withdraw', auth, requireRole('CUSTOMER'), (req, res) => {
    const { accountId } = req.body ?? {};
    if (typeof accountId !== 'string') throw new ApiError(400, 'ERR_VALIDATION', 'accountId is required.');
    res.status(201).json(moveMoney(req, { kind: 'WITHDRAWAL', sourceId: accountId }));
  });

  api.get('/transactions/history', auth, requireRole('CUSTOMER'), (req, res) => {
    const { accountId, type } = req.query;
    const { page, size } = pageParams(req.query);
    const from = dateParam(req.query.from, 'from');
    const to = dateParam(req.query.to, 'to');
    if (type !== undefined && !TX_TYPES.includes(type)) {
      throw new ApiError(400, 'ERR_VALIDATION', `type must be one of ${TX_TYPES.join(', ')}.`);
    }
    const ownIds = db.prepare('SELECT account_id FROM accounts WHERE user_id = ?')
      .all(req.user.user_id).map((a) => a.account_id);
    let ids = ownIds;
    if (accountId !== undefined) {
      if (!ownIds.includes(accountId)) throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Account not found.');
      ids = [accountId];
    }
    if (ids.length === 0) return res.json({ items: [], page, size, total: 0 });

    const marks = ids.map(() => '?').join(',');
    const where = [`(t.source_account_id IN (${marks}) OR t.target_account_id IN (${marks}))`];
    const args = [...ids, ...ids];
    if (type) { where.push('t.tx_type = ?'); args.push(type); }
    if (from) { where.push('t.created_at >= ?'); args.push(from); }
    if (to) { where.push('t.created_at <= ?'); args.push(to); }
    const sqlWhere = where.join(' AND ');
    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM transactions t WHERE ${sqlWhere}`).get(...args);
    const rows = db.prepare(`SELECT t.*, s.account_number AS src_number, s.user_id AS src_user,
        d.account_number AS dst_number, d.user_id AS dst_user
      FROM transactions t
      LEFT JOIN accounts s ON s.account_id = t.source_account_id
      LEFT JOIN accounts d ON d.account_id = t.target_account_id
      WHERE ${sqlWhere} ORDER BY t.created_at DESC, t.transaction_id LIMIT ? OFFSET ?`)
      .all(...args, size, page * size);
    const me = req.user.user_id;
    res.json({
      items: rows.map((t) => ({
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

  api.get('/admin/users', auth, requireRole('ADMIN'), (req, res) => {
    const q = `%${String(req.query.query ?? '').trim().toLowerCase()}%`;
    const users = db.prepare(`SELECT * FROM users WHERE lower(full_name) LIKE ? OR email LIKE ?
      ORDER BY full_name LIMIT 100`).all(q, q);
    res.json({
      items: users.map((u) => ({ ...publicUser(u), email: u.email, phone: u.phone, createdAt: u.created_at })),
    });
  });

  api.patch('/admin/users/:userId/status', auth, requireRole('ADMIN'), (req, res) => {
    const { status, reason = null } = req.body ?? {};
    if (!['FROZEN', 'ACTIVE'].includes(status) || (reason !== null && typeof reason !== 'string')
      || (reason && reason.length > 200)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'status must be FROZEN or ACTIVE; reason max 200 characters.');
    }
    const target = db.prepare('SELECT * FROM users WHERE user_id = ?').get(req.params.userId);
    if (!target) throw new ApiError(404, 'ERR_USER_NOT_FOUND', 'User not found.');
    if (target.role !== 'CUSTOMER') throw new ApiError(400, 'ERR_VALIDATION', 'Only customers can be frozen.');
    if (target.status === status) {
      throw new ApiError(409, 'ERR_ALREADY_IN_STATE', `User is already ${status}.`);
    }
    db.transaction(() => {
      db.prepare('UPDATE users SET status = ? WHERE user_id = ?').run(status, target.user_id);
      audit({ req, actor: req.user.user_id, type: status === 'FROZEN' ? 'USER_FROZEN' : 'USER_UNFROZEN',
        details: `user=${target.user_id}${reason ? `; reason=${reason}` : ''}` });
    })();
    res.json(publicUser({ ...target, status }));
  });

  // Read only: there is no endpoint that edits or deletes audit rows, and the
  // table triggers reject UPDATE/DELETE anyway.
  api.get('/admin/audit-logs', auth, requireRole('ADMIN', 'AUDITOR'), (req, res) => {
    const { page, size } = pageParams(req.query);
    const from = dateParam(req.query.from, 'from');
    const to = dateParam(req.query.to, 'to');
    const where = ['1 = 1'];
    const args = [];
    if (from) { where.push('occurred_at >= ?'); args.push(from); }
    if (to) { where.push('occurred_at <= ?'); args.push(to); }
    if (req.query.transactionId) { // the full ID or its first characters (wireframe W14)
      const prefix = String(req.query.transactionId).toLowerCase();
      where.push('substr(transaction_id, 1, ?) = ?');
      args.push(prefix.length, prefix);
    }
    for (const [key, column] of [['eventType', 'event_type'], ['accountId', 'account_id']]) {
      if (req.query[key]) { where.push(`${column} = ?`); args.push(String(req.query[key])); }
    }
    const sqlWhere = where.join(' AND ');
    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM audit_logs WHERE ${sqlWhere}`).get(...args);
    const rows = db.prepare(`SELECT * FROM audit_logs WHERE ${sqlWhere}
      ORDER BY occurred_at DESC, log_id DESC LIMIT ? OFFSET ?`).all(...args, size, page * size);
    res.json({
      items: rows.map((r) => ({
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

  api.get('/admin/parameters', auth, requireRole('ADMIN'), (req, res) => {
    res.json(db.prepare('SELECT * FROM system_parameters ORDER BY param_key').all().map(paramView));
  });

  api.get('/admin/parameters/:key', auth, requireRole('ADMIN'), (req, res) => {
    const p = db.prepare('SELECT * FROM system_parameters WHERE param_key = ?').get(req.params.key);
    if (!p) throw new ApiError(404, 'ERR_PARAMETER_NOT_FOUND', 'Parameter not found.');
    res.json(paramView(p));
  });

  api.put('/admin/parameters/:key', auth, requireRole('ADMIN'), (req, res) => {
    const rule = PARAM_RULES[req.params.key];
    const old = db.prepare('SELECT * FROM system_parameters WHERE param_key = ?').get(req.params.key);
    if (!rule || !old) throw new ApiError(404, 'ERR_PARAMETER_NOT_FOUND', 'Parameter not found.');
    const raw = req.body?.value;
    const value = Number(raw);
    if ((typeof raw !== 'number' && typeof raw !== 'string') || String(raw).trim() === ''
      || !Number.isFinite(value) || value < rule.min || value > rule.max
      || (rule.integer && !Number.isInteger(value))) {
      throw new ApiError(400, 'ERR_VALIDATION', `value must be between ${rule.min} and ${rule.max}.`);
    }
    const text = String(raw).trim();
    db.transaction(() => {
      db.prepare(`UPDATE system_parameters SET param_value = ?, updated_by = ?, updated_at = ?
        WHERE param_key = ?`).run(text, req.user.user_id, nowIso(), old.param_key);
      audit({ req, actor: req.user.user_id, type: 'PARAMETER_CHANGED',
        details: `${old.param_key}: ${old.param_value} -> ${text}` });
    })();
    res.json(paramView(db.prepare('SELECT * FROM system_parameters WHERE param_key = ?').get(old.param_key)));
  });

  api.use(() => {
    throw new ApiError(404, 'ERR_NOT_FOUND', 'Endpoint not found.');
  });

  app.use('/api/v1', api);

  // Every error uses the contract body: { error: { code, message, requestId } }
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let e = err;
    if (err.type === 'entity.parse.failed') e = new ApiError(400, 'ERR_VALIDATION', 'Malformed JSON body.');
    else if (err.code === 'SQLITE_BUSY') {
      e = new ApiError(503, 'ERR_SERVICE_UNAVAILABLE', 'The system is busy. Please try again.');
    } else if (!(err instanceof ApiError)) {
      console.error(err);
      e = new ApiError(500, 'ERR_INTERNAL', 'Something went wrong. Please try again.');
    }
    res.status(e.status).json({ error: { code: e.code, message: e.message, requestId: req.requestId } });
  });

  return { app, db };
}

module.exports = { createApp, ApiError };
