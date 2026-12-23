'use strict';

// One-time database setup: `npm run db:setup`. Builds the tables from
// docs/database/sql/schema.sql and adds the demo data, once.
//
// Needs DATABASE_URL, MFA_ENCRYPTION_KEY, DEMO_PASSWORD and ADMIN_PASSWORD in the
// environment. The demo users' authenticator links are written to the file named
// by TOTP_LINKS_FILE (outside the repo), never printed, because each link holds
// a secret.

const fs = require('node:fs');
const { createPool } = require('./pg');
const { createSchema, seed } = require('./db');

async function main() {
  const pool = createPool();
  try {
    const { rows } = await pool.query("SELECT to_regclass('auth.users') AS t");
    if (rows[0].t) console.log('Tables already exist: schema left as it is.');
    else {
      await createSchema(pool);
      console.log('Tables created from schema.sql.');
    }
    const { links, history } = await seed(pool, {
      demoPassword: process.env.DEMO_PASSWORD,
      adminPassword: process.env.ADMIN_PASSWORD,
    });
    console.log(`Demo history rows added: ${history}.`);
    if (links.length === 0) {
      console.log('Demo users already exist: no users added.');
      return;
    }
    const file = process.env.TOTP_LINKS_FILE;
    if (!file) throw new Error('Set TOTP_LINKS_FILE to a path outside the repo to save the authenticator links.');
    fs.writeFileSync(file, links.map((l) => `${l.email} ${l.otpauthUri}`).join('\n') + '\n', { mode: 0o600 });
    console.log(`Demo users added: ${links.map((l) => l.email).join(', ')}. Authenticator links saved to ${file}.`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
