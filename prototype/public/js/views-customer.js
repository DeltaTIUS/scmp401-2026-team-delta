// Customer screens: Dashboard, Transfer (+ overdraft warning / error modals), Receipt, History.

import { api, session } from './api.js';
import {
  h, field, money, dateTime, formatAccountNumber, shortId, TYPE_LABELS,
  showBanner, showError, clearBanners, openModal, statusBadge,
} from './ui.js';

const SAVINGS_MIN = 100; // B_min, SR-2.3
let lastReceipt = null;  // shown on #/receipt after a transfer

function pageHeader(title, subtitle) {
  return h('header', { class: 'page-header' },
    h('h1', { id: 'page-title', tabindex: '-1' }, title),
    subtitle ? h('p', { class: 'muted' }, subtitle) : null);
}

function frozenBanner(accounts) {
  const user = session.user;
  if ((user && user.status === 'FROZEN') || accounts.some((a) => a.status === 'FROZEN')) {
    return h('div', { class: 'banner banner-warning', role: 'status' },
      h('span', { class: 'banner-icon', 'aria-hidden': 'true' }, '⚠'),
      h('p', { class: 'banner-text' }, h('strong', { class: 'banner-code' }, 'ACCOUNT FROZEN'),
        ' You can see your balances, but transfers are blocked. Please contact the bank.'));
  }
  return null;
}

// ---------- Account cards ----------
function accountCard(a) {
  const overdrawn = a.balance < 0;
  const rows = a.type === 'CURRENT'
    ? [['Overdraft limit', money(a.overdraftLimit)], ['Available to spend', money(a.available)]]
    : [['Minimum balance', money(SAVINGS_MIN)], ['Available to transfer', money(Math.max(0, a.balance - SAVINGS_MIN))], ['Interest', '2.5% per year']];
  return h('article', { class: `card account-card account-${a.type.toLowerCase()}`, 'aria-labelledby': `acc-${a.accountId}` },
    h('div', { class: 'account-top' },
      h('h2', { id: `acc-${a.accountId}` }, a.type === 'CURRENT' ? 'Current Account' : 'Savings Account'),
      statusBadge(a.status)),
    h('p', { class: 'account-number' }, h('span', { class: 'sr-only' }, 'Account number '), formatAccountNumber(a.accountNumber)),
    h('p', { class: 'balance-label' }, 'Balance'),
    h('p', { class: `balance ${overdrawn ? 'negative' : ''}`, dataset: { balance: String(a.balance) } },
      money(a.balance), overdrawn ? h('span', { class: 'tag tag-danger' }, 'In overdraft') : null),
    h('dl', { class: 'facts' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));
}

function transactionTable(items, { caption, showId = false }) {
  if (!items.length) return h('p', { class: 'muted empty' }, 'No transactions match.');
  return h('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': caption },
    h('table', { class: 'table' },
      h('caption', { class: 'sr-only' }, caption),
      h('thead', {}, h('tr', {},
        ['Date', 'Type', 'From', 'To', 'Amount', 'Status', showId ? 'Transaction ID' : null]
          .filter(Boolean).map((c) => h('th', { scope: 'col' }, c)))),
      h('tbody', {}, items.map((t) => h('tr', {},
        h('td', {}, dateTime(t.createdAt)),
        h('td', {}, TYPE_LABELS[t.type] || t.type, t.note ? h('span', { class: 'note' }, t.note) : null),
        h('td', {}, t.from ? formatAccountNumber(t.from) : '—'),
        h('td', {}, t.to ? formatAccountNumber(t.to) : '—'),
        h('td', { class: `num ${t.direction === 'DEBIT' ? 'debit' : t.direction === 'CREDIT' ? 'credit' : ''}` },
          t.direction === 'DEBIT' ? '− ' : t.direction === 'CREDIT' ? '+ ' : '⇄ ', money(t.amount)),
        h('td', {}, statusBadge(t.status), t.failureCode ? h('span', { class: 'note' }, t.failureCode) : null),
        showId ? h('td', {}, h('code', { title: t.transactionId }, shortId(t.transactionId))) : null)))));
}

