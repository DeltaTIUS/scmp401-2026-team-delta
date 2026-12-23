'use strict';

// Browser protections for every answer. On Vercel the screens are static files, so
// vercel.json has the same list (a test checks that the two are equal).
module.exports = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY', // other sites cannot show the bank inside their page
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
