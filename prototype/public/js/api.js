// Calls to the REST API (/api/v1). Every request carries Authorization: Bearer <JWT>.
// The token is kept in memory only (a module variable), never in localStorage or
// sessionStorage, so a script injected into the page cannot read it from storage.
// After a reload the server gives a new token, using a cookie this code cannot read.
// Only the login's id (not a secret) is kept, for this tab. The server sends a fresh token in
// X-Access-Token on every authenticated response, and it replaces this one.

export class ApiError extends Error {
  constructor(status, code, message, requestId) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

let sessionExpiredHandler = () => {};
export const onSessionExpired = (fn) => { sessionExpiredHandler = fn; };

let memory = { token: null, user: null, pendingMfa: null };

// Remembers which login this tab had. Storage can be blocked: then a reload logs out, as before.
const SESSION_ID = 'sessionId';
const keepId = (id) => { try { if (id) sessionStorage.setItem(SESSION_ID, id); else sessionStorage.removeItem(SESSION_ID); } catch { /* blocked */ } };
const savedId = () => { try { return sessionStorage.getItem(SESSION_ID); } catch { return null; } };

export const session = {
  get token() { return memory.token; },
  get user() { return memory.user; },
  start({ accessToken, user, sessionId }) {
    memory = { token: accessToken, user, pendingMfa: null };
    keepId(sessionId);
  },
  clear() {
    memory = { token: null, user: null, pendingMfa: null };
    keepId(null);
  },
  // Pending second-factor step (short-lived mfaToken, no account access).
  setPendingMfa(data) { memory.pendingMfa = data; },
  get pendingMfa() { return memory.pendingMfa; },
};

// Called once when the page loads. Returns false when there is no login to continue.
export async function restoreSession() {
  const sessionId = savedId();
  if (!sessionId) return false;
  try {
    session.start(await request('POST', '/auth/session', { body: { sessionId } }));
    return true;
  } catch (err) {
    if (err.status === 401) keepId(null);
    return false;
  }
}

const zeroBased = (f = {}) => (f.page ? { ...f, page: f.page - 1 } : f);

async function request(method, path, { body, token, headers = {} } = {}) {
  const bearer = token || session.token;
  let res;
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      cache: 'no-store', // a saved reply would bring back an old token and old balances
      headers: {
        Accept: 'application/json',
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(bearer && { Authorization: `Bearer ${bearer}` }),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'ERR_NETWORK', 'Cannot reach the bank server. Check your connection and try again.');
  }

  // Only when the session is still the one that sent this request, so a late
  // response cannot bring back a session that has ended.
  const refreshed = res.headers.get('X-Access-Token');
  if (refreshed && !token && session.token && session.token === bearer) memory.token = refreshed;

  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = (data && data.error) || { code: 'ERR_INTERNAL', message: 'Unexpected server error.' };
    const err = new ApiError(res.status, e.code, e.message, e.requestId);
    if (res.status === 401 && !token && session.token) sessionExpiredHandler(err);
    throw err;
  }
  return data;
}

const qs = (params) => {
  const clean = Object.entries(params).filter(([, v]) => v !== '' && v !== null && v !== undefined);
  return clean.length ? `?${new URLSearchParams(clean)}` : '';
};

export const api = {
  register: (body) => request('POST', '/auth/register', { body }),
  verifyEnrollment: (mfaToken, code) => request('POST', '/auth/mfa/enroll/verify', { body: { mfaToken, code } }),
  login: (email, password) => request('POST', '/auth/login', { body: { email, password } }),
  verifyMfa: (mfaToken, code) => request('POST', '/auth/mfa/verify', { body: { mfaToken, code } }),
  logout: () => request('POST', '/auth/logout'),

  me: () => request('GET', '/me'),
  changeName: (fullName) => request('PATCH', '/me', { body: { fullName } }),
  changePassword: (body) => request('POST', '/me/password', { body }),
  myCard: () => request('GET', '/me/card'),

  lookup: (accountNumber) => request('GET', `/accounts/lookup/${encodeURIComponent(accountNumber)}`),
  myAccounts: () => request('GET', '/accounts/me'),
  transfer: (body, idempotencyKey) => request('POST', '/transfers', { body, headers: { 'Idempotency-Key': idempotencyKey } }),
  deposit: (body, idempotencyKey) => request('POST', '/transactions/deposit', { body, headers: { 'Idempotency-Key': idempotencyKey } }),
  withdraw: (body, idempotencyKey) => request('POST', '/transactions/withdraw', { body, headers: { 'Idempotency-Key': idempotencyKey } }),
  openSavings: (body, idempotencyKey) => request('POST', '/accounts', { body, headers: { 'Idempotency-Key': idempotencyKey } }),
  history: (filters) => request('GET', `/transactions/history${qs(zeroBased(filters))}`),

  adminUsers: (query) => request('GET', `/admin/users${qs({ query })}`),
  setUserStatus: (userId, status, reason) => request('PATCH', `/admin/users/${encodeURIComponent(userId)}/status`, { body: { status, reason } }),
  auditLogs: (filters) => request('GET', `/admin/audit-logs${qs(zeroBased(filters))}`),
  parameters: () => request('GET', '/admin/parameters'),
  setParameter: (key, value) => request('PUT', `/admin/parameters/${encodeURIComponent(key)}`, { body: { value } }),
};