// ---------- Dashboard ----------
export function dashboardView({ registerTimer }) {
  const cards = h('div', { class: 'grid', 'aria-live': 'polite', 'aria-busy': 'true' }, h('p', { class: 'col-12 muted' }, 'Loading balances…'));
  const recent = h('div', {}, h('p', { class: 'muted' }, 'Loading…'));
  const frozenSlot = h('div');
  const updated = h('p', { class: 'muted small', 'aria-live': 'off' });

  async function load(isRefresh = false) {
    try {
      const [accounts, history] = await Promise.all([api.myAccounts(), api.history({ size: 5 })]);
      const before = new Map([...cards.querySelectorAll('[data-balance]')].map((el) => [el.closest('article').id, el.dataset.balance]));
      cards.replaceChildren(...accounts.map((a) => h('div', { class: 'col-6' }, Object.assign(accountCard(a), { id: `card-${a.accountId}` }))));
      cards.setAttribute('aria-busy', 'false');
      // Live update: briefly highlight a balance that changed since the last refresh.
      if (isRefresh) {
        accounts.forEach((a) => {
          const old = before.get(`card-${a.accountId}`);
          if (old !== undefined && Number(old) !== a.balance) cards.querySelector(`#card-${a.accountId} .balance`).classList.add('flash');
        });
      }
      frozenSlot.replaceChildren(frozenBanner(accounts) || '');
      recent.replaceChildren(transactionTable(history.items, { caption: 'Recent transactions' }));
      updated.textContent = `Balances updated ${new Date().toLocaleTimeString('en-GB')}`;
    } catch (err) {
      if (err.code !== 'ERR_SESSION_EXPIRED') showError(err);
    }
  }
  load();
  registerTimer(setInterval(() => load(true), 30000)); // live balances while the page is open (each refresh is an audited balance inquiry)

  const user = session.user;
  return h('div', { class: 'stack-lg' },
    pageHeader(`Hello, ${user.fullName.split(' ')[0]}`, 'Your accounts at a glance.'),
    frozenSlot,
    cards,
    updated,
    h('div', { class: 'actions' },
      h('a', { class: 'btn btn-primary', href: '#/transfer' }, 'Transfer money'),
      h('a', { class: 'btn btn-secondary', href: '#/history' }, 'View all transactions')),
    h('section', { class: 'card', 'aria-labelledby': 'recent-title' },
      h('h2', { id: 'recent-title' }, 'Recent transactions'), recent));
}

