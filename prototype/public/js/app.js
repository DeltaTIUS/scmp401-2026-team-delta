// Router, page layout and the 15-minute idle timeout.
// Routes follow the information architecture: Public -> Pre-MFA -> Customer / Admin.

import { api, session, onSessionExpired } from './api.js';
import { h, clearBanners, showBanner } from './ui.js';
import { loginView, mfaView, registerView } from './views-auth.js';
import { dashboardView, transferView, receiptView, historyView } from './views-customer.js';
import { adminUsersView, adminAuditView, adminParametersView } from './views-admin.js';

const ROUTES = {
  '#/login': { view: loginView, access: 'public', title: 'Log in' },
  '#/register': { view: registerView, access: 'public', title: 'Create account' },
  '#/mfa': { view: mfaView, access: 'public', title: 'Two-factor verification' },
  '#/dashboard': { view: dashboardView, access: ['CUSTOMER'], title: 'Dashboard' },
  '#/transfer': { view: transferView, access: ['CUSTOMER'], title: 'Transfer money' },
  '#/receipt': { view: receiptView, access: ['CUSTOMER'], title: 'Receipt' },
  '#/history': { view: historyView, access: ['CUSTOMER'], title: 'Transactions' },
  '#/admin/users': { view: adminUsersView, access: ['ADMIN'], title: 'Customer accounts' },
  '#/admin/audit': { view: adminAuditView, access: ['ADMIN', 'AUDITOR'], title: 'Audit log' },
  '#/admin/parameters': { view: adminParametersView, access: ['ADMIN'], title: 'System parameters' },
};

const NAV = {
  CUSTOMER: [['#/dashboard', 'Dashboard'], ['#/transfer', 'Transfer'], ['#/history', 'Transactions']],
  ADMIN: [['#/admin/users', 'Customers'], ['#/admin/audit', 'Audit log'], ['#/admin/parameters', 'Parameters']],
  AUDITOR: [['#/admin/audit', 'Audit log']],
};

const HOME = { CUSTOMER: '#/dashboard', ADMIN: '#/admin/users', AUDITOR: '#/admin/audit' };
const homeFor = (user) => (user && HOME[user.role]) || '#/login';

let timers = [];
const registerTimer = (id) => timers.push(id);

// pushState does not fire hashchange, so a banner shown right after go() stays visible.
function go(hash) {
  if (location.hash !== hash) history.pushState(null, '', hash);
  render();
}

function renderHeader(user, current) {
  const header = document.getElementById('site-header');
  const nav = user && NAV[user.role]
    ? h('nav', { 'aria-label': 'Main' }, h('ul', { class: 'nav' }, NAV[user.role].map(([href, label]) =>
      h('li', {}, h('a', { href, class: 'nav-link', 'aria-current': current === href ? 'page' : false }, label)))))
    : null;
  header.replaceChildren(h('div', { class: 'container header-inner' },
    h('a', { href: homeFor(user), class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }, '◆'), 'SecureBank'),
    nav,
    user ? h('div', { class: 'user-box' },
      h('span', { class: 'user-name' }, user.fullName, h('span', { class: 'role-tag' }, user.role)),
      h('button', { type: 'button', class: 'btn btn-on-dark btn-sm', onclick: () => logout() }, 'Log out')) : null));
}

function render() {
  timers.forEach(clearInterval);
  timers = [];
  clearBanners();
  const hash = ROUTES[location.hash] ? location.hash : homeFor(session.user);
  const route = ROUTES[hash];
  const user = session.user;

  // Route guard: account screens need a full session (password + 2FA) with the right role.
  if (route.access !== 'public' && (!user || !session.token)) { go('#/login'); return; }
  if (route.access !== 'public' && !route.access.includes(user.role)) { go(homeFor(user)); return; }
  if (route.access === 'public' && user && session.token) { go(homeFor(user)); return; }
  if (hash !== location.hash) history.replaceState(null, '', hash);

  document.title = `${route.title} · SecureBank`;
  renderHeader(user, hash);
  const main = document.getElementById('main');
  const page = route.view({ go, registerTimer });
  if (location.hash !== hash) return; // the view redirected (for example no pending 2FA step)
  main.replaceChildren(page);
  // Move focus to the page heading so screen-reader users hear the new page.
  const heading = main.querySelector('h1');
  if (heading) heading.focus({ preventScroll: true });
}

async function logout(reason) {
  try { if (session.token) await api.logout(); } catch { /* the session may already be gone */ }
  session.clear();
  go('#/login');
  if (reason) showBanner('info', reason, 'ERR_SESSION_EXPIRED');
  else showBanner('success', 'You have been logged out.');
}

// ---------- Idle timeout (SRS 5.1: 15 minutes without activity) ----------
const IDLE_MS = 15 * 60 * 1000;
let lastActivity = Date.now();
['click', 'keydown', 'pointermove', 'scroll'].forEach((evt) =>
  window.addEventListener(evt, () => { lastActivity = Date.now(); }, { passive: true }));
setInterval(() => {
  if (session.token && Date.now() - lastActivity > IDLE_MS) {
    logout('Your session ended after 15 minutes without activity. Please log in again.');
  }
}, 10000);

onSessionExpired(() => {
  session.clear();
  go('#/login');
  showBanner('info', 'Your session has expired. Please log in again.', 'ERR_SESSION_EXPIRED');
});

// Optional 12-column grid overlay for wireframe screenshots: add ?grid=1 to the URL.
if (new URLSearchParams(location.search).has('grid')) document.body.classList.add('show-grid');

window.addEventListener('hashchange', render);
window.addEventListener('popstate', render);
render();
