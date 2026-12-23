// Admin screens: Users (freeze / unfreeze), Audit log, System parameters (CR-3).

import { api, session } from './api.js';
import { h, field, money, dateTime, dayStart, dayEnd, shortId, showBanner, showError, clearBanners, openModal, statusBadge, sentenceCase } from './ui.js';
import { icon } from './icons.js';

// Event codes from the server, with the words shown to people. The code stays visible for auditors.
const EVENT_NAMES = {
  LOGIN_SUCCESS: 'Login', LOGIN_FAILED: 'Wrong password', LOGIN_BLOCKED: 'Login refused, account locked',
  ACCOUNT_LOCKED: 'Account locked', MFA_FAILED: 'Wrong code', MFA_ENROLLED: 'Authenticator app set up',
  MFA_ENROLL_FAILED: 'Authenticator setup failed', USER_REGISTERED: 'New customer', LOGOUT: 'Logout',
  BALANCE_INQUIRY: 'Balances viewed', TRANSFER_INTERNAL: 'Transfer, own accounts', TRANSFER_EXTERNAL: 'Transfer to another customer',
  TRANSFER_FAILED: 'Transfer refused', DEPOSIT: 'Deposit', DEPOSIT_FAILED: 'Deposit refused', WITHDRAWAL: 'Withdrawal',
  WITHDRAWAL_FAILED: 'Withdrawal refused', ACCOUNT_OPENED: 'Account opened', ADMIN_LOGIN: 'Admin login',
  USER_FROZEN: 'Customer frozen', USER_UNFROZEN: 'Customer unfrozen', PARAMETER_CHANGED: 'Bank setting changed',
};
const EVENT_TYPES = Object.keys(EVENT_NAMES);
const ROLE_NAMES = { CUSTOMER: 'Customer', ADMIN: 'Administrator', AUDITOR: 'Auditor' };

function pageHeader(title, subtitle, iconName = null) {
  return h('header', { class: 'page-header' },
    iconName ? h('span', { class: 'icon-tile' }, icon(iconName, 24)) : null,
    h('div', {},
      h('h1', { id: 'page-title', tabindex: '-1' }, title),
      subtitle ? h('p', { class: 'muted' }, subtitle) : null));
}

function pagerButtons(page, pages, move) {
  return [
    h('button', { type: 'button', class: 'btn btn-secondary btn-sm', disabled: page <= 1, onclick: () => move(-1) }, icon('back', 18), 'Previous'),
    h('span', { class: 'pager-text' }, `Page ${page} of ${pages}`),
    h('button', { type: 'button', class: 'btn btn-secondary btn-sm', disabled: page >= pages, onclick: () => move(1) }, 'Next', icon('next', 18))];
}

const ignoreExpired = (err) => { if (err.code !== 'ERR_SESSION_EXPIRED') showError(err); };

