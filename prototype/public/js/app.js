// Router, page layout and the 15-minute idle timeout.
// Routes follow the information architecture: Public -> Pre-MFA -> Customer / Admin.

import { api, session, onSessionExpired, restoreSession } from './api.js';
import { h, clearBanners, showBanner } from './ui.js';
import { icon, deltaMark, cardFacets } from './icons.js';
import { loginView, mfaView, registerView } from './views-auth.js';
import {
  dashboardView, depositView, withdrawView, transferView, openSavingsView, receiptView, historyView,
} from './views-customer.js';
import { cardView, settingsView } from './views-profile.js';
import { takePayLink, hasPayLink } from './pay-link.js';
import { adminUsersView, adminAuditView, adminParametersView } from './views-admin.js';

const ROUTES = {
  '#/login': { view: loginView, access: 'public', title: 'Log in' },
  '#/register': { view: registerView, access: 'public', title: 'Create account' },
  '#/mfa': { view: mfaView, access: 'public', title: 'Two-factor verification' },
  '#/dashboard': { view: dashboardView, access: ['CUSTOMER'], title: 'Dashboard' },
  '#/transfer': { view: transferView, access: ['CUSTOMER'], title: 'Transfer money' },
  '#/deposit': { view: depositView, access: ['CUSTOMER'], title: 'Deposit money' },
  '#/withdraw': { view: withdrawView, access: ['CUSTOMER'], title: 'Withdraw money' },
  '#/open-savings': { view: openSavingsView, access: ['CUSTOMER'], title: 'Open a Savings account' },
  '#/receipt': { view: receiptView, access: ['CUSTOMER'], title: 'Receipt' },
  '#/history': { view: historyView, access: ['CUSTOMER'], title: 'Transaction history' },
  '#/card': { view: cardView, access: ['CUSTOMER'], title: 'My card' },
  '#/settings': { view: settingsView, access: ['CUSTOMER', 'ADMIN', 'AUDITOR'], title: 'Settings' },
  '#/admin/users': { view: adminUsersView, access: ['ADMIN'], title: 'Customer accounts' },
  '#/admin/audit': { view: adminAuditView, access: ['ADMIN', 'AUDITOR'], title: 'Audit log' },
  '#/admin/parameters': { view: adminParametersView, access: ['ADMIN'], title: 'Bank settings' },
};

// Side menu order. On phones the same links sit in a bar at the bottom, with Transfer in the middle.
const NAV = {
  CUSTOMER: [['#/dashboard', 'Home', 'home'], ['#/transfer', 'Transfer', 'transfer'], ['#/deposit', 'Deposit', 'deposit'],
    ['#/withdraw', 'Withdraw', 'withdraw'], ['#/history', 'History', 'list'],
    ['#/card', 'My card', 'card'], ['#/settings', 'Settings', 'settings']],
  ADMIN: [['#/admin/users', 'Customers', 'users'], ['#/admin/audit', 'Audit log', 'audit'], ['#/admin/parameters', 'Bank settings', 'sliders'],
    ['#/settings', 'Settings', 'settings']],
  AUDITOR: [['#/admin/audit', 'Audit log', 'audit'], ['#/settings', 'Settings', 'settings']],
};
const TABS = {
  CUSTOMER: ['#/dashboard', '#/deposit', '#/transfer', '#/withdraw', '#/history'],
  ADMIN: ['#/admin/users', '#/admin/audit', '#/admin/parameters'], AUDITOR: ['#/admin/audit'],
};
const ROLE_NAMES = { CUSTOMER: 'Customer', ADMIN: 'Administrator', AUDITOR: 'Auditor' };

const HOME = { CUSTOMER: '#/dashboard', ADMIN: '#/admin/users', AUDITOR: '#/admin/audit' };
const homeFor = (user) => (user && HOME[user.role]) || '#/login';

let timers = [];
const registerTimer = (id) => timers.push(id);

// pushState does not fire hashchange, so a banner shown right after go() stays visible.
function go(hash) {
  if (location.hash !== hash) history.pushState(null, '', hash);
  render();
}

const brand = (user) => h('a', { href: homeFor(user), class: 'brand' },
  h('span', { class: 'brand-mark' }, deltaMark(26)), h('span', { class: 'brand-word' }, h('b', {}, 'Delta'), ' Bank'));

const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

const logoutButton = () => h('button', { type: 'button', class: 'btn-icon', 'aria-label': 'Log out', title: 'Log out', onclick: () => logout() }, icon('logout'));

// Before login: a blue panel with the brand (left on laptops, on top on phones).
function brandPanel() {
  return h('div', { class: 'brand-panel' },
    brand(null),
    h('p', { class: 'brand-tagline' }, 'Your accounts, transfers and spending, in one calm blue place.'),
    h('div', { class: 'brand-card', 'aria-hidden': 'true' }, cardFacets(),
      h('span', { class: 'card-chip' }), h('span', { class: 'brand-card-mark' }, deltaMark(40)),
      h('span', { class: 'brand-card-name' }, 'Delta Bank')));
}

