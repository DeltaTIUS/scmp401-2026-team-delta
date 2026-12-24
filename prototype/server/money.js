'use strict';

// Money routes on PostgreSQL: transfer, deposit, withdraw and open Savings.
//
// Every request is one database transaction (db.withTx):
//   BEGIN -> idempotency check -> SELECT ... FOR UPDATE in account_id order
//   -> frozen checks -> money rule -> UPDATE balances -> INSERT ledger row
//   -> audit row -> COMMIT.
// Any error rolls the whole thing back. Then a second, small transaction
// records the FAILED attempt, so failed transfers still show in the ledger
// and the audit log (same flow as docs/database/sql/transfer.sql).
//
// All money is whole cents in JavaScript. Balances are read as ::text and
// converted to cents exactly, so this works with or without a pg type parser
// for NUMERIC. audit() gets amounts in cents.

const crypto = require('node:crypto');
const rules = require('./rules');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_NUMBER_RE = /^[0-9]{10}$/;

// '1200.00' or 1200 or '-35.5' -> cents (integer)
const usd = (cents) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

function centsFromDb(value) {
  const text = String(value).trim();
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw new Error(`Not a money value: ${text}`);
  const cents = Number(m[2]) * 100 + Number((m[3] || '').padEnd(2, '0'));
  return m[1] ? -cents : cents;
}

