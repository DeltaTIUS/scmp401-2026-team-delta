'use strict';

// Real one-time codes for the second factor (TOTP, RFC 6238), the same codes
// Google Authenticator and Microsoft Authenticator show: 6 digits, a new one
// every 30 seconds, HMAC-SHA1.
//
// The secret is stored encrypted with AES-256-GCM (auth.mfa_factors.secret_enc).
// The key, MFA_ENCRYPTION_KEY (64 hex characters), lives only in the server
// settings, never in the repo.

const crypto = require('node:crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of String(text).toUpperCase().replace(/=+$/, '')) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Not base32.');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function codeAt(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secret).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const number = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(number).padStart(DIGITS, '0');
}

// Accepts the current code and the one from the step before or after, so a
// phone clock that is a few seconds off still works.
// Returns the 30-second step the code belongs to, or null when it is wrong.
function matchingStep(secret, code, now = Date.now()) {
  if (typeof code !== 'string' && typeof code !== 'number') return null;
  const text = String(code).trim();
  if (!/^\d{6}$/.test(text)) return null;
  const counter = Math.floor(now / 1000 / STEP_SECONDS);
  const d = [-1, 0, 1].find((i) => crypto.timingSafeEqual(Buffer.from(codeAt(secret, counter + i)), Buffer.from(text)));
  return d === undefined ? null : counter + d;
}
const verifyCode = (...args) => matchingStep(...args) !== null;

// A fixed id for "this user's code of this step", stored once the code is used.
// It is a version 8 (custom) UUID, so it can never equal a random session id.
function usedCodeId(userId, step) {
  const x = crypto.createHash('sha256').update(`totp-code:${userId}:${step}`).digest('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-8${x.slice(13, 16)}-a${x.slice(17, 20)}-${x.slice(20, 32)}`;
}

const currentCode = (secret, now = Date.now()) => codeAt(secret, Math.floor(now / 1000 / STEP_SECONDS));

function otpauthUri(secret, email) {
  return `otpauth://totp/DeltaBank:${encodeURIComponent(email)}?secret=${base32Encode(secret)}&issuer=DeltaBank&digits=6&period=30`;
}

function encryptionKey(hex = process.env.MFA_ENCRYPTION_KEY) {
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error('MFA_ENCRYPTION_KEY must be 64 hex characters (32 bytes).');
  }
  return Buffer.from(hex, 'hex');
}

// Stored format: 12-byte IV | 16-byte tag | ciphertext.
function encryptSecret(secret, key = encryptionKey()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function decryptSecret(stored, key = encryptionKey()) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, stored.subarray(0, 12));
  decipher.setAuthTag(stored.subarray(12, 28));
  return Buffer.concat([decipher.update(stored.subarray(28)), decipher.final()]);
}

const newSecret = () => crypto.randomBytes(20);

module.exports = { verifyCode, matchingStep, usedCodeId, currentCode, otpauthUri, encryptSecret, decryptSecret, newSecret, base32Encode, base32Decode };
