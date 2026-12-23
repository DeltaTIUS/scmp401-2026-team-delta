'use strict';

// Local start: `npm start` reads DATABASE_URL and the other settings from .env
// (see .env.example). On Vercel, api/index.js is used instead.

const { createApp } = require('./app');
const { createPool } = require('./pg');

const port = Number(process.env.PORT) || 3000;
const { app } = createApp({ pool: createPool() });
app.listen(port, () => {
  console.log(`Delta Bank running at http://localhost:${port}`);
});
