'use strict';

// Every test file gets its own new, empty PostgreSQL database, built from
// schema.sql and the demo seed, and dropped at the end. TEST_DATABASE_URL must
// point to a throwaway server (for example the Docker one in the README),
// never to Neon: these tests create and drop whole databases.

const crypto = require('node:crypto');
const { Pool } = require('pg');
const { createPool } = require('../pg');
const { createSchema, seed } = require('../db');

const adminUrl = process.env.TEST_DATABASE_URL;
let skipReason = null;
if (!adminUrl) skipReason = 'TEST_DATABASE_URL is not set (a throwaway PostgreSQL, see the README)';
else if (/neon\.tech/i.test(adminUrl)) skipReason = 'TEST_DATABASE_URL points to Neon; tests only run on a throwaway database';

async function freshDatabase() {
  const name = `delta_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString());
  const mfaKey = crypto.randomBytes(32).toString('hex');
  await createSchema(pool);
  const { links } = await seed(pool, { demoPassword: 'Demo@1234', adminPassword: 'Admin@1234', key: Buffer.from(mfaKey, 'hex') });
  return {
    pool,
    mfaKey,
    links,
    async drop() {
      await pool.end();
      // The closed connections may still be shutting down on the server for a few
      // milliseconds. Wait for them instead of cutting them off (WITH FORCE), which
      // would raise an error on a connection the test no longer listens to.
      for (let i = 0; ; i += 1) {
        try {
          await admin.query(`DROP DATABASE ${name}`);
          break;
        } catch (err) {
          if (err.code !== '55006' || i >= 50) throw err; // 55006: database still in use
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      await admin.end();
    },
  };
}

module.exports = { freshDatabase, skipReason };
