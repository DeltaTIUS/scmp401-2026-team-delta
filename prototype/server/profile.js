'use strict';

// My card and Settings: the customer's virtual card, name change and password change.

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

const MAX_WRONG = 3; // wrong passwords or codes on the settings page before this login ends

// Last digit of a card number (Luhn), so typing mistakes can be noticed.
function luhnDigit(digits) {
  let sum = 0;
  [...digits].reverse().forEach((d, i) => {
    const n = Number(d) * (i % 2 === 0 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  });
  return String((10 - (sum % 10)) % 10);
}

// The card is worked out from the account and a server key, so the number and the CVC
// are never stored in the database. 9999 is not used by any real card company.
function cardFor(account, holder, secret) {
  const hash = crypto.createHmac('sha256', secret).update(`card:${account.account_id}`).digest();
  const body = `9999${String(hash.readBigUInt64BE(0) % 100000000000n).padStart(11, '0')}`;
  const opened = new Date(account.created_at);
  return {
    holder,
    number: body + luhnDigit(body),
    expires: `${String(opened.getUTCMonth() + 1).padStart(2, '0')}/${String((opened.getUTCFullYear() + 4) % 100).padStart(2, '0')}`,
    cvc: String(hash.readUInt32BE(8) % 1000).padStart(3, '0'),
    accountNumber: account.account_number,
  };
}

// Letters of any language, with spaces and . ' ’ - inside. Used by sign-up and Settings.
const isValidName = (v) => typeof v === 'string' && v.trim().length >= 2 && v.length <= 100
  && /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*$/u.test(v.trim());

function registerProfileRoutes(api, {
  db, auth, requireRole, audit, rateLimit, codeIsValid, useCode, endSession, renewSession, ApiError, secret, passwordRule, bcryptCost,
}) {
  const profile = (u) => ({ fullName: u.full_name, email: u.email, phone: u.phone, role: u.role });

  api.get('/me', auth, (req, res) => { res.json(profile(req.user)); });

  api.patch('/me', auth, async (req, res) => {
    const name = typeof req.body?.fullName === 'string' ? req.body.fullName.trim().replace(/\s+/g, ' ') : '';
    if (!isValidName(name)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'Enter a name of 2 to 100 letters.');
    }
    await db.withTx(async (c) => {
      await c.query('UPDATE auth.users SET full_name = $1 WHERE user_id = $2', [name, req.user.user_id]);
      await audit(c, { req, actor: req.user.user_id, type: 'NAME_CHANGED' });
    });
    res.json(profile({ ...req.user, full_name: name }));
  });

  // Needs the current password and a fresh authenticator code, so an open laptop is not enough.
  api.post('/me/password', auth, async (req, res) => {
    await rateLimit(req, 'mfa');
    const { currentPassword, newPassword, code } = req.body ?? {};
    if ([currentPassword, newPassword, code].some((v) => typeof v !== 'string')) {
      throw new ApiError(400, 'ERR_VALIDATION', 'Current password, new password and code are required.');
    }
    if (!passwordRule.test(newPassword)) {
      throw new ApiError(400, 'ERR_WEAK_PASSWORD',
        'Password needs 8+ characters with upper and lower case, a digit and a symbol.');
    }
    const { user_id: userId, password_hash: hash } = req.user;
    const passwordOk = await bcrypt.compare(currentPassword, hash);
    const codeId = await codeIsValid(userId, code);
    if (!passwordOk || !codeId) {
      await audit(db, { req, actor: userId, type: 'PASSWORD_CHANGE_FAILED', result: 'FAILURE' });
      const { rows } = await db.query(`INSERT INTO auth.mfa_attempts (token_id, wrong_codes, expires_at)
        VALUES ($1, 1, now() + interval '1 day') ON CONFLICT (token_id)
        DO UPDATE SET wrong_codes = auth.mfa_attempts.wrong_codes + 1 RETURNING wrong_codes`, [req.claims.sid]);
      if (rows[0].wrong_codes >= MAX_WRONG) {
        await endSession(req, res);
        throw new ApiError(401, 'ERR_SESSION_EXPIRED', 'Too many wrong tries. Please log in again.');
      }
      // One message for both, so it does not tell which of the two was right.
      const left = MAX_WRONG - rows[0].wrong_codes;
      throw new ApiError(400, 'ERR_WRONG_DETAILS',
        `The current password or the code is not correct. You have ${left} ${left === 1 ? 'try' : 'tries'} left.`);
    }
    if (newPassword === currentPassword) {
      throw new ApiError(400, 'ERR_VALIDATION', 'Choose a password that is different from the current one.');
    }
    await useCode(codeId, 400);
    const newHash = await bcrypt.hash(newPassword, bcryptCost);
    await db.withTx(async (c) => {
      await c.query('UPDATE auth.users SET password_hash = $1 WHERE user_id = $2', [newHash, userId]);
      await c.query('DELETE FROM auth.mfa_attempts WHERE token_id = $1', [req.claims.sid]); // the count starts again
      await audit(c, { req, actor: userId, type: 'PASSWORD_CHANGED' });
    });
    await renewSession(req, res);
    res.status(204).end();
  });

  api.get('/me/card', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { rows } = await db.query(`SELECT account_id, account_number, created_at FROM account.accounts
      WHERE user_id = $1 AND account_type = 'CURRENT' AND status <> 'CLOSED' ORDER BY created_at LIMIT 1`, [req.user.user_id]);
    if (!rows.length) throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Current account not found.');
    await audit(db, { req, actor: req.user.user_id, type: 'CARD_VIEWED', accountId: rows[0].account_id });
    res.json(cardFor(rows[0], req.user.full_name, secret));
  });
}

module.exports = { registerProfileRoutes, isValidName, cardFor, luhnDigit };