// cents -> '1200.00' (text for a DECIMAL(15,2) parameter)
function centsToDb(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

const dollars = (cents) => cents / 100;
const iso = (d) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

// Row from account.accounts with balance and overdraft as cents.
function accountFromRow(row) {
  return { ...row, balance: centsFromDb(row.balance), overdraft_limit: centsFromDb(row.overdraft_limit) };
}

// param(key, client) must run its query on the given client.
function registerMoneyRoutes(api, { db, auth, requireRole, audit, param, ApiError }) {
  // Always read inside the open transaction, on its own connection. Asking the
  // pool for a second connection while this one is held can hang every
  // request once all connections are busy.
  const savingsMinCents = async (client) => rules.toCents(await param('SAVINGS_MIN_BALANCE', client));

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

  function readIdempotencyKey(req) {
    const key = req.get('Idempotency-Key');
    if (!key || !UUID_RE.test(key)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'Idempotency-Key header (UUID) is required.');
    }
    return key.toLowerCase();
  }

  function readAmount(req) {
    const amount = rules.toCents(req.body?.amount);
    if (amount === null) {
      throw new ApiError(400, 'ERR_INVALID_AMOUNT', 'Amount must be a positive value with at most 2 decimals.');
    }
    return amount;
  }

  async function assertNewRequest(client, requestId) {
    const { rows } = await client.query('SELECT 1 FROM ledger.transactions WHERE request_id = $1', [requestId]);
    if (rows.length) throw new ApiError(409, 'ERR_DUPLICATE_REQUEST', 'This request was already processed.');
  }

  // Locks the given accounts in account_id order (so two opposite transfers
  // can never deadlock) and returns them by id, with cents.
  async function lockAccounts(client, ids) {
    const { rows } = await client.query(
      `SELECT account_id, account_number, user_id, account_type, currency, status,
         balance::text AS balance, overdraft_limit::text AS overdraft_limit
       FROM account.accounts WHERE account_id = ANY($1::uuid[])
       ORDER BY account_id FOR UPDATE`, [ids]);
    return new Map(rows.map((r) => [r.account_id, accountFromRow(r)]));
  }

  async function addToBalance(client, accountId, cents) {
    await client.query('UPDATE account.accounts SET balance = balance + $1::numeric WHERE account_id = $2',
      [centsToDb(cents), accountId]);
  }

  async function insertLedger(client, t) {
    const { rows } = await client.query(
      `INSERT INTO ledger.transactions (source_account_id, target_account_id, amount, tx_type,
         status, failure_code, request_id, initiated_by)
       VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, $8)
       RETURNING transaction_id, created_at`,
      [t.sourceId ?? null, t.targetId ?? null, centsToDb(t.amount), t.type, t.status,
        t.failureCode ?? null, t.requestId, t.userId]);
    return rows[0];
  }

  // PostgreSQL errors that can still reach us, mapped to API errors.
  function mapDbError(err) {
    if (err instanceof ApiError) return err;
    if (err.code === '23505' && /request/.test(err.constraint || '')) {
      return new ApiError(409, 'ERR_DUPLICATE_REQUEST', 'This request was already processed.');
    }
    // CHECK constraint = last safety net if a code check was ever wrong.
    if (err.code === '23514') {
      return new ApiError(400, 'ERR_INSUFFICIENT_FUNDS', 'Amount exceeds your balance plus overdraft limit.');
    }
    if (err.code === '55P03' || err.code === '40P01') { // lock_timeout, deadlock
      return new ApiError(503, 'ERR_SERVICE_UNAVAILABLE', 'The bank is busy. Please try again.');
    }
    return err;
  }

  // Runs after the row lock, so two withdrawals at once cannot both use the same room.
  async function checkDailyLimit(client, accountId, amount) {
    const { rows } = await client.query(
      `SELECT COALESCE(SUM(amount), 0)::text AS taken FROM ledger.transactions
       WHERE source_account_id = $1 AND tx_type = 'WITHDRAWAL' AND status = 'COMPLETED'
         AND created_at > now() - interval '24 hours'`, [accountId]);
    const left = Math.max(0, rules.DAILY_WITHDRAWAL_CENTS - centsFromDb(rows[0].taken));
    if (amount > left) {
      throw new ApiError(400, 'ERR_LIMIT_EXCEEDED',
        `You can withdraw ${usd(rules.DAILY_WITHDRAWAL_CENTS)} from one account in 24 hours. You have ${usd(left)} left.`);
    }
  }

  // Runs one money movement. p = { req, kind, sourceId?, targetId?, targetNumber?, ownTargetOnly? }
  async function moveMoney(p) {
    const requestId = readIdempotencyKey(p.req);
    const amount = readAmount(p.req);
    const user = p.req.user;
    const ctx = { src: null, dst: null };

    try {
      return await db.withTx(async (client) => {
        await client.query("SET LOCAL lock_timeout = '3s'");
        await assertNewRequest(client, requestId);

        // 1. Find the accounts (no lock yet), so we know which rows to lock.
        let srcId = null;
        if (p.sourceId !== undefined) {
          if (typeof p.sourceId !== 'string' || !UUID_RE.test(p.sourceId)) {
            throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Source account not found.');
          }
          srcId = p.sourceId.toLowerCase();
        }
        let dstId = null;
        if (p.targetId !== undefined || p.targetNumber !== undefined) {
          let rows = [];
          if (typeof p.targetId === 'string' && UUID_RE.test(p.targetId)) {
            ({ rows } = await client.query('SELECT account_id FROM account.accounts WHERE account_id = $1',
              [p.targetId]));
          } else if (typeof p.targetNumber === 'string' && ACCOUNT_NUMBER_RE.test(p.targetNumber)) {
            ({ rows } = await client.query('SELECT account_id FROM account.accounts WHERE account_number = $1',
              [p.targetNumber]));
          }
          if (!rows.length) throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Target account not found.');
          dstId = rows[0].account_id;
        }
        if (srcId && dstId && srcId === dstId) {
          throw new ApiError(400, 'ERR_SAME_ACCOUNT', 'Source and target must be different accounts.');
        }

        // 2. Lock both rows in account_id order. A second transfer on the same
        //    accounts waits here until we COMMIT, then reads the new balances.
        const locked = await lockAccounts(client, [srcId, dstId].filter(Boolean));
        const src = srcId ? locked.get(srcId) : null;
        const dst = dstId ? locked.get(dstId) : null;
        if (srcId && (!src || src.user_id !== user.user_id || src.status === 'CLOSED')) {
          throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Source account not found.');
        }
        if (dstId && (!dst || dst.status === 'CLOSED' || (p.ownTargetOnly && dst.user_id !== user.user_id))) {
          throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Target account not found.');
        }
        ctx.src = src;
        ctx.dst = dst;

        // 3. Frozen checks: the customer, both accounts, and the recipient's owner.
        const ownerIds = [...new Set([user.user_id, dst?.user_id].filter(Boolean))];
        const { rows: owners } = await client.query(
          'SELECT user_id, status FROM auth.users WHERE user_id = ANY($1::uuid[])', [ownerIds]);
        const status = new Map(owners.map((o) => [o.user_id, o.status]));
        if (status.get(user.user_id) === 'FROZEN' || src?.status === 'FROZEN') {
          throw new ApiError(403, 'ERR_ACCOUNT_FROZEN', 'This account is frozen. Please contact the bank.');
        }
        if (dst && (dst.status === 'FROZEN' || status.get(dst.user_id) === 'FROZEN')) {
          throw new ApiError(403, 'ERR_ACCOUNT_FROZEN', 'The recipient account cannot receive money right now.');
        }

        // 4. The money rule of the source account type, on the locked balance.
        if (src) {
          const err = rules.checkDebit(src, amount, await savingsMinCents(client));
          if (err) throw new ApiError(400, err.code, err.message);
          if (p.kind === 'WITHDRAWAL') await checkDailyLimit(client, src.account_id, amount);
          // The page already told the customer "not enough money" and only wants the refusal saved.
          // If the balance grew meanwhile, nothing may move without a new confirmation.
          if (p.req.body?.onlyRefusal === true) {
            throw new ApiError(409, 'ERR_BALANCE_CHANGED', 'Your balance has just changed. Please review the amount again.');
          }
          await addToBalance(client, src.account_id, -amount);
        }
        if (dst) await addToBalance(client, dst.account_id, amount);

        let type = p.kind;
        if (p.kind === 'TRANSFER') type = dst?.user_id === user.user_id ? 'TRANSFER_INTERNAL' : 'TRANSFER_EXTERNAL';
        const tx = await insertLedger(client, {
          sourceId: src?.account_id, targetId: dst?.account_id, amount, type,
          status: 'COMPLETED', requestId, userId: user.user_id,
        });
        // Audit row in the same transaction: both are saved or neither.
        await audit(client, { req: p.req, actor: user.user_id, type, accountId: (src ?? dst).account_id,
          txId: tx.transaction_id, amount, result: 'SUCCESS',
          details: p.otherBank ? `BANK:${p.otherBank.bank}:${p.otherBank.accountNumber}` : null });

        // Receipt: balances after, only for the caller's own accounts.
        const ownIds = [src, dst].filter((a) => a && a.user_id === user.user_id).map((a) => a.account_id);
        const { rows: after } = await client.query(
          `SELECT account_id, account_number, balance::text AS balance FROM account.accounts
           WHERE account_id = ANY($1::uuid[])`, [ownIds]);
        const byId = new Map(after.map((a) => [a.account_id, a]));
        return {
          transactionId: tx.transaction_id,
          type,
          from: src ? src.account_number : null,
          to: dst ? dst.account_number : p.otherBank?.accountNumber ?? null,
          ...(p.otherBank && { toBank: p.otherBank.bank }),
          amount: dollars(amount),
          status: 'COMPLETED',
          createdAt: iso(tx.created_at),
          balancesAfter: ownIds.map((id) => ({
            accountId: id,
            accountNumber: byId.get(id).account_number,
            balance: dollars(centsFromDb(byId.get(id).balance)),
          })),
        };
      });
    } catch (raw) {
      const err = mapDbError(raw);
      if (err instanceof ApiError && !['ERR_DUPLICATE_REQUEST', 'ERR_BALANCE_CHANGED'].includes(err.code)) {
        await recordFailure({ req: p.req, kind: p.kind, otherBank: p.otherBank, requestId, amount, userId: user.user_id }, ctx, err);
      }
      throw err;
    }
  }

  // After the rollback: a separate small transaction records the FAILED
  // attempt (ledger row if we know the accounts, always an audit row).
  async function recordFailure(p, ctx, err) {
    try {
      await db.withTx(async (client) => {
        let txId = null;
        const { rows } = await client.query('SELECT 1 FROM ledger.transactions WHERE request_id = $1',
          [p.requestId]);
        if ((ctx.src || ctx.dst) && !rows.length) {
          let type = p.kind;
          if (p.kind === 'TRANSFER') {
            type = p.otherBank || (ctx.dst && ctx.dst.user_id !== p.userId) ? 'TRANSFER_EXTERNAL' : 'TRANSFER_INTERNAL';
          }
          const tx = await insertLedger(client, {
            sourceId: ctx.src?.account_id, targetId: ctx.dst?.account_id, amount: p.amount, type,
            status: 'FAILED', failureCode: err.code, requestId: p.requestId, userId: p.userId,
          });
          txId = tx.transaction_id;
        }
        await audit(client, { req: p.req, actor: p.userId, type: `${p.kind}_FAILED`,
          accountId: (ctx.src ?? ctx.dst)?.account_id ?? null, txId, amount: p.amount,
          result: 'FAILURE',
          details: p.otherBank ? `BANK:${p.otherBank.bank}:${p.otherBank.accountNumber}:${err.code}` : err.code });
      });
    } catch (e) {
      // Never hide the real error from the customer because logging failed.
      console.error('Could not record the failed attempt:', e.message);
    }
  }

  // ---- Routes ---------------------------------------------------------------

  // Body: { fromAccountId, toAccountId | toAccountNumber, amount, description? }
  // toAccountId = internal (own accounts), toAccountNumber = external (CR-1).
  api.post('/transfers', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { fromAccountId, toAccountId, toAccountNumber, toBank, description } = req.body ?? {};
    if (typeof fromAccountId !== 'string' || (toAccountId === undefined && toAccountNumber === undefined)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'fromAccountId and toAccountId or toAccountNumber are required.');
    }
    if (description !== undefined && (typeof description !== 'string' || description.length > 140)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'description must be text of at most 140 characters.');
    }
    // Another bank (demo): the money leaves our customer's account under the same rules.
    // No real bank is contacted. The bank and account are kept in the audit row.
    let otherBank = null;
    if (toBank !== undefined) {
      const accountNumber = typeof toAccountNumber === 'string' ? toAccountNumber.replace(/\s/g, '').toUpperCase() : '';
      if (toAccountId !== undefined || !rules.OTHER_BANKS.includes(toBank) || !rules.OTHER_BANK_ACCOUNT_RE.test(accountNumber)) {
        throw new ApiError(400, 'ERR_VALIDATION', 'Choose a bank and enter an account number of 8 to 34 letters and digits.');
      }
      otherBank = { bank: toBank, accountNumber };
    }
    const receipt = await moveMoney(otherBank ? { req, kind: 'TRANSFER', sourceId: fromAccountId, otherBank } : {
      req, kind: 'TRANSFER', sourceId: fromAccountId,
      targetId: toAccountId, targetNumber: toAccountId === undefined ? toAccountNumber : undefined,
    });
    // Shown on the receipt only; the ledger table has no description column.
    res.status(201).json(description ? { ...receipt, description } : receipt);
  });

  // M2 endpoints kept: { accountId, amount }
  api.post('/transactions/deposit', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { accountId } = req.body ?? {};
    if (typeof accountId !== 'string') throw new ApiError(400, 'ERR_VALIDATION', 'accountId is required.');
    res.status(201).json(await moveMoney({ req, kind: 'DEPOSIT', targetId: accountId, ownTargetOnly: true }));
  });

  api.post('/transactions/withdraw', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { accountId } = req.body ?? {};
    if (typeof accountId !== 'string') throw new ApiError(400, 'ERR_VALIDATION', 'accountId is required.');
    res.status(201).json(await moveMoney({ req, kind: 'WITHDRAWAL', sourceId: accountId }));
  });

  // Open a Savings account. Body: { type: "SAVINGS", fromAccountId, amount }.
  // The opening amount (at least the Savings minimum, $100, and no more than
  // the Current balance, so no overdraft) moves from the
  // customer's Current account in the same transaction: account + money +
  // ledger row + audit row are saved together or not at all.
  api.post('/accounts', auth, requireRole('CUSTOMER'), async (req, res) => {
    const { type, fromAccountId } = req.body ?? {};
    if (type !== 'SAVINGS' || typeof fromAccountId !== 'string' || !UUID_RE.test(fromAccountId)) {
      throw new ApiError(400, 'ERR_VALIDATION', 'type must be SAVINGS and fromAccountId is required.');
    }
    const requestId = readIdempotencyKey(req);
    const amount = readAmount(req);
    const user = req.user;

    try {
      const view = await db.withTx(async (client) => {
        await client.query("SET LOCAL lock_timeout = '3s'");
        await assertNewRequest(client, requestId);
        const minCents = await savingsMinCents(client);
        if (amount < minCents) {
          throw new ApiError(400, 'ERR_INVALID_AMOUNT',
            `A Savings account opens with at least $${centsToDb(minCents)}.`);
        }

        // Lock the funding Current account. Two "open Savings" requests from
        // the same customer both need this lock, so they run one after the other
        // and the second one sees the first one's Savings account.
        const src = (await lockAccounts(client, [fromAccountId.toLowerCase()])).get(fromAccountId.toLowerCase());
        if (!src || src.user_id !== user.user_id || src.status === 'CLOSED' || src.account_type !== 'CURRENT') {
          throw new ApiError(404, 'ERR_ACCOUNT_NOT_FOUND', 'Current account not found.');
        }
        const { rows: me } = await client.query('SELECT status FROM auth.users WHERE user_id = $1', [user.user_id]);
        if (me[0]?.status === 'FROZEN' || src.status === 'FROZEN') {
          throw new ApiError(403, 'ERR_ACCOUNT_FROZEN', 'This account is frozen. Please contact the bank.');
        }
        const { rows: existing } = await client.query(
          `SELECT 1 FROM account.accounts WHERE user_id = $1 AND account_type = 'SAVINGS' AND status <> 'CLOSED'`,
          [user.user_id]);
        if (existing.length) {
          throw new ApiError(409, 'ERR_SAVINGS_EXISTS', 'You already have a Savings account.');
        }
        // Savings start with the customer's own money, never with the overdraft.
        if (amount > src.balance) {
          throw new ApiError(400, 'ERR_INSUFFICIENT_FUNDS',
            'A Savings account opens with your own money, not the overdraft.');
        }

        const accountNumber = await newAccountNumber(client);
        const { rows: created } = await client.query(
          `INSERT INTO account.accounts (account_number, user_id, account_type, currency, balance, overdraft_limit)
           VALUES ($1, $2, 'SAVINGS', $3, $4::numeric, 0)
           RETURNING account_id, account_number, user_id, account_type, currency, status,
             balance::text AS balance, overdraft_limit::text AS overdraft_limit`,
          [accountNumber, user.user_id, src.currency, centsToDb(amount)]);
        const savings = accountFromRow(created[0]);
        await addToBalance(client, src.account_id, -amount);
        const tx = await insertLedger(client, {
          sourceId: src.account_id, targetId: savings.account_id, amount, type: 'TRANSFER_INTERNAL',
          status: 'COMPLETED', requestId, userId: user.user_id,
        });
        await audit(client, { req, actor: user.user_id, type: 'ACCOUNT_OPENED', accountId: savings.account_id,
          txId: tx.transaction_id, amount, result: 'SUCCESS', details: 'SAVINGS' });
        return accountView(savings, minCents);
      });
      res.status(201).json(view);
    } catch (raw) {
      throw mapDbError(raw);
    }
  });

  // Random 10-digit account number that is not used yet.
  async function newAccountNumber(client) {
    for (let i = 0; i < 10; i += 1) {
      const n = String(crypto.randomInt(1000000000, 10000000000));
      const { rows } = await client.query('SELECT 1 FROM account.accounts WHERE account_number = $1', [n]);
      if (!rows.length) return n;
    }
    throw new Error('Could not find a free account number.');
  }
}

module.exports = { registerMoneyRoutes, centsFromDb, centsToDb };
