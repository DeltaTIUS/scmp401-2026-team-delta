// Admin screens: Users (freeze / unfreeze), Audit log, System parameters (CR-3).

import { api } from './api.js';
import { h, field, money, dateTime, dayStart, dayEnd, shortId, showBanner, showError, clearBanners, openModal, statusBadge } from './ui.js';

const EVENT_TYPES = ['LOGIN_SUCCESS', 'LOGIN_FAILED', 'LOGIN_BLOCKED', 'ACCOUNT_LOCKED', 'MFA_FAILED', 'MFA_ENROLLED', 'USER_REGISTERED', 'LOGOUT', 'BALANCE_INQUIRY', 'TRANSFER_INTERNAL', 'TRANSFER_EXTERNAL', 'TRANSFER_FAILED', 'DEPOSIT', 'DEPOSIT_FAILED', 'WITHDRAWAL', 'WITHDRAWAL_FAILED', 'ADMIN_LOGIN', 'USER_FROZEN', 'USER_UNFROZEN', 'PARAMETER_CHANGED'];

function pageHeader(title, subtitle) {
  return h('header', { class: 'page-header' },
    h('h1', { id: 'page-title', tabindex: '-1' }, title),
    subtitle ? h('p', { class: 'muted' }, subtitle) : null);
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
            h('td', {}, u.fullName),
            h('td', {}, u.email),
            h('td', {}, u.phone || '—'),
            h('td', {}, u.role),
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
      showBanner('success', `${user.fullName} is now ${status}. The change is in the audit log.`);
      load();
    } catch (err) { ignoreExpired(err); }
  }

  const form = h('form', { class: 'card grid filters', role: 'search', onsubmit: (e) => { e.preventDefault(); load(); } },
    h('div', { class: 'col-9' }, field({ label: 'Search users', input: search })),
    h('div', { class: 'col-3 filter-actions' }, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Search')));
  load();
  return h('div', { class: 'stack-lg' },
    pageHeader('Customer accounts', 'Freeze or unfreeze customers. Every change is audited.'),
    form, h('section', { class: 'card' }, results));
}

// ---------- Audit log ----------
export function adminAuditView() {
  const fromDate = h('input', { type: 'date', class: 'input' });
  const toDate = h('input', { type: 'date', class: 'input' });
  const txId = h('input', { type: 'text', class: 'input', placeholder: 'Full or first characters', autocomplete: 'off' });
  const eventSel = h('select', { class: 'input' }, h('option', { value: '' }, 'All events'));
  const results = h('div', { 'aria-live': 'polite' });
  const pager = h('div', { class: 'pager' });
  let page = 1;
  let typesLoaded = false;

  async function load() {
    try {
      const res = await api.auditLogs({ from: dayStart(fromDate.value), to: dayEnd(toDate.value), transactionId: txId.value.trim(), eventType: eventSel.value, page, size: 15 });
      if (!typesLoaded) {
        eventSel.append(...(res.eventTypes ?? EVENT_TYPES).map((t) => h('option', { value: t }, t)));
        typesLoaded = true;
      }
      results.replaceChildren(
        h('p', { class: 'muted small' }, `${res.total} audit entr${res.total === 1 ? 'y' : 'ies'} found`),
        res.items.length ? h('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Audit log' },
          h('table', { class: 'table' },
            h('caption', { class: 'sr-only' }, 'Audit log'),
            h('thead', {}, h('tr', {}, ['Time', 'Event', 'User', 'Account', 'Transaction ID', 'Amount', 'Result', 'IP'].map((c) => h('th', { scope: 'col' }, c)))),
            h('tbody', {}, res.items.map((l) => h('tr', {},
              h('td', {}, dateTime(l.occurredAt)),
              h('td', {}, h('code', {}, l.eventType)),
              h('td', {}, l.actor || l.actorUserId ? h('code', { title: l.actor || l.actorUserId }, shortId(l.actor || l.actorUserId)) : '—'),
              h('td', {}, l.accountNumber || (l.accountId ? h('code', { title: l.accountId }, shortId(l.accountId)) : '—')),
              h('td', {}, l.transactionId ? h('code', { title: l.transactionId }, shortId(l.transactionId)) : '—'),
              h('td', { class: 'num' }, l.amount === null ? '—' : money(l.amount)),
              h('td', {}, l.result),
              h('td', {}, l.ipAddress || '—'))))))
          : h('p', { class: 'muted empty' }, 'No audit entries match.'));
      const pages = Math.max(1, Math.ceil(res.total / res.size));
      pager.replaceChildren(
        h('button', { type: 'button', class: 'btn btn-secondary', disabled: page <= 1, onclick: () => { page -= 1; load(); } }, 'Previous'),
        h('span', {}, `Page ${page} of ${pages}`),
        h('button', { type: 'button', class: 'btn btn-secondary', disabled: page >= pages, onclick: () => { page += 1; load(); } }, 'Next'));
    } catch (err) { ignoreExpired(err); }
  }

  const filters = h('form', { class: 'card grid filters', 'aria-label': 'Filter audit log', onsubmit: (e) => { e.preventDefault(); page = 1; load(); } },
    h('div', { class: 'col-2' }, field({ label: 'From date', input: fromDate })),
    h('div', { class: 'col-2' }, field({ label: 'To date', input: toDate })),
    h('div', { class: 'col-3' }, field({ label: 'Transaction ID', input: txId })),
    h('div', { class: 'col-3' }, field({ label: 'Event type', input: eventSel })),
    h('div', { class: 'col-2 filter-actions' }, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Apply'),
      h('button', { type: 'reset', class: 'btn btn-link', onclick: () => setTimeout(() => { page = 1; load(); }) }, 'Clear')));
  load();
  return h('div', { class: 'stack-lg' },
    pageHeader('Audit log', 'Append-only record of logins, lockouts, balance inquiries, transfers and admin actions.'),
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
        const f = field({ label: p.key, input, hint: p.min != null ? `${p.description}. Allowed: ${p.min} to ${p.max}.` : p.description });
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
            title: 'Change system parameter?',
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
    pageHeader('System parameters', 'Limits stay inside the SRS values: overdraft at most $500.00, Savings minimum at least $100.00.'),
    h('section', { class: 'card stack' }, list));
}
