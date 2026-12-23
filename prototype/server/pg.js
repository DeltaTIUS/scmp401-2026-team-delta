'use strict';

// PostgreSQL connection pool (Neon in production, any PostgreSQL locally).
// DATABASE_URL comes from the environment, never from the repo.
//
// Money columns are DECIMAL(15,2) in the database. PostgreSQL sends DECIMAL as
// text, so we turn it into integer cents here ("1200.50" -> 120050). The money
// rules in rules.js then work on whole cents with no floating point errors.

const { Pool, types } = require('pg');

const NUMERIC = 1700;
const INT8 = 20;

function numericToCents(text) {
  const negative = text.startsWith('-');
  const [whole, frac = ''] = (negative ? text.slice(1) : text).split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0').slice(0, 2));
  return negative ? -cents : cents;
}

types.setTypeParser(NUMERIC, numericToCents);
types.setTypeParser(INT8, (text) => Number(text)); // COUNT(*) and ids stay far below 2^53

function createPool(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('DATABASE_URL is not set.');
  // Neon's string says sslmode=require; pg 8 already checks the certificate fully for it,
  // pg 9 will not. verify-full keeps the full check.
  connectionString = connectionString.replace(/sslmode=(require|prefer|verify-ca)\b/, 'sslmode=verify-full');
  // A serverless function serves one request at a time, so a few connections are enough.
  // connectionTimeoutMillis: when every connection is busy, fail after 10 s (503) instead of waiting forever.
  return new Pool({ connectionString, max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
}

// Runs fn(client) inside one transaction on one connection: BEGIN ... COMMIT,
// or ROLLBACK on any error. SELECT ... FOR UPDATE locks only work like this,
// because every statement must use the same connection.
async function inTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'"); // M3 4.x: wait at most 3 s for a row lock
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { createPool, inTransaction, numericToCents };