// ---------- Transfer ----------
export function transferView({ go }) {
  const wrapper = h('div', { class: 'stack-lg' }, pageHeader('Transfer money', 'Move money between your accounts or to another SecureBank customer.'));
  const formSlot = h('div', {}, h('p', { class: 'muted' }, 'Loading accounts…'));
  wrapper.append(formSlot);

  api.myAccounts().then((accounts) => {
    if (!accounts.length) { formSlot.replaceChildren(h('p', {}, 'You have no accounts yet.')); return; }
    formSlot.replaceChildren(frozenBanner(accounts) || '', buildForm(accounts));
  }).catch((err) => { if (err.code !== 'ERR_SESSION_EXPIRED') showError(err); });

  function buildForm(accounts) {
    const option = (a) => h('option', { value: a.accountId },
      `${a.type === 'CURRENT' ? 'Current' : 'Savings'} · ${formatAccountNumber(a.accountNumber)} · balance ${money(a.balance)}`);
    const from = h('select', { class: 'input', required: true }, accounts.map(option));
    const ownTarget = h('select', { class: 'input' });
    const external = h('input', { type: 'text', inputmode: 'numeric', maxlength: '10', class: 'input', placeholder: '10-digit account number', autocomplete: 'off' });
    const amount = h('input', { type: 'text', inputmode: 'decimal', class: 'input input-money', placeholder: '0.00', autocomplete: 'off' });
    const note = h('input', { type: 'text', maxlength: '140', class: 'input', autocomplete: 'off' });

    const toOwn = h('input', { type: 'radio', name: 'to-kind', id: 'to-own', value: 'own', checked: accounts.length > 1 });
    const toOther = h('input', { type: 'radio', name: 'to-kind', id: 'to-other', value: 'other', checked: accounts.length < 2 });
    if (accounts.length < 2) toOwn.disabled = true;

    const fromField = field({ label: 'From account', input: from });
    const ownField = field({ label: 'To my account', input: ownTarget });
    const externalField = field({ label: 'Recipient account number', input: external, hint: 'Another SecureBank customer. Transfers to other banks are not available.' });
    const amountField = field({ label: 'Amount (USD)', input: amount, hint: 'Up to 2 decimals.' });
    const noteField = field({ label: 'Reference (optional)', input: note });
    const availability = h('p', { class: 'availability', 'aria-live': 'polite' });

    function sourceAccount() { return accounts.find((a) => a.accountId === from.value); }
    function refresh() {
      const src = sourceAccount();
      ownTarget.replaceChildren(...accounts.filter((a) => a.accountId !== src.accountId).map(option));
      const own = toOwn.checked;
      ownField.hidden = !own;
      externalField.hidden = own;
      availability.textContent = src.type === 'CURRENT'
        ? `Available: ${money(src.available)} (balance ${money(src.balance)} + overdraft ${money(src.overdraftLimit)})`
        : `Available: ${money(Math.max(0, src.balance - SAVINGS_MIN))} (Savings must keep ${money(SAVINGS_MIN)})`;
    }
    [from, toOwn, toOther].forEach((el) => el.addEventListener('change', refresh));
    refresh();

    const submit = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Review transfer');

    async function onSubmit(e) {
      e.preventDefault();
      clearBanners();
      const src = sourceAccount();
      const value = amount.value.trim().replace(/,/g, '');
      const errors = {
        amount: !/^\d+(\.\d{1,2})?$/.test(value) || Number(value) <= 0 ? 'Enter an amount greater than $0.00 with at most 2 decimals.' : '',
        external: toOther.checked && !/^\d{10}$/.test(external.value.trim()) ? 'Enter the 10-digit account number.' : '',
      };
      if (!errors.external && toOther.checked && accounts.some((a) => a.accountNumber === external.value.trim())) {
        errors.external = src.accountNumber === external.value.trim() ? 'You cannot transfer to the same account.' : '';
      }
      amountField.setError(errors.amount);
      externalField.setError(errors.external);
      if (errors.amount || errors.external) {
        showBanner('error', 'Please fix the highlighted fields.', errors.amount ? 'ERR_INVALID_AMOUNT' : 'ERR_VALIDATION');
        (errors.amount ? amount : external).focus();
        return;
      }

      const a = Number(value);
      const target = toOwn.checked
        ? accounts.find((x) => x.accountId === ownTarget.value)
        : { accountNumber: external.value.trim() };
      const newBalance = Math.round((src.balance - a) * 100) / 100;

      // Client-side check of the overdraft rule. The server checks again inside the transaction.
      const limitExceeded = src.type === 'CURRENT' ? a > src.available : newBalance < SAVINGS_MIN;
      if (limitExceeded) {
        await insufficientFundsModal(src, a);
        amount.focus();
        return;
      }

      const summary = h('dl', { class: 'facts facts-lg' },
        h('dt', {}, 'From'), h('dd', {}, `${src.type === 'CURRENT' ? 'Current' : 'Savings'} · ${formatAccountNumber(src.accountNumber)}`),
        h('dt', {}, 'To'), h('dd', {}, `${target.type ? (target.type === 'CURRENT' ? 'Current · ' : 'Savings · ') : 'Customer account · '}${formatAccountNumber(target.accountNumber)}`),
        h('dt', {}, 'Amount'), h('dd', {}, h('strong', {}, money(a))),
        h('dt', {}, 'Balance after'), h('dd', { class: newBalance < 0 ? 'negative' : '' }, money(newBalance)));

      const intoOverdraft = src.type === 'CURRENT' && newBalance < 0;
      const body = intoOverdraft
        ? [h('p', {}, `This transfer uses ${money(Math.min(-newBalance, src.overdraftLimit))} of your ${money(src.overdraftLimit)} overdraft. Your Current balance will be negative.`), summary]
        : [summary];

      // One Idempotency-Key per confirmed transfer: a double click or a retry cannot send twice.
      const idempotencyKey = crypto.randomUUID();
      let failure = null;
      lastReceipt = null;
      await openModal({
        title: intoOverdraft ? 'Overdraft warning' : 'Confirm transfer',
        tone: intoOverdraft ? 'warning' : 'neutral',
        body,
        actions: [
          { label: 'Cancel', kind: 'secondary', value: null },
          { label: intoOverdraft ? 'Use overdraft and send' : `Send ${money(a)}`, kind: intoOverdraft ? 'warning' : 'primary', value: 'send' },
        ],
        onConfirm: async (_, button) => {
          button.disabled = true; // no double submit
          button.textContent = 'Sending…';
          try {
            lastReceipt = await api.transfer({
              fromAccountId: src.accountId,
              ...(toOwn.checked ? { toAccountId: target.accountId } : { toAccountNumber: target.accountNumber }),
              amount: value,
              note: note.value.trim() || undefined,
            }, idempotencyKey);
          } catch (err) {
            failure = err;
          }
          return true; // close the confirm modal either way
        },
      });
      if (failure) {
        // The server is the final judge: it re-checks the rule under the lock.
        if (failure.code === 'ERR_INSUFFICIENT_FUNDS') await insufficientFundsModal(src, a, failure.message);
        else if (failure.code !== 'ERR_SESSION_EXPIRED') showError(failure);
        return;
      }
      if (lastReceipt) go('#/receipt');
    }

    const form = h('form', { class: 'card grid grid-form', novalidate: true, onsubmit: onSubmit },
      h('div', { class: 'col-12' }, fromField, availability),
      h('fieldset', { class: 'fieldset col-12' },
        h('legend', {}, 'Send to'),
        h('div', { class: 'radio-row' },
          h('div', { class: 'radio' }, toOwn, h('label', { for: 'to-own' }, 'My other account')),
          h('div', { class: 'radio' }, toOther, h('label', { for: 'to-other' }, 'Another SecureBank customer')),
          // Inter-bank transfers need a payment network: future scope (CR-1).
          h('div', { class: 'radio' }, h('input', { type: 'radio', name: 'to-kind', id: 'to-bank', value: 'bank', disabled: true }), h('label', { for: 'to-bank' }, 'Another bank (not available yet)')))),
      h('div', { class: 'col-12' }, ownField, externalField),
      h('div', { class: 'col-6' }, amountField),
      h('div', { class: 'col-6' }, noteField),
      h('div', { class: 'col-12 actions' }, submit, h('a', { class: 'btn btn-secondary', href: '#/dashboard' }, 'Cancel')));
    return form;
  }

  return wrapper;
}

