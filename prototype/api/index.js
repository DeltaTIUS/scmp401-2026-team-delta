'use strict';

// Vercel entry: every /api/* request comes here (see vercel.json). The pool is
// made once per function instance and reused while the instance stays warm.
// Settings come from the Vercel project's environment variables.

const { createApp } = require('../server/app');
const { createPool } = require('../server/pg');

module.exports = createApp({ pool: createPool() }).app;