// ---------- Users ----------
export function adminUsersView() {
  const search = h('input', { type: 'search', class: 'input', placeholder: 'Name or email' });
  const results = h('div', { 'aria-live': 'polite' });

  async function load() {
    try {
      const res = await api.adminUsers(search.value.trim());
      const users = res.items ?? res;
      if (!users.length) { results.replaceChildren(h('p', { class: 'muted empty' }, 'No users match.')); return; }
      results.replaceChildren(h('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Users' },
        h('table', { class: 'table' },
          h('caption', { class: 'sr-only' }, 'Users'),
          h('thead', {}, h('tr', {}, ['Name', 'Email', 'Phone', 'Role', 'Status', 'Action'].map((c) => h('th', { scope: 'col' }, c)))),
          h('tbody', {}, users.map((u) => h('tr', {},
            h('td', {}, h('span', { class: 'person' }, h('span', { class: 'avatar avatar-sm', 'aria-hidden': 'true' },
              u.fullName.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase()), h('strong', {}, u.fullName))),
            h('td', {}, u.email),
            h('td', {}, u.phone || '—'),
            h('td', {}, ROLE_NAMES[u.role] || u.role),
            h('td', {}, statusBadge(u.status)),
            h('td', {}, u.role !== 'CUSTOMER' ? '—' : u.status === 'FROZEN'
              ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => changeStatus(u, 'ACTIVE') }, `Unfreeze`, h('span', { class: 'sr-only' }, ` ${u.fullName}`))
              : h('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => changeStatus(u, 'FROZEN') },
                'Freeze', h('span', { class: 'sr-only' }, ` ${u.fullName}`)))))))));
    } catch (err) { ignoreExpired(err); }
  }

  async function changeStatus(user, status) {
    clearBanners();
    const freezing = status === 'FROZEN';
    const reason = h('textarea', { class: 'input', rows: '3', maxlength: '100', required: true });
    const reasonField = field({ label: 'Reason (saved in the audit log)', input: reason });
    const result = await openModal({
      title: freezing ? `Freeze ${user.fullName}?` : `Unfreeze ${user.fullName}?`,
      tone: freezing ? 'danger' : 'neutral',
      body: [
        h('p', {}, freezing
          ? 'The customer can still log in and see balances, but every transfer, deposit and withdrawal will be refused until you unfreeze them.'
          : 'The customer will be able to move money again.'),
        reasonField,
      ],
      actions: [
        { label: 'Cancel', kind: 'secondary', value: null },
        { label: freezing ? 'Freeze customer' : 'Unfreeze customer', kind: freezing ? 'danger' : 'primary', value: 'ok' },
      ],
      onConfirm: async () => {
        if (reason.value.trim().length < 3) {
          reasonField.setError('Please give a reason (at least 3 characters).');
          reason.focus();
          return false;
        }
        return true;
      },
    });
    if (!result) return;
    try {
      await api.setUserStatus(user.userId, status, reason.value.trim());
      showBanner('success', `${user.fullName} is now ${status === 'FROZEN' ? 'frozen' : 'active'}. The change is in the audit log.`);
      load();
    } catch (err) { ignoreExpired(err); }
  }

  const form = h('form', { class: 'card grid filters', role: 'search', onsubmit: (e) => { e.preventDefault(); load(); } },
    h('div', { class: 'col-9' }, field({ label: 'Search customers', input: search, lead: 'search' })),
    h('div', { class: 'col-3 filter-actions' }, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Search')));
  load();
  return h('div', { class: 'stack-lg' },
    pageHeader('Customer accounts', 'Freeze or unfreeze customers. Every change is written to the audit log.', 'users'),
    form, h('section', { class: 'card' }, results));
}

// ---------- Audit log ----------
export function adminAuditView() {
  const fromDate = h('input', { type: 'date', class: 'input' });
  const toDate = h('input', { type: 'date', class: 'input' });
  const txId = h('input', { type: 'text', class: 'input', placeholder: 'Whole ID or its start', autocomplete: 'off' });
  // Administrators may read the user list, so their audit log shows names instead of IDs.
  let names = null;
  const namesReady = session.user && session.user.role === 'ADMIN'
    ? api.adminUsers('').then((res) => { names = new Map((res.items ?? res).map((u) => [u.userId, u.fullName])); }).catch(() => {})
    : Promise.resolve();
  const eventSel = h('select', { class: 'input' }, h('option', { value: '' }, 'All events'));
  const results = h('div', { 'aria-live': 'polite' });
  const pager = h('div', { class: 'pager' });
  let page = 1;
  let typesLoaded = false;

  async function load() {
    try {
      const [res] = await Promise.all([
        api.auditLogs({ from: dayStart(fromDate.value), to: dayEnd(toDate.value), transactionId: txId.value.trim(), eventType: eventSel.value, page, size: 15 }),
        namesReady]);
      if (!typesLoaded) {
        eventSel.append(...(res.eventTypes ?? EVENT_TYPES).map((t) => h('option', { value: t }, EVENT_NAMES[t] || sentenceCase(t))));
        typesLoaded = true;
      }
      const who = (id) => (!id ? '—' : names && names.has(id) ? names.get(id) : h('code', { title: id }, shortId(id)));
      results.replaceChildren(
        h('p', { class: 'muted small' }, `${res.total} audit entr${res.total === 1 ? 'y' : 'ies'} found`),
        res.items.length ? h('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Audit log' },
          h('table', { class: 'table' },
            h('caption', { class: 'sr-only' }, 'Audit log'),
            h('thead', {}, h('tr', {}, ['Time', 'Event', 'Who', 'Account', 'Transaction', 'Amount', 'Result', 'IP address'].map((c) =>
              h('th', { scope: 'col', class: c === 'Amount' ? 'num' : '' }, c)))),
            h('tbody', {}, res.items.map((l) => h('tr', {},
              h('td', { class: 'nowrap' }, dateTime(l.occurredAt)),
              h('td', {}, h('strong', {}, EVENT_NAMES[l.eventType] || sentenceCase(l.eventType)),
                h('span', { class: 'cell-note' }, l.details ? `${l.details} ` : '', h('code', {}, l.eventType))),
              h('td', {}, who(l.actor || l.actorUserId)),
              h('td', {}, l.accountNumber || (l.accountId ? h('code', { title: l.accountId }, shortId(l.accountId)) : '—')),
              h('td', {}, l.transactionId ? h('code', { title: l.transactionId }, shortId(l.transactionId)) : '—'),
              h('td', { class: 'num' }, l.amount === null ? '—' : h('strong', {}, money(l.amount))),
              h('td', {}, statusBadge(l.result)),
              h('td', { class: 'muted' }, l.ipAddress || '—'))))))
          : h('p', { class: 'muted empty' }, 'No audit entries match.'));
      const pages = Math.max(1, Math.ceil(res.total / res.size));
      pager.replaceChildren(...pagerButtons(page, pages, (step) => { page += step; load(); }));
    } catch (err) { ignoreExpired(err); }
  }

  const filters = h('form', { class: 'card grid filters', 'aria-label': 'Filter audit log', onsubmit: (e) => { e.preventDefault(); page = 1; load(); } },
    h('div', { class: 'col-2' }, field({ label: 'From date', input: fromDate })),
    h('div', { class: 'col-2' }, field({ label: 'To date', input: toDate })),
    h('div', { class: 'col-3' }, field({ label: 'Transaction ID', input: txId, lead: 'search' })),
    h('div', { class: 'col-3' }, field({ label: 'Event type', input: eventSel })),
    h('div', { class: 'col-2 filter-actions' }, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Apply'),
      h('button', { type: 'reset', class: 'btn btn-link', onclick: () => setTimeout(() => { page = 1; load(); }) }, 'Clear')));
  load();
  return h('div', { class: 'stack-lg' },
    pageHeader('Audit log', 'Every login, lockout, balance view, payment and admin action. Rows can be added, never changed or deleted.', 'audit'),
    filters, h('section', { class: 'card' }, results, pager));
}