function insufficientFundsModal(src, amount, serverMessage) {
  const body = src.type === 'CURRENT'
    ? [h('p', {}, serverMessage || 'Amount exceeds your balance plus overdraft limit.'),
      h('dl', { class: 'facts' },
        h('dt', {}, 'Requested'), h('dd', {}, money(amount)),
        h('dt', {}, 'Balance'), h('dd', {}, money(src.balance)),
        h('dt', {}, 'Overdraft limit'), h('dd', {}, money(src.overdraftLimit)),
        h('dt', {}, 'Most you can send'), h('dd', {}, h('strong', {}, money(src.available))))]
    : [h('p', {}, serverMessage || `A Savings account must keep at least ${money(SAVINGS_MIN)}.`),
      h('dl', { class: 'facts' },
        h('dt', {}, 'Requested'), h('dd', {}, money(amount)),
        h('dt', {}, 'Most you can send'), h('dd', {}, h('strong', {}, money(Math.max(0, src.balance - SAVINGS_MIN)))))];
  body.push(h('p', { class: 'muted' }, 'Nothing was sent and your balance has not changed.'));
  return openModal({
    title: 'Transfer not possible',
    tone: 'error',
    code: 'ERR_INSUFFICIENT_FUNDS',
    body,
    actions: [{ label: 'Change amount', kind: 'primary', value: null }],
  });
}

