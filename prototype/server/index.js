'use strict';

const path = require('node:path');
const { createApp } = require('./app');

const port = Number(process.env.PORT) || 3000;
const dbFile = process.env.DB_FILE || path.join(__dirname, '..', 'bank.db');

const { app } = createApp({ dbFile });
app.listen(port, () => {
  console.log(`Delta Bank prototype running at http://localhost:${port}`);
});