// ---------- System parameters ----------
export function adminParametersView() {
  const list = h('div', {}, h('p', { class: 'muted' }, 'Loading…'));

  async function load() {
    try {
      const params = await api.parameters();
      list.replaceChildren(...params.map((p) => {
        const input = h('input', { type: 'number', class: 'input input-money', value: p.value, ...(p.min != null && { min: String(p.min), max: String(p.max) }), step: 'any' });
        const f = field({ label: p.description || p.key, input, hint: p.min != null ? `Setting ${p.key}. Allowed: ${p.min} to ${p.max}.` : `Setting ${p.key}.` });
        const save = h('button', { type: 'submit', class: 'btn btn-primary btn-sm' }, 'Save', h('span', { class: 'sr-only' }, ` ${p.key}`));
        return h('form', { class: 'param-row', novalidate: true, onsubmit: async (e) => {
          e.preventDefault();
          clearBanners();
          const value = Number(input.value);
          if (!Number.isFinite(value) || (p.min != null && (value < p.min || value > p.max))) {
            f.setError(p.min != null ? `Enter a value between ${p.min} and ${p.max}.` : 'Enter a number.');
            return input.focus();
          }
          f.setError('');
          if (String(value) === String(Number(p.value))) return showBanner('info', 'The value did not change.');
          const ok = await openModal({
            title: 'Change this bank setting?',
            tone: 'warning',
            body: [h('p', {}, h('code', {}, p.key), ` from ${p.value} to ${value}.`),
              h('p', {}, 'This affects every customer from now on. The change is written to the audit log.')],
            actions: [{ label: 'Cancel', kind: 'secondary', value: null }, { label: 'Save change', kind: 'warning', value: 'ok' }],
          });
          if (!ok) return;
          try {
            const res = await api.setParameter(p.key, value);
            showBanner('success', `${p.key} is now ${res.value}.`);
            load();
          } catch (err) { ignoreExpired(err); }
        } }, f, h('p', { class: 'muted small' }, p.updatedBy ? `Last changed by ${p.updatedBy}, ${dateTime(p.updatedAt)}` : 'Default value'), save);
      }));
    } catch (err) { ignoreExpired(err); }
  }
  load();
  return h('div', { class: 'stack-lg' },
    pageHeader('Bank settings', 'Limits stay inside the SRS values: overdraft at most $500.00, Savings minimum at least $100.00.', 'sliders'),
    h('section', { class: 'card stack' }, list));
}