// ---------- Receipt ----------
export function receiptView({ go }) {
  const r = lastReceipt;
  if (!r) { go('#/dashboard'); return h('div'); }
  const rows = [
    ['Transaction ID', h('code', {}, r.transactionId)],
    ['Date and time', dateTime(r.createdAt)],
    ['Type', TYPE_LABELS[r.type]],
    ['From', formatAccountNumber(r.from)],
    ['To', formatAccountNumber(r.to)],
    ['Amount', h('strong', {}, money(r.amount))],
    ['Reference', r.note || '—'],
    ['Status', statusBadge(r.status)],
    ...(Array.isArray(r.balancesAfter) ? r.balancesAfter.map((b) => [b.accountNumber, b.balance]) : Object.entries(r.balancesAfter)).map(([n, b]) => [`New balance ${formatAccountNumber(n)}`, money(b)]),
  ];
  return h('div', { class: 'stack-lg' },
    pageHeader('Transfer complete'),
    h('div', { class: 'banner banner-success', role: 'status' },
      h('span', { class: 'banner-icon', 'aria-hidden': 'true' }, '✓'),
      h('p', { class: 'banner-text' }, `${money(r.amount)} was sent. Your balances are updated.`)),
    h('article', { class: 'card receipt', 'aria-labelledby': 'receipt-title' },
      h('h2', { id: 'receipt-title' }, 'Transaction receipt'),
      h('dl', { class: 'facts facts-lg' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))),
    h('div', { class: 'actions no-print' },
      h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => window.print() }, 'Print receipt'),
      h('a', { class: 'btn btn-primary', href: '#/dashboard' }, 'Back to dashboard'),
      h('a', { class: 'btn btn-secondary', href: '#/transfer' }, 'New transfer')));
}

// ---------- History / audit view ----------
export function historyView() {
  const accountSel = h('select', { class: 'input' }, h('option', { value: '' }, 'All accounts'));
  const typeSel = h('select', { class: 'input' }, h('option', { value: '' }, 'All types'),
    Object.entries(TYPE_LABELS).map(([v, l]) => h('option', { value: v }, l)));
  const fromDate = h('input', { type: 'date', class: 'input' });
  const toDate = h('input', { type: 'date', class: 'input' });
  const results = h('div', { 'aria-live': 'polite' });
  const pager = h('div', { class: 'pager' });
  let page = 1;

  api.myAccounts().then((accounts) => accountSel.append(...accounts.map((a) =>
    h('option', { value: a.accountId }, `${a.type === 'CURRENT' ? 'Current' : 'Savings'} · ${formatAccountNumber(a.accountNumber)}`)))).catch(() => {});

  async function load() {
    try {
      const res = await api.history({ accountId: accountSel.value, type: typeSel.value, from: fromDate.value, to: toDate.value, page, size: 10 });
      results.replaceChildren(
        h('p', { class: 'muted small' }, `${res.total} transaction${res.total === 1 ? '' : 's'} found`),
        transactionTable(res.items, { caption: 'Transaction history', showId: true }));
      const pages = Math.max(1, Math.ceil(res.total / res.size));
      pager.replaceChildren(
        h('button', { type: 'button', class: 'btn btn-secondary', disabled: page <= 1, onclick: () => { page -= 1; load(); } }, 'Previous'),
        h('span', {}, `Page ${page} of ${pages}`),
        h('button', { type: 'button', class: 'btn btn-secondary', disabled: page >= pages, onclick: () => { page += 1; load(); } }, 'Next'));
    } catch (err) {
      if (err.code !== 'ERR_SESSION_EXPIRED') showError(err);
    }
  }

  const filters = h('form', { class: 'card grid filters', 'aria-label': 'Filter transactions', onsubmit: (e) => { e.preventDefault(); page = 1; load(); } },
    h('div', { class: 'col-3' }, field({ label: 'Account', input: accountSel })),
    h('div', { class: 'col-3' }, field({ label: 'Type', input: typeSel })),
    h('div', { class: 'col-2' }, field({ label: 'From date', input: fromDate })),
    h('div', { class: 'col-2' }, field({ label: 'To date', input: toDate })),
    h('div', { class: 'col-2 filter-actions' }, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Apply'),
      h('button', { type: 'reset', class: 'btn btn-link', onclick: () => setTimeout(() => { page = 1; load(); }) }, 'Clear')));
  [accountSel, typeSel].forEach((el) => el.addEventListener('change', () => { page = 1; load(); }));
  load();

  return h('div', { class: 'stack-lg' },
    pageHeader('Transactions', 'Every deposit, withdrawal and transfer on your accounts, including rejected attempts.'),
    filters, h('section', { class: 'card' }, results, pager));
}