function renderChrome(user, current) {
  const side = document.getElementById('side');
  const top = document.getElementById('site-header');
  const signedIn = Boolean(user && session.token);
  document.body.classList.toggle('signed-in', signedIn);
  document.body.classList.toggle('signed-out', !signedIn);
  if (!signedIn) {
    side.replaceChildren(brandPanel());
    top.replaceChildren(h('div', { class: 'topbar-inner' }, themeButton()));
    return;
  }
  const links = NAV[user.role] || [];
  const link = ([href, label, name], cls) => h('a', { href, class: cls, 'aria-current': current === href ? 'page' : false },
    h('span', { class: 'link-icon' }, icon(name, 22)), h('span', { class: 'link-text' }, label));
  const tabOrder = TABS[user.role] ? TABS[user.role].map((href) => links.find((l) => l[0] === href)) : links;

  side.replaceChildren(
    brand(user),
    h('nav', { class: 'side-nav', 'aria-label': 'Main' }, h('ul', {}, links.map((l) => h('li', {}, link(l, 'side-link'))))),
    h('div', { class: 'side-foot' },
      themeButton({ row: true }),
      h('div', { class: 'who' },
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(user.fullName)),
        h('span', { class: 'who-text' }, h('b', {}, user.fullName), h('span', {}, ROLE_NAMES[user.role] || user.role)),
        logoutButton())));

  top.replaceChildren(
    h('div', { class: 'topbar-inner' }, brand(user), h('div', { class: 'top-actions' },
      h('a', { class: 'btn-icon', href: '#/settings', 'aria-label': 'Settings', title: 'Settings' }, icon('settings')), themeButton(), logoutButton())),
    h('nav', { class: 'tabbar', 'aria-label': 'Main' }, h('ul', {}, tabOrder.map((l) =>
      h('li', {}, link(l, `tab${l[0] === '#/transfer' ? ' tab-main' : ''}`))))));
}

// ---------- Light and dark mode (only this choice is saved in the browser) ----------
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light')) === 'dark';
try {
  const saved = localStorage.getItem('theme');
  if (saved === 'dark' || saved === 'light') document.documentElement.dataset.theme = saved;
} catch { /* storage can be blocked: follow the system setting */ }

// row: a wide button with its label written out (side menu); otherwise a round icon button.
function themeButton({ row = false } = {}) {
  const button = h('button', { type: 'button', class: row ? 'theme-row' : 'btn-icon', onclick: () => {
    const next = isDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('theme', next); } catch { /* not saved, still works now */ }
    document.querySelectorAll('[data-theme-button]').forEach((b) => b.paint());
  } });
  button.dataset.themeButton = '';
  button.paint = () => {
    const label = isDark() ? 'Use light mode' : 'Use dark mode';
    if (row) {
      button.replaceChildren(icon(isDark() ? 'sun' : 'moon', 22), h('span', {}, isDark() ? 'Light mode' : 'Dark mode'));
    } else {
      button.replaceChildren(icon(isDark() ? 'sun' : 'moon'));
      button.setAttribute('aria-label', label);
      button.title = label;
    }
  };
  button.paint();
  return button;
}

function render() {
  timers.forEach(clearInterval);
  timers = [];
  clearBanners();
  const badPayLink = takePayLink() === false;
  const hash = ROUTES[location.hash] ? location.hash : homeFor(session.user);
  const route = ROUTES[hash];
  const user = session.user;

  // Route guard: account screens need a full session (password + 2FA) with the right role.
  if (route.access !== 'public' && (!user || !session.token)) { go('#/login'); return; }
  if (route.access !== 'public' && !route.access.includes(user.role)) { go(homeFor(user)); return; }
  if (route.access === 'public' && user && session.token) { go(homeFor(user)); return; }
  if (hash === '#/dashboard' && hasPayLink()) { go('#/transfer'); return; } // came from a payment QR code
  if (hash !== location.hash) history.replaceState(null, '', hash);

  document.title = `${route.title} | Delta Bank`;
  renderChrome(user, hash);
  window.scrollTo(0, 0);
  const main = document.getElementById('main');
  const page = route.view({ go, registerTimer, refreshChrome: () => renderChrome(session.user, hash) });
  if (location.hash !== hash) return; // the view redirected (for example no pending 2FA step)
  main.replaceChildren(page);
  // Move focus to the page heading so screen-reader users hear the new page.
  if (badPayLink) showBanner('error', 'This payment link is not complete. Ask for the account number, or scan the code again.');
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

onSessionExpired((err) => {
  session.clear();
  go('#/login');
  // The server says why: 15 minutes without activity, a changed password, or too many wrong tries.
  showBanner('info', err.code === 'ERR_SESSION_EXPIRED' ? err.message : 'Your session has expired. Please log in again.', 'ERR_SESSION_EXPIRED');
});

// Optional 12-column grid overlay for wireframe screenshots: add ?grid=1 to the URL.
if (new URLSearchParams(location.search).has('grid')) document.body.classList.add('show-grid');

// Only popstate: a click on a link fires both popstate and hashchange, and the page would load twice.
window.addEventListener('popstate', render);
restoreSession().finally(render); // after a reload, continue on the same page
