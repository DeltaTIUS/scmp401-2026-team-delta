'use strict';

// About 30 days of demo history for Sara and Omar, so the balance chart and
// the spending insights have something to show.
//
// The history adds up exactly to the seeded balances: each account starts
// with one opening deposit 30 days ago, and that deposit is worked out as
// (final balance - everything that happened after it). So summing the ledger
// for any account gives its balance today, to the cent.
//
// Seeding is safe to run on every start: each row has a fixed request_id
// (the Idempotency-Key column), and rows that already exist are skipped.

const crypto = require('node:crypto');
const { centsFromDb, centsToDb } = require('./money');

// Balances the accounts must have today (same as docs/database/sql/seed.sql).
const FINAL_BALANCES = {
  saraCurrent: 120000,
  saraSavings: 300000,
  omarCurrent: 25000,
  omarSavings: 80000,
};

const OWNERS = {
  saraCurrent: 'sara', saraSavings: 'sara', omarCurrent: 'omar', omarSavings: 'omar',
};

// [days ago, hour, type, from, to, cents]. Oldest first.
const EVENTS = [
  [28, 9, 'WITHDRAWAL', 'saraCurrent', null, 6000],
  [27, 10, 'DEPOSIT', null, 'omarCurrent', 40000],
  [25, 18, 'TRANSFER_EXTERNAL', 'saraCurrent', 'omarCurrent', 4550],
  [24, 13, 'WITHDRAWAL', 'omarCurrent', null, 20000],
  [23, 8, 'DEPOSIT', null, 'saraCurrent', 145000],
  [22, 12, 'TRANSFER_INTERNAL', 'saraCurrent', 'saraSavings', 30000],
  [21, 16, 'TRANSFER_INTERNAL', 'omarCurrent', 'omarSavings', 15000],
  [20, 19, 'WITHDRAWAL', 'saraCurrent', null, 12000],
  [18, 11, 'TRANSFER_EXTERNAL', 'omarCurrent', 'saraCurrent', 7500],
  [16, 15, 'WITHDRAWAL', 'omarCurrent', null, 6420],
  [15, 20, 'WITHDRAWAL', 'saraCurrent', null, 8999],
  [13, 9, 'DEPOSIT', null, 'saraCurrent', 20000],
  [12, 14, 'DEPOSIT', null, 'omarCurrent', 12000],
  [10, 17, 'TRANSFER_EXTERNAL', 'saraCurrent', 'omarCurrent', 15000],
  [9, 10, 'TRANSFER_INTERNAL', 'omarSavings', 'omarCurrent', 10000],
  [8, 12, 'WITHDRAWAL', 'saraCurrent', null, 4230],
  [7, 18, 'WITHDRAWAL', 'omarCurrent', null, 31000],
  [6, 6, 'INTEREST', null, 'saraSavings', 625],
  [6, 6, 'INTEREST', null, 'omarSavings', 160],
  [5, 13, 'TRANSFER_INTERNAL', 'saraCurrent', 'saraSavings', 25000],
  [4, 19, 'WITHDRAWAL', 'omarCurrent', null, 1840],
  [3, 11, 'WITHDRAWAL', 'saraCurrent', null, 3575],
  [2, 16, 'DEPOSIT', null, 'saraCurrent', 5000],
  [1, 10, 'WITHDRAWAL', 'saraCurrent', null, 2500],
];

// Fixed UUID from a name, so a re-run finds the same request_id.
function fixedUuid(name) {
  const h = crypto.createHash('sha256').update(`delta-demo:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function at(now, daysAgo, hour) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  d.setUTCHours(hour, 0, 0, 0);
  return d;
}

// Pure: the list of ledger rows (by account key, oldest first), including the
// opening deposits. Throws if the numbers don't work out.
function buildDemoHistory(now = new Date(), finals = FINAL_BALANCES) {
  const net = Object.fromEntries(Object.keys(finals).map((k) => [k, 0]));
  for (const [, , , from, to, cents] of EVENTS) {
    if (from) net[from] -= cents;
    if (to) net[to] += cents;
  }
  const rows = Object.keys(finals).map((key) => {
    const opening = finals[key] - net[key];
    if (opening <= 0) throw new Error(`Opening deposit for ${key} would be ${opening} cents.`);
    return { name: `open-${key}`, createdAt: at(now, 30, 8), type: 'DEPOSIT', from: null, to: key, cents: opening };
  });
  EVENTS.forEach(([daysAgo, hour, type, from, to, cents], i) => {
    rows.push({ name: `event-${i}`, createdAt: at(now, daysAgo, hour), type, from, to, cents });
  });
  return rows.map((r) => ({ ...r, requestId: fixedUuid(r.name) }));
}

// Inserts the history. client has query(text, params) -> { rows }.
// Accounts are found through the demo users' emails, so the seed can use any IDs.
async function seedDemoHistory(client, { now = new Date() } = {}) {
  // Already seeded: stop here. The opening deposits are worked out from
  // today's balances, so running the maths again after real payments would
  // give wrong (even negative) numbers.
  const done = await client.query('SELECT 1 FROM ledger.transactions WHERE request_id = $1',
    [fixedUuid('open-saraCurrent')]);
  if (done.rows.length) return 0;

  const { rows } = await client.query(
    `SELECT u.user_id, u.email, a.account_id, a.account_type, a.balance::text AS balance
     FROM auth.users u JOIN account.accounts a ON a.user_id = u.user_id
     WHERE u.email IN ('sara@demo.bank', 'omar@demo.bank') AND a.status <> 'CLOSED'`);
  const accounts = {};
  const users = {};
  for (const r of rows) {
    const who = r.email.startsWith('sara') ? 'sara' : 'omar';
    const key = `${who}${r.account_type === 'CURRENT' ? 'Current' : 'Savings'}`;
    accounts[key] = r;
    users[who] = r.user_id;
  }
  if (Object.keys(accounts).length !== 4) return 0; // demo users not seeded: nothing to do

  // Work it out from today's real balances, so the sums stay exact even if
  // the seed balances change.
  const finals = Object.fromEntries(Object.entries(accounts).map(([k, a]) => [k, centsFromDb(a.balance)]));
  let inserted = 0;
  for (const r of buildDemoHistory(now, finals)) {
    const res = await client.query(
      `INSERT INTO ledger.transactions (source_account_id, target_account_id, amount, tx_type, status,
         request_id, initiated_by, created_at)
       VALUES ($1, $2, $3::numeric, $4, 'COMPLETED', $5, $6, $7)
       ON CONFLICT (request_id) DO NOTHING`,
      [r.from ? accounts[r.from].account_id : null, r.to ? accounts[r.to].account_id : null,
        centsToDb(r.cents), r.type, r.requestId, users[OWNERS[r.from ?? r.to]], r.createdAt]);
    inserted += res.rowCount ?? 0;
  }
  return inserted;
}

module.exports = { buildDemoHistory, seedDemoHistory, FINAL_BALANCES, EVENTS };
